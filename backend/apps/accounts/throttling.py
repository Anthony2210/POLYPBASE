import hashlib
import hmac
import itertools
import math
from dataclasses import dataclass
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from .models import AuthenticationThrottle


@dataclass(frozen=True)
class ThrottlePolicy:
    max_events: int
    window: timedelta
    block_for: timedelta
    # Ceiling of the escalating block; None keeps a fixed block duration.
    max_block_for: timedelta | None = None


LOGIN_IP_SCOPE = "login_ip"
LOGIN_CLIENT_ACCOUNT_SCOPE = "login_client_account"
PASSWORD_RESET_IP_SCOPE = "password_reset_ip"
PASSWORD_RESET_ACCOUNT_SCOPE = "password_reset_account"
INSTITUTION_INVITATION_IP_SCOPE = "institution_invitation_ip"


def _all_scope_policies():
    """Every throttle scope with its policy, for the periodic row sweep."""

    return (
        (LOGIN_IP_SCOPE, login_ip_policy()),
        (LOGIN_CLIENT_ACCOUNT_SCOPE, login_client_policy()),
        (PASSWORD_RESET_IP_SCOPE, password_reset_ip_policy()),
        (PASSWORD_RESET_ACCOUNT_SCOPE, password_reset_account_policy()),
        (INSTITUTION_INVITATION_IP_SCOPE, institution_invitation_ip_policy()),
    )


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


def institution_invitation_ip_policy():
    return ThrottlePolicy(
        max_events=settings.AUTH_INSTITUTION_INVITATION_IP_MAX_REQUESTS,
        window=timedelta(
            seconds=settings.AUTH_INSTITUTION_INVITATION_IP_WINDOW_SECONDS
        ),
        block_for=timedelta(
            seconds=settings.AUTH_INSTITUTION_INVITATION_IP_BLOCK_SECONDS
        ),
    )


def get_client_ip(request):
    """Trust nginx's real-IP header only for a request from the local proxy."""

    remote_addr = str(request.META.get("REMOTE_ADDR", "")).strip()
    if remote_addr in {"127.0.0.1", "::1"}:
        proxied_addr = str(request.META.get("HTTP_X_REAL_IP", "")).strip()
        if proxied_addr:
            return proxied_addr
    return remote_addr or "unknown"


# Bounded retention: every _SWEEP_EVERY admissions, expired rows are deleted
# in EVERY scope (one shared counter, one sweep over all scopes), so throttle
# rows cannot accumulate without bound in any scope.
_SWEEP_EVERY = 50
_admission_counter = itertools.count()


def _locked_row(scope, identifier, now):
    key_hash = _hash_identifier(scope, identifier)
    throttle, _created = (
        AuthenticationThrottle.objects.select_for_update().get_or_create(
            scope=scope,
            key_hash=key_hash,
            defaults={"window_started_at": now},
        )
    )
    return throttle


def _apply_expiry(throttle, policy, now):
    """Reset window/block state in place; the caller saves the row."""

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
        # Reservations from the old window are stale once the window restarts.
        throttle.reserved_count = 0
        throttle.window_started_at = now
        if block_has_expired:
            throttle.blocked_until = None
            if cooled_down:
                throttle.block_count = 0


def _remaining_block(throttle, now):
    if throttle.blocked_until and throttle.blocked_until > now:
        return math.ceil((throttle.blocked_until - now).total_seconds())
    return 0


def _maybe_sweep(now):
    if next(_admission_counter) % _SWEEP_EVERY == 0:
        for scope, policy in _all_scope_policies():
            sweep_expired_rows(scope, policy, now)


def sweep_expired_rows(scope, policy, now=None):
    """Delete rows of one scope that would fully reset on their next access.

    Deletable: a cooled-down block (the block ended more than a window ago, so
    the backoff would reset) and a never-blocked row whose window expired.
    Preserved: active blocks, expired blocks that still carry escalation
    memory, and rows inside a live window. Returns the delete() result.
    """

    now = now or timezone.now()
    cooldown_before = now - policy.window
    return (
        AuthenticationThrottle.objects.filter(scope=scope)
        .filter(
            Q(
                blocked_until__isnull=True,
                block_count=0,
                window_started_at__lte=cooldown_before,
            )
            | Q(blocked_until__lte=cooldown_before)
        )
        .delete()
    )


@transaction.atomic
def admit_event(scope, identifier, policy):
    """Single-phase admission for scopes where the request itself is the event.

    Atomically decides admission and records one event under the row lock.
    Returns the retry seconds when the key is blocked — including a block this
    very event just tripped — and records nothing in that case. The caller must
    honour a non-zero result before doing any protected work (email
    submission). One transaction with SELECT FOR UPDATE makes the
    check-then-act pair race-free across workers.
    """
    now = timezone.now()
    throttle = _locked_row(scope, identifier, now)
    _apply_expiry(throttle, policy, now)
    _maybe_sweep(now)
    retry = _remaining_block(throttle, now)
    if retry:
        return retry
    throttle.event_count += 1
    if throttle.event_count >= policy.max_events:
        throttle.block_count += 1
        throttle.blocked_until = now + _block_duration(throttle.block_count, policy)
        throttle.save()
        return math.ceil((throttle.blocked_until - now).total_seconds())
    throttle.save()
    return 0


@transaction.atomic
def reserve_event(scope, identifier, policy):
    """Atomic admission reservation for login: blocked keys are refused before
    any password work, and a refused request never reaches the per-identifier
    scope, so a blocked IP cannot create identifier rows.

    An admitted request takes one in-flight reservation (reserved_count), not
    a committed event: commit_event() converts it when the password check
    fails, release_event() drops it on success or rejection, so a successful
    login never consumes the failure budget. In-flight reservations count
    against the budget: when event_count + reserved_count has reached the
    limit, admission is refused (no reservation is taken) and the caller gets
    the seconds until the window resets. Returns the retry seconds when the
    key is blocked or the budget is exhausted; 0 when admitted.
    """
    now = timezone.now()
    throttle = _locked_row(scope, identifier, now)
    _apply_expiry(throttle, policy, now)
    _maybe_sweep(now)
    retry = _remaining_block(throttle, now)
    if retry:
        return retry
    if throttle.event_count + throttle.reserved_count >= policy.max_events:
        return math.ceil(
            (throttle.window_started_at + policy.window - now).total_seconds()
        )
    throttle.reserved_count += 1
    throttle.save()
    return 0


@transaction.atomic
def commit_event(scope, identifier, policy):
    """Convert one reservation into a committed failure; may trip the block.

    Returns the retry seconds when the key is (now) blocked — including a
    block this failure just tripped — so the caller can answer 429 instead of
    the plain failure. When the key is already blocked the reservation is
    only released and the failure is not counted again.
    """
    now = timezone.now()
    throttle = _locked_row(scope, identifier, now)
    _apply_expiry(throttle, policy, now)
    throttle.reserved_count = max(0, throttle.reserved_count - 1)
    retry = _remaining_block(throttle, now)
    if not retry:
        throttle.event_count += 1
        if throttle.event_count >= policy.max_events:
            throttle.block_count += 1
            throttle.blocked_until = now + _block_duration(throttle.block_count, policy)
            retry = math.ceil((throttle.blocked_until - now).total_seconds())
    throttle.save()
    return retry


@transaction.atomic
def release_event(scope, identifier):
    """Drop one in-flight reservation without touching committed failures."""

    now = timezone.now()
    throttle = _locked_row(scope, identifier, now)
    throttle.reserved_count = max(0, throttle.reserved_count - 1)
    throttle.save()


def _block_duration(block_count, policy):
    """Escalating block: `block_for` doubled per consecutive block, capped."""

    if policy.max_block_for is None:
        return policy.block_for
    block_seconds = int(policy.block_for.total_seconds())
    max_seconds = int(policy.max_block_for.total_seconds())
    backoff_seconds = min(block_seconds * (1 << min(block_count - 1, 20)), max_seconds)
    return timedelta(seconds=backoff_seconds)


@transaction.atomic
def release_and_clear_events(scope, identifier):
    """On a successful login: release THIS request's reservation and reset the
    committed failure state of the key, in one row-locked transaction.

    reserved_count is only decremented (never below 0, never zeroed), so
    reservations still held by other in-flight password checks on the same
    key survive — new requests can then reserve only within the real budget.
    event_count, block_count and blocked_until are reset as before. The row
    is updated in place, never DELETEd: deleting it would race with concurrent
    get_or_create calls on the same key, whose post-IntegrityError re-get
    could then find nothing and re-raise.
    """

    now = timezone.now()
    throttle = _locked_row(scope, identifier, now)
    throttle.reserved_count = max(0, throttle.reserved_count - 1)
    throttle.event_count = 0
    throttle.block_count = 0
    throttle.blocked_until = None
    throttle.window_started_at = now
    throttle.save()


def reserve_password_attempt(client_ip, email):
    """Share sign-in admission with authenticated password confirmation."""
    retry = reserve_event(LOGIN_IP_SCOPE, client_ip, login_ip_policy())
    if retry or not email:
        return retry
    retry = reserve_event(
        LOGIN_CLIENT_ACCOUNT_SCOPE, f"{client_ip}|{email}", login_client_policy()
    )
    if retry:
        release_event(LOGIN_IP_SCOPE, client_ip)
    return retry


def finish_password_attempt(client_ip, email, *, success):
    """Consume only failures; don't clear other accounts' shared IP failures."""
    pair = f"{client_ip}|{email}" if email else None
    if success:
        release_event(LOGIN_IP_SCOPE, client_ip)
        if pair is not None:
            release_and_clear_events(LOGIN_CLIENT_ACCOUNT_SCOPE, pair)
        return 0

    retry = commit_event(LOGIN_IP_SCOPE, client_ip, login_ip_policy())
    if pair is not None:
        retry = max(
            retry, commit_event(LOGIN_CLIENT_ACCOUNT_SCOPE, pair, login_client_policy())
        )
    return retry


def _hash_identifier(scope, identifier):
    normalized = str(identifier or "").strip().casefold()
    message = f"{scope}:{normalized}".encode()
    return hmac.new(settings.SECRET_KEY.encode(), message, hashlib.sha256).hexdigest()
