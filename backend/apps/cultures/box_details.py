"""Admin edits of a Box's descriptive details: notes, volume and entry date.

The write is scoped to the active institution, refuses unknown fields and uses
the client's expected previous values as its concurrency guard, compared under
the Box row lock. An unchanged submission writes nothing and records no audit.
Past audits and measurements are never modified.
"""

from collections.abc import Mapping
from datetime import date

from django.core.exceptions import ObjectDoesNotExist
from django.db import transaction
from django.utils import timezone
from django.utils.translation import gettext_lazy as _
from rest_framework import serializers
from rest_framework.exceptions import APIException, ErrorDetail, PermissionDenied

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action
from apps.measurements.models import BiologicalMeasurement
from apps.measurements.services import get_active_measurement_role
from apps.organizations.calendar import institution_today

from .automatic_box_creation import (
    BOX_ENTERED_ON_IN_FUTURE,
    BOX_VOLUME_NEGATIVE,
    validate_box_volume,
)
from .models import (
    BoxMovement,
    HistoricalBoxMovement,
    SubcultureAllocation,
    SubcultureEvent,
)
from .services import _locked_box

AUDIT_ACTION_CODE = "box_details_updated"
EDITABLE_FIELDS = ("notes", "volume_liters", "entered_on")
# Same keys as the creation audit's ``valeurs`` and legacy box modifications.
AUDIT_FIELD_KEYS = {
    "notes": "note",
    "volume_liters": "volume_litres",
    "entered_on": "date_entree",
}
ENTERED_ON_IN_FUTURE = BOX_ENTERED_ON_IN_FUTURE
VOLUME_NEGATIVE = BOX_VOLUME_NEGATIVE
ENTERED_ON_AFTER_FIRST_MEASUREMENT = "box_entered_on_after_first_measurement"
ENTERED_ON_AFTER_MOVEMENT = "box_entered_on_after_movement"
ENTERED_ON_AFTER_SUBCULTURE = "box_entered_on_after_subculture"
ENTERED_ON_AFTER_HISTORICAL_MOVEMENT = "box_entered_on_after_historical_movement"
ENTERED_ON_SET_BY_TRANSPLANT = "box_entered_on_set_by_transplant"
DETAILS_CHANGED = "box_details_changed"
_ROLE_UNREAD = object()


def _volume_field(**kwargs):
    # The creation field (AutomaticBoxCreateSerializer.volume_liters): an empty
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
        # Same rule and code as box creation. An expected value is a stored
        # one and is never refused: existing rows are not rewritten.
        return validate_box_volume(_normalized_volume(value))

    def validate_entered_on(self, value):
        # Same bound and code as box creation and the measurement date rules:
        # the institution's working calendar (Organization.time_zone).
        if value > institution_today(self.context.get("organization")):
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


def can_edit_box_details(*, user, organization, role=_ROLE_UNREAD):
    """The one rule for the write and the ``can_edit_details`` capability.

    An active institution and either a superuser or an active Admin membership,
    as user_can_administer_organization. ``role`` is the user's active
    membership role in ``organization`` when the caller has already read it.
    """
    if not (user and user.is_authenticated and organization is not None):
        return False
    if not organization.is_active:
        return False
    if user.is_superuser:
        return True
    if role is _ROLE_UNREAD:
        role = get_active_measurement_role(user=user, organization=organization)
    return role == OrganizationMembership.Role.ADMIN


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
    # Every recorded biological measurement of this Box, duplicates included.
    return (
        BiologicalMeasurement.objects.filter(box_id=box.pk)
        .order_by("measured_on")
        .values_list("measured_on", flat=True)
        .first()
    )


def _first_movement_on(box):
    # Recorded movements of this Box, as their Europe/Paris day. A removed
    # movement no longer exists; the initial location period is not a
    # movement, and week-only historical reconstructions are not read here.
    moved_at = (
        BoxMovement.objects.filter(box_id=box.pk)
        .order_by("moved_at")
        .values_list("moved_at", flat=True)
        .first()
    )
    return None if moved_at is None else timezone.localdate(moved_at)


def _first_historical_movement_on(box):
    # A reviewed week-only reconstruction: the Box may have moved on any day
    # of that ISO week, so only an entry date after its Sunday contradicts it.
    week = (
        HistoricalBoxMovement.objects.filter(box_id=box.pk)
        .order_by("iso_year", "iso_week")
        .values_list("iso_year", "iso_week")
        .first()
    )
    return None if week is None else date.fromisocalendar(*week, 7)


def _first_subculture_on(box):
    # Subcultures made from this Box, not the one it may come from.
    return (
        SubcultureEvent.objects.filter(parent_box_id=box.pk)
        .order_by("event_date")
        .values_list("event_date", flat=True)
        .first()
    )


# Each recorded fact the entry date must not postdate, in reporting order.
_ENTERED_ON_BOUNDS = (
    (
        _first_measurement_on,
        ENTERED_ON_AFTER_FIRST_MEASUREMENT,
        "first_measurement_on",
        _("The entry date cannot be after the first record of the box."),
    ),
    (
        _first_movement_on,
        ENTERED_ON_AFTER_MOVEMENT,
        "first_movement_on",
        _("The entry date cannot be after a move of the box."),
    ),
    (
        _first_historical_movement_on,
        ENTERED_ON_AFTER_HISTORICAL_MOVEMENT,
        "first_historical_movement_week_end",
        _(
            "The entry date cannot be after the week of a reconstructed move of the box."
        ),
    ),
    (
        _first_subculture_on,
        ENTERED_ON_AFTER_SUBCULTURE,
        "first_subculture_on",
        _("The entry date cannot be after a transplant from the box."),
    ),
)


def is_created_by_transplant(box):
    """Whether this Box was created by a transplant, which set its entry date.

    The allocation is immutable and written with the child, unlike a lineage,
    which the Django admin can edit.
    """
    try:
        box.subculture_initialization
    except ObjectDoesNotExist:
        return False
    return True


def _transplant_on(box):
    return (
        SubcultureAllocation.objects.filter(child_box_id=box.pk)
        .values_list("event__event_date", flat=True)
        .first()
    )


def _check_entered_on_editable(box):
    """Refuse to edit the entry date of a Box created by a transplant."""
    transplant_on = _transplant_on(box)
    if transplant_on is not None:
        raise BoxDetailsInvalid(
            {
                "code": ENTERED_ON_SET_BY_TRANSPLANT,
                "entered_on": [
                    _(
                        "The entry date of a box created by a transplant is the transplant date."
                    )
                ],
                "transplant_on": transplant_on.isoformat(),
            }
        )


def _check_entered_on_bounds(box, entered_on):
    """Refuse an entry date after a recorded fact, with the blocking date."""
    for first_on, code, date_key, message in _ENTERED_ON_BOUNDS:
        blocking = first_on(box)
        if blocking is not None and entered_on > blocking:
            raise BoxDetailsInvalid(
                {
                    "code": code,
                    "entered_on": [message],
                    date_key: blocking.isoformat(),
                }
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
        # Read under the Box lock, which measurement, movement and subculture
        # writers also take, so a concurrent fact cannot slip past the check.
        _check_entered_on_editable(box)
        _check_entered_on_bounds(box, changed["entered_on"])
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
