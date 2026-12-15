"""Shared authentication input normalization and rate-limit responses."""

import re

from django.utils.translation import gettext as _
from rest_framework import status
from rest_framework.response import Response


def normalize_email(value):
    """Normalize an email identity, preserving invalid input for safe lookup."""
    candidate = str(value or "").strip()
    canonical = canonical_email(value)
    return canonical if canonical is not None else _ascii_lower(candidate)


def too_many_attempts(retry_seconds):
    response = Response(
        {"detail": _("Trop de tentatives. Réessayez plus tard.")},
        status=status.HTTP_429_TOO_MANY_REQUESTS,
    )
    response["Retry-After"] = str(max(1, retry_seconds))
    return response


def _ascii_lower(value):
    return str(value or "").translate(
        str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
    )


def canonical_email(value):
    candidate = str(value or "").strip()
    if candidate.count("@") != 1:
        return None
    local, domain = candidate.split("@")
    local = _ascii_lower(local)
    if (
        not local
        or local.startswith(".")
        or local.endswith(".")
        or ".." in local
        or not local.isascii()
        or not EMAIL_LOCAL_PATTERN.fullmatch(local)
    ):
        return None
    try:
        ascii_domain = domain.encode("idna").decode("ascii").lower()
    except UnicodeError:
        return None
    if not EMAIL_DOMAIN_PATTERN.fullmatch(ascii_domain):
        return None
    canonical = f"{local}@{ascii_domain}"
    return canonical if len(canonical) <= 254 else None


EMAIL_LOCAL_PATTERN = re.compile(r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$")
EMAIL_DOMAIN_PATTERN = re.compile(
    r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    r"(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$"
)
