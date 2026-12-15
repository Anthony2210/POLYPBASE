"""Server-side session ownership and revocation for the database session backend."""

from django.contrib.auth import HASH_SESSION_KEY, SESSION_KEY
from django.contrib.sessions.models import Session
from django.db.models import Q
from django.utils import timezone
from django.utils.crypto import constant_time_compare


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


def delete_sessions(keys):
    """Lock session rows first, in stable order, before cascading metadata deletes."""
    sessions = Session.objects.filter(pk__in=keys)
    locked = list(
        sessions.select_for_update().order_by("pk").values_list("pk", flat=True)
    )
    deleted, _counts = Session.objects.filter(pk__in=locked).delete()
    return bool(deleted)


def revoke_other_sessions(user, current_key):
    return delete_sessions(
        [
            session.pk
            for session, _data in account_sessions(user)
            if session.pk != current_key
        ]
    )
