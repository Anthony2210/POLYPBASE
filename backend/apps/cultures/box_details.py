"""Admin edits of a Box's descriptive details: notes, volume and entry date.

The write is scoped to the active institution, refuses unknown fields and uses
the client's expected previous values as its concurrency guard, compared under
the Box row lock. An unchanged submission writes nothing and records no audit.
Past audits and measurements are never modified.
"""

from collections.abc import Mapping

from django.db import transaction
from django.utils import timezone
from django.utils.translation import gettext_lazy as _
from rest_framework import serializers
from rest_framework.exceptions import APIException, ErrorDetail, PermissionDenied

from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import user_can_administer_organization
from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action
from apps.measurements.models import BiologicalMeasurement

from .services import _locked_box

AUDIT_ACTION_CODE = "box_details_updated"
EDITABLE_FIELDS = ("notes", "volume_liters", "entered_on")
# Same keys as the creation audit's ``valeurs`` and legacy box modifications.
AUDIT_FIELD_KEYS = {
    "notes": "note",
    "volume_liters": "volume_litres",
    "entered_on": "date_entree",
}
ENTERED_ON_IN_FUTURE = "box_entered_on_in_future"
ENTERED_ON_AFTER_FIRST_MEASUREMENT = "box_entered_on_after_first_measurement"
DETAILS_CHANGED = "box_details_changed"


def _volume_field(**kwargs):
    # The creation rule (AutomaticBoxCreateSerializer.volume_liters): an empty
    # value means unknown and is never 0; 0 itself is a real volume.
    return serializers.DecimalField(
        max_digits=5, decimal_places=2, required=False, allow_null=True, **kwargs
    )


def _normalized_volume(value):
    # As the creation intent does: -0.00 is stored and compared as 0.00.
    return value.copy_abs() if value is not None and value == 0 else value


class _StrictSerializer(serializers.Serializer):
    """Refuse any field the contract does not declare."""

    def to_internal_value(self, data):
        if isinstance(data, Mapping):
            unknown = set(data) - set(self.fields)
            if unknown:
                raise serializers.ValidationError(
                    {key: _("This field is not accepted.") for key in sorted(unknown)}
                )
        return super().to_internal_value(data)


class BoxDetailsExpectedSerializer(_StrictSerializer):
    """Previous values the client saw, compared exactly with the stored ones."""

    # Not trimmed: legacy notes may keep surrounding whitespace.
    notes = serializers.CharField(
        required=False, allow_blank=True, trim_whitespace=False
    )
    volume_liters = _volume_field()
    # A legacy Box may have no recorded entry date.
    entered_on = serializers.DateField(required=False, allow_null=True)

    def validate_volume_liters(self, value):
        return _normalized_volume(value)


class BoxDetailsUpdateSerializer(_StrictSerializer):
    """A partial update of the editable details with their expected values."""

    # Trimmed like the creation notes; blank clears the notes.
    notes = serializers.CharField(required=False, allow_blank=True)
    volume_liters = _volume_field()
    # Clearing a recorded entry date is not an accepted edit.
    entered_on = serializers.DateField(required=False)
    expected = BoxDetailsExpectedSerializer()

    def validate_volume_liters(self, value):
        return _normalized_volume(value)

    def validate_entered_on(self, value):
        # Same bound and code as box creation and the measurement date rules:
        # the institution's laboratory day (Django's Europe/Paris local date).
        if value > timezone.localdate():
            raise serializers.ValidationError(
                ErrorDetail(
                    _("The entry date cannot be in the future."),
                    code=ENTERED_ON_IN_FUTURE,
                )
            )
        return value

    def validate(self, attrs):
        changes = {field: attrs[field] for field in EDITABLE_FIELDS if field in attrs}
        if not changes:
            raise serializers.ValidationError(
                {"non_field_errors": [_("Provide at least one field to update.")]}
            )
        expected = attrs["expected"]
        missing = set(changes) - set(expected)
        extra = set(expected) - set(changes)
        errors = {
            field: [_("Provide the previous value of this field.")]
            for field in sorted(missing)
        }
        errors.update(
            {field: [_("This field is not being updated.")] for field in sorted(extra)}
        )
        if errors:
            raise serializers.ValidationError({"expected": errors})
        return {"changes": changes, "expected": expected}


class BoxDetailsConflict(APIException):
    """The stored details differ from the values the client expected (HTTP 409)."""

    status_code = 409

    def __init__(self, *, fields, current):
        super().__init__(
            {
                "code": DETAILS_CHANGED,
                "detail": _("The box details changed. Reload the box."),
                "fields": fields,
                "current": current,
            }
        )


class BoxDetailsInvalid(APIException):
    """The edit contradicts recorded data (HTTP 400)."""

    status_code = 400


def can_edit_box_details(*, user, organization):
    """Return whether the user may edit details of a Box in this institution.

    Same rule as the other admin box actions (user_can_administer_organization).
    """
    return bool(
        user
        and user.is_authenticated
        and organization is not None
        and user_can_administer_organization(user, organization)
    )


def is_box_details_editor(*, user, organization, role):
    """Apply the same rule from an already-read active membership role."""
    return bool(
        user
        and user.is_authenticated
        and organization is not None
        and organization.is_active
        and (user.is_superuser or role == OrganizationMembership.Role.ADMIN)
    )


def _current_values(box):
    return {field: getattr(box, field) for field in EDITABLE_FIELDS}


def _wire_value(field, value):
    """Render a value as the box detail does; empty stays distinct from 0."""
    if value is None:
        return None
    if field == "volume_liters":
        return format(_normalized_volume(value), ".2f")
    if field == "entered_on":
        return value.isoformat()
    return value


def _first_measurement_on(box):
    # Every recorded biological measurement of this Box, duplicates included:
    # the entry date must not postdate any of them.
    return (
        BiologicalMeasurement.objects.filter(box_id=box.pk)
        .order_by("measured_on")
        .values_list("measured_on", flat=True)
        .first()
    )


@transaction.atomic
def update_box_details(*, box, organization, user, changes, expected):
    """Apply an admin's partial details edit under the Box lock.

    ``changes`` and ``expected`` come from ``BoxDetailsUpdateSerializer``. The
    caller has authorized the actor in ``organization``; the lookup is scoped to
    it, so a Box that left it meanwhile raises Box.DoesNotExist with nothing
    written. Return ``(box, changed)``.
    """
    box = _locked_box(box, organization=organization)
    # SECURITY: Recheck after the lock; the role may have changed meanwhile.
    if not can_edit_box_details(user=user, organization=box.organization):
        raise PermissionDenied()
    current = _current_values(box)
    stale = [
        field
        for field in EDITABLE_FIELDS
        if field in expected and expected[field] != current[field]
    ]
    if stale:
        raise BoxDetailsConflict(
            fields=stale,
            current={
                field: _wire_value(field, value) for field, value in current.items()
            },
        )
    changed = {
        field: value for field, value in changes.items() if value != current[field]
    }
    if not changed:
        return box, False
    if "entered_on" in changed:
        first_measurement_on = _first_measurement_on(box)
        if (
            first_measurement_on is not None
            and changed["entered_on"] > first_measurement_on
        ):
            raise BoxDetailsInvalid(
                {
                    "code": ENTERED_ON_AFTER_FIRST_MEASUREMENT,
                    "entered_on": [
                        _("The entry date cannot be after the first record of the box.")
                    ],
                    "first_measurement_on": first_measurement_on.isoformat(),
                }
            )
    for field, value in changed.items():
        setattr(box, field, value)
    box.save(update_fields=[field for field in EDITABLE_FIELDS if field in changed])
    envelope = prepare_audit_action(
        AUDIT_ACTION_CODE,
        action=AuditLog.Action.UPDATE,
        object_type="box",
        facts={"boxCode": box.global_code},
    )
    AuditLog.objects.create(
        organization=box.organization,
        user=user,
        action=AuditLog.Action.UPDATE,
        object_type="box",
        object_id=box.global_code,
        description=f"Box details updated: {box.global_code}",
        metadata={
            "event": AUDIT_ACTION_CODE,
            "box_id": box.pk,
            "modifications": {
                AUDIT_FIELD_KEYS[field]: {
                    "avant": _wire_value(field, current[field]),
                    "apres": _wire_value(field, changed[field]),
                }
                for field in EDITABLE_FIELDS
                if field in changed
            },
            "catalogue_action": envelope,
        },
    )
    return box, True
