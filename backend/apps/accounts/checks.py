import os

from django.core.checks import Warning, register

# The account lockout was replaced by a per-client throttle, and its settings
# were renamed from AUTH_LOGIN_ACCOUNT_* to AUTH_LOGIN_CLIENT_*. Production
# sets none of the legacy names (verified), so a leftover one is a deployment
# mistake worth a warning.
LEGACY_LOGIN_ACCOUNT_VARIABLES = (
    "AUTH_LOGIN_ACCOUNT_MAX_FAILURES",
    "AUTH_LOGIN_ACCOUNT_WINDOW_SECONDS",
    "AUTH_LOGIN_ACCOUNT_BLOCK_SECONDS",
)


@register()
def check_legacy_login_account_variables(app_configs, **kwargs):
    """Warn when a pre-rename login throttle variable is still set."""

    return [
        Warning(
            f"{name} is set but no longer read; the login throttle uses the "
            "AUTH_LOGIN_CLIENT_* variables.",
            hint=f"Unset {name} and configure the matching AUTH_LOGIN_CLIENT_* variable.",
            id="accounts.W001",
        )
        for name in LEGACY_LOGIN_ACCOUNT_VARIABLES
        if os.environ.get(name)
    ]
