"""Server-side session ownership and revocation for the database session backend."""

from uuid import UUID

from django.contrib.auth import HASH_SESSION_KEY, SESSION_KEY
from django.contrib.sessions.models import Session
from django.db.models import Q
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac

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


def account_sessions(user):
    """Yield the account's live session rows, including untracked pre-deploy sessions."""
    candidates = (
        Session.objects.filter(expire_date__gt=timezone.now())
        .filter(Q(accountsession__user=user) | Q(accountsession__isnull=True))
        .select_related("accountsession")
    )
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
