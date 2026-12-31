"""Validate, create, and audit a new empty institution in one transaction."""

from dataclasses import dataclass
from unicodedata import category

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction

from apps.audit.writer import write_institution_created
from apps.taxonomy.countries import normalize_country_code

from .models import Organization, validate_institution_time_zone

NAME_MAX_LENGTH = Organization._meta.get_field("name").max_length
CITY_MAX_LENGTH = Organization._meta.get_field("city").max_length

ERROR_MESSAGES = {
    "name": {
        "required": "Institution name is required.",
        "invalid": "Enter a valid single-line institution name.",
        "too_long": f"Institution name must be at most {NAME_MAX_LENGTH} characters.",
        "duplicate": "An institution with this name already exists.",
    },
    "city": {
        "required": "City is required.",
        "invalid": "Enter a valid single-line city name.",
        "too_long": f"City must be at most {CITY_MAX_LENGTH} characters.",
    },
    "country": {
        "required": "Country code is required.",
        "invalid": "Enter a valid ISO 3166-1 alpha-2 country code.",
    },
    "time_zone": {
        "required": "IANA time zone is required.",
        "invalid_time_zone": "Enter a valid IANA time zone.",
    },
    "actor": {
        "required": "An actor user is required.",
        "invalid": "A persisted user account is required as actor.",
        "inactive": "An active user account is required as actor.",
    },
}


@dataclass(frozen=True)
class ValidatedInstitutionInput:
    """Normalized inputs ready to create one empty institution."""

    name: str
    city: str
    country: str
    time_zone: str


class InstitutionCreationInvalid(Exception):
    """Carry one stable error code per invalid field."""

    def __init__(self, errors):
        self.errors = dict(errors)
        super().__init__(self.format_messages())

    def format_messages(self):
        parts = []
        for field, code in self.errors.items():
            message = ERROR_MESSAGES.get(field, {}).get(code, code)
            parts.append(f"{field}: {message}")
        return "; ".join(parts)


def _has_control_character(value):
    return any(category(char) == "Cc" for char in value)


def _validate_single_line_text(raw, *, max_length):
    if raw is None:
        return None, "required"
    if not isinstance(raw, str):
        return None, "invalid"
    if _has_control_character(raw):
        return None, "invalid"
    cleaned = raw.strip()
    if not cleaned:
        return None, "required"
    if len(cleaned) > max_length:
        return None, "too_long"
    return cleaned, None


def _validate_country(raw):
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, "required"
    normalized = normalize_country_code(raw)
    if normalized is None:
        return None, "invalid"
    return normalized, None


def _validate_time_zone(raw):
    # INVARIANT: Institution time zone is explicit; never default to Europe/Paris.
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, "required"
    try:
        validate_institution_time_zone(raw)
    except ValidationError:
        return None, "invalid_time_zone"
    return raw, None


def _validate_actor(actor):
    if actor is None:
        return "required"
    user_model = get_user_model()
    if not isinstance(actor, user_model) or actor._state.adding or actor.pk is None:
        return "invalid"
    if not actor.is_active:
        return "inactive"
    return None


def validate_institution_creation(
    *,
    name,
    city,
    country,
    time_zone,
    check_duplicate=True,
    exclude_organization_id=None,
):
    """Validate and normalize inputs for a new empty institution.

    Reuses the provenance ISO 3166-1 alpha-2 country list and the model's IANA
    time zone validator without introducing a second list. Raises
    ``InstitutionCreationInvalid`` with stable per-field codes on any failure.
    """
    errors = {}

    cleaned_name, name_error = _validate_single_line_text(
        name, max_length=NAME_MAX_LENGTH
    )
    if name_error:
        errors["name"] = name_error

    cleaned_city, city_error = _validate_single_line_text(
        city, max_length=CITY_MAX_LENGTH
    )
    if city_error:
        errors["city"] = city_error

    cleaned_country, country_error = _validate_country(country)
    if country_error:
        errors["country"] = country_error

    cleaned_time_zone, tz_error = _validate_time_zone(time_zone)
    if tz_error:
        errors["time_zone"] = tz_error

    if check_duplicate and "name" not in errors:
        duplicates = Organization.objects.filter(name__iexact=cleaned_name)
        if exclude_organization_id is not None:
            duplicates = duplicates.exclude(pk=exclude_organization_id)
        if duplicates.exists():
            errors["name"] = "duplicate"

    if errors:
        raise InstitutionCreationInvalid(errors)

    return ValidatedInstitutionInput(
        name=cleaned_name,
        city=cleaned_city,
        country=cleaned_country,
        time_zone=cleaned_time_zone,
    )


def create_institution(*, name, city, country, time_zone, actor):
    """Create one empty institution and its creation audit row atomically.

    Authorization is enforced by the caller (for example, the
    ``create_institution`` management command requires an active Django
    superuser; future endpoints will check the platform privilege). The service
    still requires an active, persisted ``actor`` so the audit log always
    records who created the institution.

    Side effects: inserts one ``Organization`` row and one ``AuditLog`` row
    (catalogue action ``institution_created``) inside a single transaction. No
    membership is created, the actor receives no access, and nothing is copied
    from any other institution.
    """
    actor_error = _validate_actor(actor)
    try:
        validated = validate_institution_creation(
            name=name,
            city=city,
            country=country,
            time_zone=time_zone,
            check_duplicate=True,
        )
    except InstitutionCreationInvalid as error:
        if actor_error:
            error.errors["actor"] = actor_error
            raise InstitutionCreationInvalid(error.errors) from None
        raise
    if actor_error:
        raise InstitutionCreationInvalid({"actor": actor_error})

    try:
        with transaction.atomic():
            organization = Organization.objects.create(
                name=validated.name,
                city=validated.city,
                country=validated.country,
                time_zone=validated.time_zone,
            )
            write_institution_created(organization=organization, actor=actor)
    except IntegrityError as error:
        # Handle concurrent inserts racing past the duplicate pre-check.
        if Organization.objects.filter(name__iexact=validated.name).exists():
            raise InstitutionCreationInvalid({"name": "duplicate"}) from error
        raise

    return organization
