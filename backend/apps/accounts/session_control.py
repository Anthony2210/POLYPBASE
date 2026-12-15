"""Server-side session ownership and revocation for the database session backend."""

from uuid import UUID

from django.contrib.auth import HASH_SESSION_KEY, SESSION_KEY
from django.contrib.sessions.models import Session
from django.db import transaction
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac

from .models import AccountSession, AccountSessionInventory
from .session_metadata import ACTIVITY, SIGN_IN, session_time


def owns_session(data, user):
    return data.get(SESSION_KEY) == user._meta.pk.value_to_string(user)


def valid_session(data, user):
    return owns_session(data, user) and any(
        constant_time_compare(data.get(HASH_SESSION_KEY, ""), expected)
        for expected in (
            user.get_session_auth_hash(),
            *user.get_session_auth_fallback_hash(),
        )
    )


def has_live_session(user, key):
    row = Session.objects.filter(pk=key, expire_date__gt=timezone.now()).first()
    return row is not None and valid_session(row.get_decoded(), user)


def _enroll_legacy_sessions(user):
    """Import pre-metadata sessions once, without retaining credentials or UA."""
    if AccountSessionInventory.objects.filter(
        user=user, legacy_sessions_scanned_at__isnull=False
    ).exists():
        return

    with transaction.atomic():
        inventory, _created = AccountSessionInventory.objects.get_or_create(user=user)
        inventory = AccountSessionInventory.objects.select_for_update().get(
            pk=inventory.pk
        )
        if inventory.legacy_sessions_scanned_at is not None:
            return

        now = timezone.now()
        imported = []
        untracked = Session.objects.filter(
            accountsession__isnull=True, expire_date__gt=now
        ).iterator(chunk_size=100)
        for session in untracked:
            data = session.get_decoded()
            if not owns_session(data, user):
                continue
            imported.append(
                AccountSession(
                    user=user,
                    session_id=session.pk,
                    device="unknown",
                    browser=None,
                    os=None,
                    signed_in_at=session_time(data.get(SIGN_IN)),
                    last_activity_at=session_time(data.get(ACTIVITY)) or now,
                )
            )
        AccountSession.objects.bulk_create(imported, ignore_conflicts=True)
        inventory.legacy_sessions_scanned_at = now
        inventory.save(update_fields=["legacy_sessions_scanned_at"])


def account_sessions(user):
    """Yield this user's tracked live sessions after one-time legacy enrollment.

    A session created by an old worker after the scan can be missed until its
    next request reaches a worker that records session metadata.
    """
    _enroll_legacy_sessions(user)
    candidates = Session.objects.filter(
        accountsession__user=user, expire_date__gt=timezone.now()
    ).select_related("accountsession")
    for session in candidates.iterator(chunk_size=100):
        data = session.get_decoded()
        if owns_session(data, user):
            yield session, data


def public_session_id(key):
    # Stable across legacy metadata enrollment, but never a session credential.
    digest = salted_hmac(
        "accounts.profile-session-id", key, algorithm="sha256"
    ).digest()
    return UUID(bytes=digest[:16], version=4)


def list_sessions(user, current_key):
    rows = []
    for session, data in account_sessions(user):
        if not valid_session(data, user):
            continue
        metadata = getattr(session, "accountsession", None)
        rows.append(
            {
                "id": public_session_id(session.pk),
                "device": metadata.device if metadata else "unknown",
                "browser": metadata.browser if metadata else None,
                "os": metadata.os if metadata else None,
                "signed_in_at": metadata.signed_in_at
                if metadata
                else session_time(data.get(SIGN_IN)),
                "last_activity_at": metadata.last_activity_at
                if metadata
                else session_time(data.get(ACTIVITY)),
                "current": session.pk == current_key,
            }
        )
    return sorted(
        rows,
        key=lambda row: (
            row["current"],
            row["last_activity_at"].timestamp()
            if row["last_activity_at"]
            else float("-inf"),
        ),
        reverse=True,
    )


def delete_sessions(keys):
    """Lock session rows first, in stable order, before cascading metadata deletes."""
    sessions = Session.objects.filter(pk__in=keys)
    locked = list(
        sessions.select_for_update().order_by("pk").values_list("pk", flat=True)
    )
    deleted, _counts = Session.objects.filter(pk__in=locked).delete()
    return bool(deleted)


def revoke_session(user, current_key, target_id):
    for session, data in account_sessions(user):
        if (
            session.pk != current_key
            and public_session_id(session.pk) == target_id
            and valid_session(data, user)
        ):
            return delete_sessions([session.pk])
    return False


def revoke_other_sessions(user, current_key):
    return delete_sessions(
        [
            session.pk
            for session, _data in account_sessions(user)
            if session.pk != current_key
        ]
    )
