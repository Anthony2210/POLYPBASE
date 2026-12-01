import hashlib
import hmac
import math
from dataclasses import dataclass
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from .models import AuthenticationThrottle


@dataclass(frozen=True)
class ThrottlePolicy:
    max_events: int
    window: timedelta
    block_for: timedelta
    # Ceiling of the escalating block; None keeps a fixed block duration.
    max_block_for: timedelta | None = None


def login_ip_policy():
    return ThrottlePolicy(
        max_events=settings.AUTH_LOGIN_IP_MAX_FAILURES,
        window=timedelta(seconds=settings.AUTH_LOGIN_IP_WINDOW_SECONDS),
        block_for=timedelta(seconds=settings.AUTH_LOGIN_IP_BLOCK_SECONDS),
        max_block_for=timedelta(seconds=settings.AUTH_LOGIN_IP_MAX_BLOCK_SECONDS),
    )


def login_client_policy():
    """Per (client, submitted identifier) pair: bounds password guessing.

    The key uses the submitted address itself, for known and unknown
    addresses alike, so both get an identical response sequence. The account
    alone is deliberately never a throttle key, so failures from one client
    cannot lock the account for everybody else.
    """
    return ThrottlePolicy(
        max_events=settings.AUTH_LOGIN_CLIENT_MAX_FAILURES,
        window=timedelta(seconds=settings.AUTH_LOGIN_CLIENT_WINDOW_SECONDS),
        block_for=timedelta(seconds=settings.AUTH_LOGIN_CLIENT_BLOCK_SECONDS),
        max_block_for=timedelta(seconds=settings.AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS),
    )


def password_reset_ip_policy():
    return ThrottlePolicy(
        max_events=settings.AUTH_RESET_IP_MAX_REQUESTS,
        window=timedelta(seconds=settings.AUTH_RESET_IP_WINDOW_SECONDS),
        block_for=timedelta(seconds=settings.AUTH_RESET_IP_BLOCK_SECONDS),
    )


def password_reset_account_policy():
    return ThrottlePolicy(
        max_events=settings.AUTH_RESET_ACCOUNT_MAX_REQUESTS,
        window=timedelta(seconds=settings.AUTH_RESET_ACCOUNT_WINDOW_SECONDS),
        block_for=timedelta(seconds=settings.AUTH_RESET_ACCOUNT_BLOCK_SECONDS),
    )


def get_client_ip(request):
    """Trust nginx's real-IP header only for a request from the local proxy."""

    remote_addr = str(request.META.get("REMOTE_ADDR", "")).strip()
    if remote_addr in {"127.0.0.1", "::1"}:
        proxied_addr = str(request.META.get("HTTP_X_REAL_IP", "")).strip()
        if proxied_addr:
            return proxied_addr
    return remote_addr or "unknown"


@transaction.atomic
def admit_event(scope, identifier, policy):
    """Atomically decide admission and record one event under the row lock.

    Returns the retry seconds when the key is blocked — including a block
    this very event just tripped — and records nothing in that case. The
    caller must honour a non-zero result before doing any protected work
    (password check, email submission), so a request can never proceed while
    its key is blocked. Returns 0 when the event was recorded without a
    block. One transaction with SELECT FOR UPDATE makes the check-then-act
    pair race-free across workers.
    """
    now = timezone.now()
    key_hash = _hash_identifier(scope, identifier)
    throttle, _created = (
        AuthenticationThrottle.objects.select_for_update().get_or_create(
            scope=scope,
            key_hash=key_hash,
            defaults={"window_started_at": now},
        )
    )

    block_has_expired = (
        throttle.blocked_until is not None and throttle.blocked_until <= now
    )
    window_has_expired = throttle.window_started_at + policy.window <= now
    if block_has_expired or window_has_expired:
        # Blocks that follow each other within one window keep escalating;
        # a block long over (more than a window ago) cools the backoff down.
        cooled_down = (
            throttle.blocked_until is not None
            and throttle.blocked_until + policy.window <= now
        )
        throttle.event_count = 0
        throttle.window_started_at = now
        if block_has_expired:
            throttle.blocked_until = None
            if cooled_down:
                throttle.block_count = 0

    if throttle.blocked_until and throttle.blocked_until > now:
        return math.ceil((throttle.blocked_until - now).total_seconds())

    throttle.event_count += 1
    if throttle.event_count >= policy.max_events:
        throttle.block_count += 1
        throttle.blocked_until = now + _block_duration(throttle.block_count, policy)
        throttle.save()
        return math.ceil((throttle.blocked_until - now).total_seconds())
    throttle.save()
    return 0


def _block_duration(block_count, policy):
    """Escalating block: `block_for` doubled per consecutive block, capped."""

    if policy.max_block_for is None:
        return policy.block_for
    block_seconds = int(policy.block_for.total_seconds())
    max_seconds = int(policy.max_block_for.total_seconds())
    backoff_seconds = min(block_seconds * (1 << min(block_count - 1, 20)), max_seconds)
    return timedelta(seconds=backoff_seconds)


def clear_events(scope, identifier):
    AuthenticationThrottle.objects.filter(
        scope=scope,
        key_hash=_hash_identifier(scope, identifier),
    ).delete()


def _hash_identifier(scope, identifier):
    normalized = str(identifier or "").strip().casefold()
    message = f"{scope}:{normalized}".encode()
    return hmac.new(settings.SECRET_KEY.encode(), message, hashlib.sha256).hexdigest()
