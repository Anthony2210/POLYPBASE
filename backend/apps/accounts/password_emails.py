"""Password-setup emails and the background delivery used by password reset.

The public password-reset endpoint answers identically whether or not an
address has an account, so it must not wait for SMTP either: a synchronous
send would let the response time reveal account existence. This deployment
has no task queue, and adding one (Celery and friends) for a single email
type is out of proportion, so reset emails are delivered on a small stdlib
worker pool. The worker resolves the submitted address to an account, which
keeps the request path free of account-dependent work. Invitation emails
stay synchronous on purpose: an admin sends them inside a transaction whose
rollback depends on the send result.

Tests patch ``queue_password_reset_email`` or ``_executor`` to run inline.
"""

import logging
from concurrent.futures import ThreadPoolExecutor
import threading

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core.mail import send_mail
from django.db import close_old_connections
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode

from .models import INVITATION_DEFAULT_EMAIL_LANGUAGE, InterfaceLanguage
from .tokens import (
    INVITATION_TOKEN_PREFIX,
    institution_invitation_token_generator,
    invitation_token_generator,
)

logger = logging.getLogger(__name__)

# Bounded pool: reset requests are already rate-limited per client IP and per
# account, so the pending queue cannot grow without bound in practice.
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="password-email")

# Explicit bound on pending (queued or running) reset emails. When the bound is
# reached the caller answers 503 uniformly instead of silently dropping the
# email behind a normal 204.
PENDING_EMAIL_LIMIT = 100
_pending_slots = threading.BoundedSemaphore(PENDING_EMAIL_LIMIT)

# Team invitation email per language chosen by the inviter; `{link}` is the only
# placeholder. Every version states the same facts: account created, one-time
# link, valid 24 hours. The text lives here rather than in the Django catalogs
# because the Japanese catalog only holds reviewer-validated strings, and this
# Japanese text is not reviewed yet.
INVITATION_EMAILS = {
    InterfaceLanguage.FRENCH: (
        "Invitation Polypbase",
        "Bonjour,\n\n"
        "Un compte Polypbase a été créé pour vous.\n\n"
        "Choisissez votre mot de passe avec ce lien à usage unique :\n"
        "{link}\n\n"
        "Ce lien est valable 24 heures et ne peut être utilisé qu'une seule fois.\n",
    ),
    InterfaceLanguage.ENGLISH: (
        "Invitation Polypbase",
        "Hello,\n\n"
        "A Polypbase account has been created for you.\n\n"
        "Use this one-time link to choose your password:\n"
        "{link}\n\n"
        "This link is valid for 24 hours and can only be used once.\n",
    ),
    # Pending human review.
    InterfaceLanguage.JAPANESE: (
        "Polypbaseへの招待",
        "こんにちは。\n\n"
        "Polypbaseのアカウントが作成されました。\n\n"
        "次の1回限りのリンクからパスワードを設定してください。\n"
        "{link}\n\n"
        "このリンクの有効期限は24時間で、1回のみ使用できます。\n",
    ),
}


def invitation_email(language, link):
    """Return the invitation subject and body; an unknown language gets English."""
    subject, body = INVITATION_EMAILS.get(
        language, INVITATION_EMAILS[INVITATION_DEFAULT_EMAIL_LANGUAGE]
    )
    return subject, body.format(link=link)


# Institution Responsable invitation email per language chosen by the sender;
# `{institution_name}` and `{link}` are the only placeholders. Every version
# states the same facts: invited as Administrator and Manager of the institution,
# one-time link usable with a new or existing account, valid 7 days.
INSTITUTION_INVITATION_EMAILS = {
    InterfaceLanguage.FRENCH: (
        "Invitation Polypbase",
        "Bonjour,\n\n"
        "Vous êtes invité(e) à devenir administrateur et responsable de la structure "
        "« {institution_name} » sur Polypbase.\n\n"
        "Acceptez cette invitation avec un compte existant ou en créant un compte "
        "grâce à ce lien à usage unique :\n"
        "{link}\n\n"
        "Ce lien est valable 7 jours et ne peut être utilisé qu'une seule fois.\n",
    ),
    InterfaceLanguage.ENGLISH: (
        "Invitation Polypbase",
        "Hello,\n\n"
        'You have been invited to become Administrator and Manager of "{institution_name}" '
        "on Polypbase.\n\n"
        "Accept this invitation with an existing account or by creating a new account "
        "using this one-time link:\n"
        "{link}\n\n"
        "This link is valid for 7 days and can only be used once.\n",
    ),
    # Pending human review.
    InterfaceLanguage.JAPANESE: (
        "Polypbaseへの招待",
        "こんにちは。\n\n"
        "Polypbaseで機関「{institution_name}」の管理者および責任者として招待されました。\n\n"
        "既存のアカウントまたは新規アカウントで、次の1回限りのリンクから招待を受諾してください。\n"
        "{link}\n\n"
        "このリンクの有効期限は7日間で、1回のみ使用できます。\n",
    ),
}


def institution_invitation_email(language, *, institution_name, link):
    """Return subject and body for an institution Responsable invitation."""
    subject, body = INSTITUTION_INVITATION_EMAILS.get(
        language, INSTITUTION_INVITATION_EMAILS[INVITATION_DEFAULT_EMAIL_LANGUAGE]
    )
    return subject, body.format(institution_name=institution_name, link=link)


def institution_invitation_link(invitation):
    """Build an institution invitation link with the secret in the URL fragment.

    SECURITY: Keeping the token in the fragment prevents browsers from sending
    it to servers in request paths or Referer headers.
    """
    token = institution_invitation_token_generator.make_token(invitation)
    return f"{settings.PUBLIC_BASE_URL}/institution-invitation#token={token}"


def send_institution_invitation_email(invitation, *, institution_name, link):
    """Send one institution Responsable invitation email in its chosen language."""
    subject, message = institution_invitation_email(
        invitation.email_language,
        institution_name=institution_name,
        link=link,
    )
    return send_mail(
        subject,
        message,
        settings.DEFAULT_FROM_EMAIL,
        [invitation.invited_email],
        fail_silently=False,
    )


def password_setup_link(user, *, invitation=None):
    """Build a setup link; `invitation` is the issued AccountInvitation, or None for a reset."""
    uid = urlsafe_base64_encode(force_bytes(user.pk))
    if invitation is not None:
        token = f"{INVITATION_TOKEN_PREFIX}{invitation_token_generator.make_token(invitation)}"
    else:
        token = default_token_generator.make_token(user)
    return f"{settings.PUBLIC_BASE_URL}/reset-password/{uid}/{token}"


def send_password_email(user, *, invitation=None):
    """Send one password-setup email; invitation text for an invitation, reset text otherwise.

    An invitation email uses the language stored on the invitation, never the
    recipient's interface preference.
    """
    link = password_setup_link(user, invitation=invitation)
    if invitation is not None:
        subject, message = invitation_email(invitation.email_language, link)
    else:
        subject = "Réinitialisation de votre mot de passe Polypbase"
        message = (
            "Bonjour,\n\n"
            "Vous avez demandé la réinitialisation de votre mot de passe Polypbase.\n"
            "Choisissez un nouveau mot de passe avec ce lien à usage unique :\n"
            f"{link}\n\n"
            "Ce lien est valable une heure. Si vous n'êtes pas à l'origine de cette "
            "demande, ignorez ce message : votre mot de passe reste inchangé.\n"
        )

    return send_mail(
        subject,
        message,
        settings.DEFAULT_FROM_EMAIL,
        [user.email],
        fail_silently=False,
    )


def deliver_password_reset_email(email, account_id=None):
    """Send the reset email of the account owning this address, if any.

    Meant to run on a worker thread: the account lookup happens here, off the
    request path, so the reset answer and its timing cannot depend on whether
    the address has an account. Log lines never carry the address.
    """
    close_old_connections()
    try:
        eligible = get_user_model().objects.filter(email=email, is_active=True)
        if account_id is not None:
            eligible = eligible.filter(pk=account_id)
        matching_users = list(eligible[:2])
        if len(matching_users) > 1:
            logger.error("Ambiguous email identity encountered during password reset.")
        user = matching_users[0] if len(matching_users) == 1 else None
        if user is not None:
            send_password_email(user)
    except Exception:
        # The public response has already been sent, so a delivery failure is
        # logged only and never changes the reset answer.
        logger.exception("Password-reset email delivery failed")
    finally:
        close_old_connections()


def queue_password_reset_email(email, *, account_id=None):
    """Queue the reset email of one submitted address off the request thread.

    SECURITY: the reset endpoint returns without waiting for SMTP, so the
    response time cannot distinguish an existing account from an unknown
    address. Only the submitted address (and, for Profile, the account ID)
    crosses the thread boundary; the request never does.

    Returns False when the bounded queue is full or the submission fails — the
    pending slot is released in both cases and the caller answers 503
    uniformly, so saturation never masquerades as a normal acceptance.
    """
    if not _pending_slots.acquire(blocking=False):
        logger.warning("Password-reset email queue full")
        return False
    try:
        args = (email,) if account_id is None else (email, account_id)
        _executor.submit(_deliver_and_release_slot, *args)
    except Exception:
        _pending_slots.release()
        logger.exception("Password-reset email could not be queued")
        return False
    return True


def _deliver_and_release_slot(email, account_id=None):
    try:
        deliver_password_reset_email(email, account_id)
    finally:
        _pending_slots.release()
