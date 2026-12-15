"""Validate, update and audit the institution temperature deviation thresholds."""

from decimal import Decimal, InvalidOperation

from django.db import transaction
from rest_framework.exceptions import PermissionDenied

from .models import Organization

WATCH_FIELD = "temperature_watch_threshold_c"
OUT_FIELD = "temperature_out_threshold_c"
THRESHOLD_FIELDS = (WATCH_FIELD, OUT_FIELD)
# Three digits with one decimal place, as stored.
MAX_THRESHOLD_C = Decimal("99.9")
ONE_DECIMAL = Decimal("0.1")

AUDIT_ACTION_CODE = "institution_temperature_thresholds_updated"
AUDIT_OBJECT_TYPE = "temperature_thresholds"
AUDIT_DESCRIPTION = "Institution temperature thresholds updated"


class TemperatureThresholdsInvalid(Exception):
    """Carry one stable error code per field for the client to translate."""

    def __init__(self, errors):
        super().__init__(errors)
        self.errors = errors


def _parse_threshold(raw):
    """Return ``(value, None)`` or ``(None, error_code)`` for one submitted value."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return None, "required"
    if isinstance(raw, bool) or not isinstance(raw, (int, float, str)):
        return None, "invalid"
    try:
        # str() keeps a JSON float such as 0.5 at its written decimal value.
        value = Decimal(str(raw).strip())
    except InvalidOperation:
        return None, "invalid"
    if not value.is_finite():
        return None, "invalid"
    if value <= 0:
        return None, "not_positive"
    # Checked before quantize, which cannot represent very large values.
    if value > MAX_THRESHOLD_C:
        return None, "too_large"
    if value != value.quantize(ONE_DECIMAL):
        return None, "too_precise"
    return value.quantize(ONE_DECIMAL), None


def validate_temperature_thresholds(data):
    """Return both thresholds as one-decimal Decimals or raise with field codes.

    Both are required and strictly positive, with at most one decimal place,
    and the watch threshold must be strictly below the out-of-range threshold.
    """
    if not isinstance(data, dict):
        raise TemperatureThresholdsInvalid(
            {field: "required" for field in THRESHOLD_FIELDS}
        )
    values, errors = {}, {}
    for field in THRESHOLD_FIELDS:
        value, error = _parse_threshold(data.get(field))
        if error:
            errors[field] = error
        else:
            values[field] = value
    if not errors and values[WATCH_FIELD] >= values[OUT_FIELD]:
        errors[OUT_FIELD] = "not_above_watch"
    if errors:
        raise TemperatureThresholdsInvalid(errors)
    return values


def serialize_temperature_thresholds(organization, *, can_edit):
    """Expose the thresholds as exact decimal strings, never binary floats."""
    return {
        WATCH_FIELD: format(organization.temperature_watch_threshold_c, "f"),
        OUT_FIELD: format(organization.temperature_out_threshold_c, "f"),
        "can_edit": can_edit,
    }


def update_temperature_thresholds(*, organization_id, actor, values):
    """Save validated thresholds for an institution administered by ``actor``.

    The caller passes the active institution's ID and values returned by
    ``validate_temperature_thresholds``. The institution row stays locked from
    read to audit, so the recorded old values are the ones actually replaced.
    An unchanged submission writes nothing. A change writes one audit row with
    the old and new values in the same transaction.
    """
    from apps.accounts.permissions import user_can_administer_organization
    from apps.audit.models import AuditLog
    from apps.audit.writer import prepare_audit_action

    with transaction.atomic():
        organization = Organization.objects.select_for_update().get(pk=organization_id)
        # SECURITY: Recheck under the lock; the role may have changed meanwhile.
        if not user_can_administer_organization(actor, organization):
            raise PermissionDenied(
                "This account cannot change the institution settings."
            )
        changes = {
            field: {
                "avant": format(getattr(organization, field), "f"),
                "apres": format(values[field], "f"),
            }
            for field in THRESHOLD_FIELDS
            if getattr(organization, field) != values[field]
        }
        if not changes:
            return organization
        for field in THRESHOLD_FIELDS:
            setattr(organization, field, values[field])
        organization.save(update_fields=list(THRESHOLD_FIELDS))
        # Validates the catalogue code and coarse pair before the row is written.
        prepare_audit_action(
            AUDIT_ACTION_CODE,
            action=AuditLog.Action.UPDATE,
            object_type=AUDIT_OBJECT_TYPE,
            facts={},
        )
        AuditLog.objects.create(
            organization=organization,
            user=actor,
            action=AuditLog.Action.UPDATE,
            object_type=AUDIT_OBJECT_TYPE,
            object_id="",
            description=AUDIT_DESCRIPTION,
            metadata={
                "event": AUDIT_ACTION_CODE,
                "valeurs": {
                    field: format(values[field], "f") for field in THRESHOLD_FIELDS
                },
                "modifications": changes,
            },
        )
    return organization
