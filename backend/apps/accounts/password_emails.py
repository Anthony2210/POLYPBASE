"""Password-setup emails and the background delivery used by password reset.

The public password-reset endpoint answers identically whether or not an
address has an account, so it must not wait for SMTP either: a synchronous
send would let the response time reveal account existence. This deployment
has no task queue, and adding one (Celery and friends) for a single email
type is out of proportion, so reset emails are delivered on a small stdlib
worker pool. Invitation emails stay synchronous on purpose: an admin sends
them inside a transaction whose rollback depends on the send result.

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

from .tokens import INVITATION_TOKEN_PREFIX, invitation_token_generator

logger = logging.getLogger(__name__)

# Bounded pool: reset requests are already rate-limited per client IP and per
# account, so the pending queue cannot grow without bound in practice.
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="password-email")

# Explicit bound on pending (queued or running) reset emails. When the bound is
# reached the email is dropped with a warning; the HTTP answer is unchanged.
PENDING_EMAIL_LIMIT = 100
_pending_slots = threading.BoundedSemaphore(PENDING_EMAIL_LIMIT)


def password_setup_link(user, *, invitation=None):
    """Build a setup link; `invitation` is the issued AccountInvitation, or None for a reset."""
    uid = urlsafe_base64_encode(force_bytes(user.pk))
    if invitation is not None:
        token = f"{INVITATION_TOKEN_PREFIX}{invitation_token_generator.make_token(invitation)}"
    else:
        token = default_token_generator.make_token(user)
    return f"{settings.PUBLIC_BASE_URL}/reset-password/{uid}/{token}"


def send_password_email(user, *, invitation=None):
    """Send one password-setup email; invitation text for an invitation, reset text otherwise."""
    link = password_setup_link(user, invitation=invitation)
    if invitation is not None:
        subject = "Invitation Polypbase"
        message = (
            "Hello,\n\n"
            "A Polypbase account has been created for you.\n\n"
            "Use this one-time link to choose your password:\n"
            f"{link}\n\n"
            "This link is valid for 24 hours and can only be used once.\n"
        )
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


def deliver_password_reset_email(user_id):
    """Send the reset email of one account; meant to run on a worker thread."""
    close_old_connections()
    try:
        user = get_user_model().objects.filter(pk=user_id, is_active=True).first()
        if user is not None:
            send_password_email(user)
    except Exception:
        # The public response has already been sent, so a delivery failure is
        # logged only and never changes the reset answer.
        logger.exception("Password-reset email delivery failed")
    finally:
        close_old_connections()


def queue_password_reset_email(user_id):
    """Deliver a reset email off the request thread.

    SECURITY: the reset endpoint returns without waiting for SMTP, so the
    response time cannot distinguish an existing account from an unknown
    address. Only the account identifier crosses the thread boundary; the
    request object never does.
    """
    if not _pending_slots.acquire(blocking=False):
        # Queue full: drop the email instead of growing without bound. The
        # warning carries no address, and the public response is unchanged.
        logger.warning("Password-reset email queue full; dropping one reset email")
        return
    _executor.submit(_deliver_and_release_slot, user_id)


def _deliver_and_release_slot(user_id):
    try:
        deliver_password_reset_email(user_id)
    finally:
        _pending_slots.release()
