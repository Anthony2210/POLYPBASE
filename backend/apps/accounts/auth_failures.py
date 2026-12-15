"""Shared failure reporting for sign-in and password re-check attempts."""

import logging

from apps.audit.models import AuditLog

logger = logging.getLogger("apps.accounts.api_views")


def record_failed_login(*, account, email, client_ip):
    """Audit and log a failed password check without recording the password."""
    logger.warning(
        "Failed login attempt",
        extra={
            "email": email,
            "client_ip": client_ip,
            "account_id": account.pk if account is not None else None,
        },
    )
    AuditLog.objects.create(
        user=account,
        action=AuditLog.Action.LOGIN,
        object_type="account",
        object_id=account.get_username() if account is not None else "",
        description="Failed login attempt",
        metadata={"client_ip": client_ip},
    )
