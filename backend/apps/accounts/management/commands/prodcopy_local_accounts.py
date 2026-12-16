"""Provision synthetic sign-in accounts after a guarded local restore."""

import re

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.hashers import make_password
from django.core.management.base import BaseCommand, CommandError
from django.db import DatabaseError, transaction
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.accounts.prodcopy_server import (
    marker_file_path,
    require_local_debug_postgres,
    require_local_prodcopy_server,
)
from apps.organizations.models import Organization

TARGET_DATABASE = "polypbase_prodcopy"
CONFIG_FILENAME = "prodcopy-accounts.env"
Role = OrganizationMembership.Role
ACCOUNTS = (
    ("VIEWER", Role.VIEWER, "Reader"),
    ("LAB_TECHNICIAN", Role.LAB_TECHNICIAN, "Technician"),
    ("ADMIN", Role.ADMIN, "Admin"),
)
CONFIG_KEYS = ("INSTITUTION_ID",) + tuple(
    f"{prefix}_{field}"
    for prefix, _, _ in ACCOUNTS
    for field in ("USERNAME", "PASSWORD")
)
# The prefix cannot collide with the anonymizer's user-<pk> usernames.
USERNAME_PATTERN = re.compile(r"prodcopy-[a-z0-9][a-z0-9-]{0,53}")


def load_config():
    """Read literal key/value pairs without exporting or expanding any value."""
    path = marker_file_path().with_name(CONFIG_FILENAME)
    values = {}
    try:
        with path.open(encoding="utf-8-sig") as file:
            for number, line in enumerate(file, start=1):
                if not line.strip() or line.lstrip().startswith("#"):
                    continue
                key, separator, value = line.rstrip("\r\n").partition("=")
                if not separator or key not in CONFIG_KEYS or key in values:
                    raise CommandError(
                        f"Invalid prod-copy accounts configuration at line {number}: "
                        "expected a supported, non-duplicate KEY=value entry."
                    )
                values[key] = value
    except FileNotFoundError:
        template = "\n".join(f"{key}=" for key in CONFIG_KEYS)
        raise CommandError(
            f"Create {path} (outside the repository) using this template. "
            "Fill in an active institution ID, three distinct prodcopy- usernames, "
            "and local-only passwords. See docs/operations/local-prod-copy.md.\n"
            f"{template}"
        ) from None
    except (OSError, UnicodeError):
        raise CommandError(
            "Cannot read the prod-copy accounts file as UTF-8."
        ) from None

    for key in CONFIG_KEYS:
        if not values.get(key, "").strip():
            raise CommandError(f"Set a non-empty value for {key} in {CONFIG_FILENAME}.")

    raw_id = values["INSTITUTION_ID"]
    if not re.fullmatch(r"[1-9][0-9]{0,18}", raw_id) or int(raw_id) > 2**63 - 1:
        raise CommandError("INSTITUTION_ID must be a positive numeric ID.")
    usernames = [values[f"{prefix}_USERNAME"] for prefix, _, _ in ACCOUNTS]
    if not all(USERNAME_PATTERN.fullmatch(username) for username in usernames):
        raise CommandError(
            "Each username must start with prodcopy- and use lowercase ASCII "
            "letters, digits or hyphens (up to 63 characters total)."
        )
    if len(set(usernames)) != len(ACCOUNTS):
        raise CommandError("The three prod-copy usernames must be distinct.")
    return int(raw_id), values


class Command(BaseCommand):
    help = "Create or refresh three institution-scoped sign-ins on the local prod-copy."
    requires_system_checks = []

    def handle(self, *args, **options):
        if settings.DATABASES.get("default", {}).get("NAME") != TARGET_DATABASE:
            raise CommandError(
                "Refusing to run: POSTGRES_DB must be polypbase_prodcopy."
            )
        require_local_debug_postgres()
        institution_id, values = load_config()
        try:
            require_local_prodcopy_server(expected_database=TARGET_DATABASE)
            with transaction.atomic():
                self._provision(institution_id, values)
        except DatabaseError:
            raise CommandError(
                "Could not provision prod-copy accounts; no changes were committed. "
                "Check the local database and whether the synthetic identities are already in use."
            ) from None
        self.stdout.write(
            self.style.SUCCESS("Three local prod-copy accounts are ready.")
        )

    @staticmethod
    def _provision(institution_id, values):
        institution = (
            Organization.objects.select_for_update()
            .filter(pk=institution_id, is_active=True)
            .first()
        )
        if institution is None:
            raise CommandError(
                "INSTITUTION_ID does not identify an active institution."
            )

        for prefix, role, last_name in ACCOUNTS:
            username = values[f"{prefix}_USERNAME"]
            user, _ = get_user_model().objects.update_or_create(
                username=username,
                defaults={
                    "first_name": "ProdCopy",
                    "last_name": last_name,
                    "email": f"{username}@example.invalid",
                    "password": make_password(values[f"{prefix}_PASSWORD"]),
                    "is_active": True,
                    "is_staff": False,
                    "is_superuser": False,
                },
            )
            user.groups.clear()
            user.user_permissions.clear()
            memberships = OrganizationMembership.objects.filter(user=user)
            memberships.exclude(organization=institution).delete()
            OrganizationMembership.objects.update_or_create(
                user=user,
                organization=institution,
                defaults={
                    "role": role,
                    "is_active": True,
                    "is_responsable": False,
                    "is_hidden_from_team": False,
                    "starts_on": timezone.localdate(),
                    "ends_on": None,
                },
            )
