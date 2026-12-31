from datetime import timedelta

from django.db import models, transaction
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.box_codes import lock_local_id_registry
from apps.cultures.inactive_status_receipts import reopened_measurement_days
from apps.cultures.models import Box
from apps.cultures.transferred_boxes import BOX_TRANSFERRED, refuse_transferred_box
from apps.organizations.calendar import institution_today

from .models import BiologicalMeasurement, HistoricalTemperatureReading
from .serializers import BiologicalMeasurementCreateSerializer

MEASUREMENT_EDIT_WINDOW = timedelta(hours=24)
_ROLE_UNSET = object()
_WRITE_ROLES = frozenset(
    {OrganizationMembership.Role.ADMIN, OrganizationMembership.Role.LAB_TECHNICIAN}
)


def get_active_measurement_role(*, user, organization):
    """Return the user's active product role for one organization."""
    if not user or not user.is_authenticated:
        return None
    return (
        OrganizationMembership.objects.filter(
            user=user,
            organization=organization,
            is_active=True,
        )
        .values_list("role", flat=True)
        .first()
    )


def get_measurement_editability(*, user, measurement, now=None, role=_ROLE_UNSET):
    """Return server-authoritative correction state for one measurement."""
    if role is _ROLE_UNSET:
        role = get_active_measurement_role(
            user=user,
            organization=measurement.box.organization,
        )

    if measurement.duplicate_of_id is not None:
        return {
            "can_edit": False,
            "edit_deadline": None,
            "edit_restriction": "measurement_duplicate_read_only",
        }

    if role in _WRITE_ROLES and measurement.box.status == Box.Status.TRANSFERRED:
        return {
            "can_edit": False,
            "edit_deadline": None,
            "edit_restriction": BOX_TRANSFERRED,
        }

    if role == OrganizationMembership.Role.ADMIN:
        return {
            "can_edit": True,
            "edit_deadline": None,
            "edit_restriction": None,
        }

    if role == OrganizationMembership.Role.LAB_TECHNICIAN:
        deadline = measurement.created_at + MEASUREMENT_EDIT_WINDOW
        can_edit = (now or timezone.now()) < deadline
        return {
            "can_edit": can_edit,
            "edit_deadline": deadline,
            "edit_restriction": None if can_edit else "edit_window_expired",
        }

    return {
        "can_edit": False,
        "edit_deadline": None,
        "edit_restriction": "role_read_only",
    }


class MeasurementWriteError(Exception):
    """A rejected measurement write, independent of its HTTP representation."""


class MeasurementNotFound(MeasurementWriteError):
    def __init__(self, object_name):
        self.detail = f"No {object_name} matches the given query."
        super().__init__(self.detail)


class MeasurementWriteForbidden(MeasurementWriteError):
    def __init__(self, detail, *, error_code):
        self.detail = detail
        self.error_code = error_code
        super().__init__(detail)


class MeasurementWriteInvalid(MeasurementWriteError):
    def __init__(self, detail, *, error_code=None):
        self.detail = detail
        self.error_code = error_code
        super().__init__(detail)


class MeasurementWeekConflict(MeasurementWriteError):
    def __init__(self, *, measurement_id, week_start):
        self.measurement_id = measurement_id
        self.week_start = week_start
        super().__init__(
            "A biological measurement already exists for this box and ISO week."
        )


def _json_value(value):
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    return str(value)


def _measurement_audit_values(measurement):
    return {
        "date": _json_value(measurement.measured_on),
        "polypes": measurement.polyp_count,
        "polypes_estime": measurement.polyp_count_estimated,
        "ephyrules": measurement.ephyrae_count,
        "ephyrules_estime": measurement.ephyrae_count_estimated,
        "strobiles": measurement.strobila_count,
        "salinite_psu": _json_value(measurement.salinity_psu),
        "statut_culture": measurement.culture_status,
        "a_verifier": measurement.needs_attention,
        "note": measurement.notes,
    }


def _changed_values(before, after):
    return {
        key: {"avant": before.get(key), "apres": after.get(key)}
        for key in after
        if before.get(key) != after.get(key)
    }


def _record_measurement_audit(*, box, measurement, user, action, metadata):
    """Record one immutable business event for a measurement write."""
    return AuditLog.objects.create(
        organization=box.organization,
        user=user,
        action=action,
        object_type="box",
        object_id=box.global_code,
        description=f"Biological measurement for {measurement.measured_on}",
        metadata=metadata,
    )


def _get_measurement_box(*, box_id, organization_ids, for_update=False):
    queryset = Box.objects.select_related("organization").filter(
        organization_id__in=organization_ids,
        merged_into__isnull=True,
    )
    if for_update:
        lock_local_id_registry()
        queryset = queryset.select_for_update(of=("self",))
    try:
        return queryset.get(pk=box_id)
    except Box.DoesNotExist as exc:
        raise MeasurementNotFound("Box") from exc


def _validate_measurement_create_permission(*, user, box):
    role = get_active_measurement_role(user=user, organization=box.organization)
    if role not in {
        OrganizationMembership.Role.ADMIN,
        OrganizationMembership.Role.LAB_TECHNICIAN,
    }:
        raise MeasurementWriteForbidden(
            "This account cannot create biological measurements.",
            error_code="measurement_write_forbidden",
        )
    return role


def _box_creation_date(box):
    """Return the box's recorded entry date; None means no lower date bound."""
    return box.entered_on


def _validate_measurement_date_bounds(*, box, measured_on, today=None):
    """Enforce universal date bounds (not future, not before box creation)."""
    today = today or institution_today(box.organization)
    if measured_on > today:
        raise MeasurementWriteInvalid(
            "A biological measurement cannot be dated in the future.",
            error_code="measurement_date_in_future",
        )
    creation_date = _box_creation_date(box)
    if creation_date is not None and measured_on < creation_date:
        raise MeasurementWriteInvalid(
            "A biological measurement cannot precede the box creation date.",
            error_code="measurement_date_before_box_creation",
        )


def _validate_measurement_create_date(*, box, measured_on, role, today=None):
    """Enforce creation date bounds and the technician catch-up window."""
    today = today or institution_today(box.organization)
    _validate_measurement_date_bounds(box=box, measured_on=measured_on, today=today)
    if role == OrganizationMembership.Role.LAB_TECHNICIAN:
        min_allowed_week = BiologicalMeasurement.week_start_for(today) - timedelta(
            weeks=1
        )
        if BiologicalMeasurement.week_start_for(measured_on) < min_allowed_week:
            raise MeasurementWriteForbidden(
                "Lab technicians can only create biological measurements for the current or previous ISO week.",
                error_code="measurement_week_too_old",
            )


def _validated_measurement_data(*, data, measurement=None):
    # HTTP callers defer body parsing until scope and permission checks pass.
    if callable(data):
        data = data()
    serializer = BiologicalMeasurementCreateSerializer(
        measurement,
        data=data,
        partial=measurement is not None,
    )
    if not serializer.is_valid():
        raise MeasurementWriteInvalid(serializer.errors)
    return serializer.validated_data


def _check_measurement_week(*, box, measured_on, measurement=None):
    """Reject a second regular record in the box's ISO week.

    A bonus record (the Box-creation initial count) never occupies the weekly
    slot, so a regular record is allowed in a week that only has a bonus one.
    """

    week_start = BiologicalMeasurement.week_start_for(measured_on)
    queryset = (
        BiologicalMeasurement.objects.weekly_slot()
        .select_for_update()
        .filter(
            box=box,
            week_start=week_start,
        )
    )
    if measurement is not None:
        queryset = queryset.exclude(pk=measurement.pk)
    conflict = queryset.first()
    if conflict is not None:
        raise MeasurementWeekConflict(measurement_id=conflict.pk, week_start=week_start)


def create_biological_measurement(*, box_id, organization_ids, user, data):
    """Create one ordinary measurement with the existing entry rules.

    The caller supplies its server-resolved institution scope, not client IDs.
    Active membership is checked independently, then rechecked under the Box
    lock. Values use the live-entry validation contract, not historical import
    defaults. Data is a field mapping, or a callable returning that mapping
    after authorization. No HTTP request or response is needed.
    """
    organization_ids = tuple(organization_ids)
    box = _get_measurement_box(box_id=box_id, organization_ids=organization_ids)
    _validate_measurement_create_permission(user=user, box=box)
    values = _validated_measurement_data(data=data)

    with transaction.atomic():
        box = _get_measurement_box(
            box_id=box_id,
            organization_ids=organization_ids,
            for_update=True,
        )
        role = _validate_measurement_create_permission(user=user, box=box)
        refuse_transferred_box(box)
        if box.status == Box.Status.INACTIVE:
            interval = reopened_measurement_days(box)
            if (
                interval is None
                or not interval[0] <= values["measured_on"] < interval[1]
            ):
                raise MeasurementWriteInvalid(
                    "An inactive box cannot receive a new measurement.",
                    error_code="measurement_box_inactive",
                )
        _validate_measurement_create_date(
            box=box,
            measured_on=values["measured_on"],
            role=role,
        )
        _check_measurement_week(box=box, measured_on=values["measured_on"])
        measurement = BiologicalMeasurement.objects.create(
            box=box,
            user=user,
            original_observer=user,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            origin=BiologicalMeasurement.Origin.DIRECT_ENTRY,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
            **values,
        )
        _record_measurement_audit(
            box=box,
            measurement=measurement,
            user=user,
            action=AuditLog.Action.ENTRY,
            metadata={
                "measurement_id": measurement.id,
                "valeurs": _measurement_audit_values(measurement),
            },
        )
    return measurement


def create_box_creation_measurement(
    *,
    box,
    user,
    measured_on,
    polyp_count,
    polyp_count_estimated=False,
    ephyrae_count_estimated=False,
    permission_validated=False,
):
    """Record the initial polyp count entered with an ordinary Box creation.

    ``ephyrae_count_estimated`` records whether the explicit ephyrae count of
    zero is an estimate. The subculture path does not ask whether either count
    is estimated and stores ``None`` for both estimate flags.

    Internal step of the Box creation transaction: the caller holds the Local ID
    registry and has just created the active Box. Ephyrae are an explicit,
    product-approved 0 (a real count). Strobilae and salinity were not observed
    and stay NULL; no other observation is invented. The authenticated actor is
    the known observer and audit actor, as for ordinary entry.

    ``permission_validated`` is for internal callers that already applied their
    own write permission on the same institution (a transplant checks
    ``user_can_write_lab_data``, which admits superusers); the measurement role
    check is then skipped. Institution scoping, the box lock, and the audit
    always apply, and an actor without membership in the Box's institution is
    recorded as ``user``/audit actor without an ``original_observer``
    attribution. Ordinary record entry never sets it.
    """
    if type(polyp_count) is not int or polyp_count < 0:
        raise MeasurementWriteInvalid(
            {"initial_polyp_count": ["A known initial polyp count is required."]}
        )
    with transaction.atomic():
        box = _get_measurement_box(
            box_id=box.pk, organization_ids=(box.organization_id,), for_update=True
        )
        if not permission_validated:
            _validate_measurement_create_permission(user=user, box=box)
        # Institution scoping also covers attribution: never point
        # original_observer at an account outside the Box's institution. A
        # pre-validated transplant actor may be a superuser without membership;
        # the audit and the user field still record the actor.
        original_observer = (
            user
            if OrganizationMembership.objects.filter(
                user_id=user.pk, organization_id=box.organization_id
            ).exists()
            else None
        )
        # The Box was just created active in this transaction, so it has no
        # ownership episode to close; the status check below refuses any other.
        if box.status != Box.Status.ACTIVE:
            raise MeasurementWriteInvalid(
                "An inactive box cannot receive a new measurement."
            )
        if measured_on > institution_today(box.organization):
            raise MeasurementWriteInvalid(
                "A biological measurement cannot be dated in the future.",
                error_code="measurement_date_in_future",
            )
        if BiologicalMeasurement.objects.filter(box=box).exists():
            # Never relabel or add to an existing history: the initial count
            # belongs to a newly created Box only.
            raise MeasurementWriteInvalid(
                "The initial measurement requires a Box without measurements."
            )
        _check_measurement_week(box=box, measured_on=measured_on)
        measurement = BiologicalMeasurement.objects.create(
            box=box,
            user=user,
            original_observer=original_observer,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
            measured_on=measured_on,
            polyp_count=polyp_count,
            polyp_count_estimated=polyp_count_estimated,
            ephyrae_count=0,
            ephyrae_count_estimated=ephyrae_count_estimated,
            strobila_count=None,
        )
        _record_measurement_audit(
            box=box,
            measurement=measurement,
            user=user,
            action=AuditLog.Action.ENTRY,
            metadata={
                "measurement_id": measurement.id,
                "origin": BiologicalMeasurement.Origin.BOX_CREATION.value,
                "valeurs": _measurement_audit_values(measurement),
            },
        )
    return measurement


@transaction.atomic
def correct_biological_measurement(
    *, box_id, measurement_id, organization_ids, user, data
):
    """Correct one locked row without changing its identity or source sequence.

    Historical rows on inactive boxes remain correctable under the existing
    role/window rules. As in interactive PATCH, the correcting actor becomes
    measurement.user; created_at and the original source order are retained.
    """
    box = _get_measurement_box(
        box_id=box_id,
        organization_ids=organization_ids,
        for_update=True,
    )
    role = get_active_measurement_role(user=user, organization=box.organization)
    if role in _WRITE_ROLES:
        # Historical corrections included; read-only roles keep their 403.
        refuse_transferred_box(box)
    try:
        measurement = BiologicalMeasurement.objects.select_for_update().get(
            box=box,
            pk=measurement_id,
        )
    except BiologicalMeasurement.DoesNotExist as exc:
        raise MeasurementNotFound("BiologicalMeasurement") from exc
    editability = get_measurement_editability(
        user=user, measurement=measurement, role=role
    )
    if not editability["can_edit"]:
        raise MeasurementWriteForbidden(
            "This biological measurement can no longer be corrected by this account.",
            error_code=editability["edit_restriction"],
        )

    values = _validated_measurement_data(data=data, measurement=measurement)
    new_measured_on = values.get("measured_on", measurement.measured_on)
    corrected_week = BiologicalMeasurement.week_start_for(new_measured_on)
    if new_measured_on != measurement.measured_on:
        if (
            corrected_week != measurement.week_start
            and role != OrganizationMembership.Role.ADMIN
        ):
            raise MeasurementWriteForbidden(
                "Only an administrator can move a biological measurement to another ISO week.",
                error_code="measurement_week_change_forbidden",
            )
        _validate_measurement_date_bounds(box=box, measured_on=new_measured_on)
    if (
        corrected_week != measurement.week_start
        and measurement.duplicate_measurements.exists()
    ):
        raise MeasurementWriteInvalid(
            "The correction would invalidate retained duplicate evidence."
        )
    _check_measurement_week(
        box=box,
        measured_on=new_measured_on,
        measurement=measurement,
    )
    historical = (
        HistoricalTemperatureReading.objects.select_for_update()
        .filter(
            biological_measurement=measurement,
        )
        .first()
    )
    historical_audit = None
    if historical is not None:
        previous_status = historical.association_status
        uncertain = (
            values.get("polyp_count", measurement.polyp_count)
            != measurement.polyp_count
            or values.get("ephyrae_count", measurement.ephyrae_count)
            != measurement.ephyrae_count
            or BiologicalMeasurement.week_start_for(
                values.get("measured_on", measurement.measured_on)
            )
            != measurement.week_start
        )
        if (
            uncertain
            and previous_status
            == HistoricalTemperatureReading.AssociationStatus.CONFIRMED
        ):
            # Only this monotone status transition bypasses the append-only ORM
            # manager. SQL guards independently enforce it for all other writers.
            models.QuerySet(
                model=HistoricalTemperatureReading, using=measurement._state.db
            ).filter(
                pk=historical.pk,
                association_status=previous_status,
            ).update(
                association_status=HistoricalTemperatureReading.AssociationStatus.PENDING_REVIEW
            )
            historical.association_status = (
                HistoricalTemperatureReading.AssociationStatus.PENDING_REVIEW
            )
        historical_audit = {
            "reading_id": historical.pk,
            "before": previous_status,
            "after": historical.association_status,
        }
    before_values = _measurement_audit_values(measurement)
    for field, value in values.items():
        setattr(measurement, field, value)
    measurement.user = user
    measurement.save()
    after_values = _measurement_audit_values(measurement)
    _record_measurement_audit(
        box=box,
        measurement=measurement,
        user=user,
        action=AuditLog.Action.UPDATE,
        metadata={
            "measurement_id": measurement.id,
            "before": before_values,
            "after": after_values,
            "valeurs": after_values,
            "modifications": _changed_values(before_values, after_values),
            **(
                {"historical_temperature": historical_audit}
                if historical_audit is not None
                else {}
            ),
        },
    )
    return measurement
