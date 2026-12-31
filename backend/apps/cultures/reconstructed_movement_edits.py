"""Admin preview, apply, and undo for stored reconstructed box movements.

Every edit operates on ``ReconstructedBoxMovement`` rows in an institution that
already holds a ``ReconstructedMovementImport`` receipt. Stored rows are never
deleted: removals mark them, corrections update the ISO-week interval within
the two surrounding readings, and every apply writes one complete catalogued
receipt that undo can replay while nothing depending on it has changed.

Lock order matches every other movement writer:
Local ID registry -> Box -> BoxMovement -> BoxLocation -> ReconstructedBoxMovement.
"""

from datetime import date, timedelta

from django.db import transaction
from django.db.models import F, Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from apps.accounts.permissions import user_can_administer_organization
from apps.audit.box_lookup import box_audits
from apps.audit.models import AuditLog
from apps.audit.writer import write_reconstructed_movement_edit
from apps.measurements.temperature_series import temperature_decimal

from .admin_movement_removals import (
    _historical_fact,
    _kept_references,
    _lifecycle_barrier,
    _lifecycle_barrier_movement,
    _location,
    clean_reason as _clean_removal_reason,
)
from .box_codes import lock_local_id_registry
from .historical_location_transitions import _monday_instant
from .inactive_status_evidence import movement_fact
from .inactive_status_receipts import effective_status_audits
from .inactive_status_repairs import _event_fact
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
    ThermalZone,
)
from .movement_corrections import (
    BoxMovementConflict,
    BoxMovementForbidden,
    BoxMovementInvalid,
    BoxMovementNotFound,
    _scoped_box,
    _zone_ref,
)
from .movement_history_locks import lock_movement_history
from .movement_insertions import _deactivation_proof, _departure, lifecycle_audits
from .movement_period_proof import prove_movement_period_links
from .movement_removal_history import (
    RECONSTRUCTED_CORRECTION_EVENT,
    RECONSTRUCTED_REMOVAL_EVENT,
    RECONSTRUCTED_UNDO_EVENT,
    without_intentionally_removed_references,
)
from .movement_removals import _fingerprint, _period_snapshot
from .transferred_boxes import refuse_transferred_box

REMOVAL_EVENT = RECONSTRUCTED_REMOVAL_EVENT
CORRECTION_EVENT = RECONSTRUCTED_CORRECTION_EVENT
UNDO_EVENT = RECONSTRUCTED_UNDO_EVENT
PLAN_VERSION = 1

EDITABLE_STATUSES = (
    ReconstructedBoxMovement.Status.ESTABLISHED,
    ReconstructedBoxMovement.Status.ENVIRONMENT_ONLY,
)


class ReconstructedMovementEditForbidden(BoxMovementForbidden):
    error_code = "reconstructed_movement_edit_forbidden"


class ReconstructedMovementInvalid(BoxMovementInvalid):
    def __init__(
        self, detail, *, error_code="reconstructed_movement_edit_invalid", **extra
    ):
        super().__init__(detail, error_code=error_code)
        self.extra = extra


def _conflict(code, detail, **facts):
    return BoxMovementConflict(detail, error_code=code, **facts)


def clean_reason(reason):
    try:
        return _clean_removal_reason(reason)
    except BoxMovementInvalid as exc:
        raise ReconstructedMovementInvalid(
            exc.detail, error_code="reconstructed_movement_edit_invalid"
        ) from exc


def parse_iso_monday(raw, *, field):
    if not isinstance(raw, str):
        raise ReconstructedMovementInvalid(
            {field: ["Use an ISO date (YYYY-MM-DD) falling on a Monday."]}
        )
    try:
        parsed = date.fromisoformat(raw)
    except ValueError as exc:
        raise ReconstructedMovementInvalid(
            {field: ["Use an ISO date (YYYY-MM-DD) falling on a Monday."]}
        ) from exc
    if parsed.isoformat() != raw or parsed.weekday() != 0:
        raise ReconstructedMovementInvalid(
            {field: ["Interval bounds must be ISO week Mondays (YYYY-MM-DD)."]}
        )
    return parsed


def _authorize(actor, box):
    if not (
        actor
        and actor.is_authenticated
        and actor.is_active
        and user_can_administer_organization(actor, box.organization)
    ):
        raise ReconstructedMovementEditForbidden(
            "Only an institution admin can edit reconstructed movements."
        )


def _require_import_receipt(organization_id):
    if not ReconstructedMovementImport.objects.filter(
        organization_id=organization_id
    ).exists():
        raise _conflict(
            "reconstructed_movement_import_required",
            "This institution has not imported reconstructed movements yet.",
        )


def _load(*, organization_id, box_id, actor, for_update):
    box = _scoped_box(
        box_id=box_id, organization_ids=(organization_id,), for_update=for_update
    )
    _authorize(actor, box)
    refuse_transferred_box(box)
    _require_import_receipt(box.organization_id)
    return box


def _stored_order_key(row):
    return (
        row.starts_on,
        row.origin_reading_id,
        row.ends_before,
        row.destination_reading_id,
        row.pk,
    )


def _load_stored_rows(box, *, for_update=False):
    queryset = (
        ReconstructedBoxMovement.objects.filter(
            organization_id=box.organization_id,
            box=box,
        )
        .select_related(
            "from_thermal_zone",
            "to_thermal_zone",
            "origin_reading",
            "destination_reading",
        )
        .order_by("pk")
    )
    if for_update:
        queryset = queryset.select_for_update(of=("self",))
    rows = list(queryset)
    rows.sort(key=_stored_order_key)
    return rows


def _load_read_only_history(box):
    movements = list(
        BoxMovement.objects.filter(box=box)
        .select_related("from_thermal_zone", "to_thermal_zone")
        .order_by("moved_at", "pk")
    )
    periods = list(
        BoxLocation.objects.filter(box=box)
        .select_related("thermal_zone")
        .order_by("pk")
    )
    stored = _load_stored_rows(box, for_update=False)
    return movements, periods, stored


def _lock_all_history(box):
    movements, periods = lock_movement_history(box)
    stored = _load_stored_rows(box, for_update=True)
    return movements, periods, stored


def _interval_label(starts_on, ends_before):
    last_week = ends_before - timedelta(days=7)
    first_iso = starts_on.isocalendar()
    last_iso = last_week.isocalendar()
    if starts_on == last_week:
        return f"{first_iso.year}-W{first_iso.week:02d}"
    return (
        f"{first_iso.year}-W{first_iso.week:02d} → {last_iso.year}-W{last_iso.week:02d}"
    )


def _row_state(row):
    return {
        "is_removed": row.is_removed,
        "removed_at": row.removed_at.isoformat() if row.removed_at else None,
        "removed_by_id": row.removed_by_id,
        "removal_reason": row.removal_reason,
        "starts_on": row.starts_on.isoformat(),
        "ends_before": row.ends_before.isoformat(),
        "from_thermal_zone_id": row.from_thermal_zone_id,
        "imported_from_thermal_zone_id": row.imported_from_thermal_zone_id,
        "origin_location_id": row.origin_location_id,
        "destination_location_id": row.destination_location_id,
        "revision": row.revision,
    }


def _row_change(row, *, role, after):
    return {
        "id": row.pk,
        "source_key": row.source_key,
        "role": role,
        "before": _row_state(row),
        "after": after,
    }


def _period_unproven(*, movement=None, transition=None):
    facts = {}
    if movement is not None:
        facts["blocking_movement"] = movement_fact(movement)
    if transition is not None:
        facts["blocking_transition_id"] = transition.source_key
    return _conflict(
        "reconstructed_movement_period_unproven",
        "The location period or its boundary cannot be established.",
        **facts,
    )


def _stale():
    return _conflict(
        "reconstructed_movement_edit_stale",
        "The movement history changed since the preview. Preview it again.",
    )


def _prove_stored_periods(row, by_period, movements):
    origin = by_period.get(row.origin_location_id)
    destination = by_period.get(row.destination_location_id)
    if (
        origin is None
        or destination is None
        or origin.box_id != row.box_id
        or destination.box_id != row.box_id
        or origin.thermal_zone_id != row.from_thermal_zone_id
        or destination.thermal_zone_id != row.to_thermal_zone_id
        or origin.end_date_unknown
        or origin.ends_at is None
        or origin.ends_at != destination.starts_at
        or origin.starts_at >= origin.ends_at
        or (
            destination.ends_at is not None
            and destination.starts_at >= destination.ends_at
        )
    ):
        raise _period_unproven(transition=row)
    boundary = origin.ends_at
    for movement in movements:
        if (
            movement.moved_at == boundary
            or movement.origin_location_id == origin.pk
            or movement.destination_location_id == destination.pk
        ):
            raise _period_unproven(movement=movement, transition=row)
    return origin, destination


def _prove_recorded_closer(movement, by_period, movements, expected_origin):
    if sum(1 for row in movements if row.moved_at == movement.moved_at) != 1:
        raise _period_unproven(movement=movement)
    proof = prove_movement_period_links(movement, by_period)
    if proof is None or proof[0].pk != expected_origin.pk:
        raise _period_unproven(movement=movement)
    return proof[1]


def _check_zone_ownership(box, zones):
    if any(
        zone is not None and zone.organization_id != box.organization_id
        for zone in zones
    ):
        raise _conflict(
            "movement_removal_location_hidden",
            "A location of this history belongs to another institution.",
        )


def _check_historical_evidence(period_ids):
    historical = (
        HistoricalBoxMovement.objects.filter(
            Q(origin_location_id__in=period_ids)
            | Q(destination_location_id__in=period_ids)
        )
        .order_by("pk")
        .first()
    )
    if historical is not None:
        raise _conflict(
            "movement_historical_evidence",
            "This change would alter reconstructed movement evidence.",
            blocking_historical_movement=_historical_fact(historical),
        )


def _period_preview(snapshot, zones, organization_id):
    if snapshot is None:
        return None
    return {
        "id": snapshot["id"],
        "location": _location(snapshot["thermal_zone"]["id"], zones, organization_id),
        "starts_at": snapshot["starts_at"],
        "ends_at": snapshot["ends_at"],
        "end_date_unknown": snapshot["end_date_unknown"],
    }


def _transition_preview(row, *, role, zones, organization_id):
    return {
        "id": row.source_key,
        "role": role,
        "status": row.status,
        "starts_on": row.starts_on.isoformat(),
        "ends_before": row.ends_before.isoformat(),
        "from_environment_c": row.from_environment_c,
        "to_environment_c": row.to_environment_c,
        "from_location": _location(row.from_thermal_zone_id, zones, organization_id),
        "to_location": _location(row.to_thermal_zone_id, zones, organization_id),
        "revision": row.revision,
    }


def _recorded_movement_preview(movement, *, new_origin_zone_id, zones, organization_id):
    return {
        "id": movement.pk,
        "source": "recorded",
        "kind": movement.kind,
        "moved_at": movement.moved_at.isoformat(),
        "date": movement.moved_at.astimezone(PARIS).date().isoformat(),
        "effect": (
            "origin_changed"
            if movement.from_thermal_zone_id != new_origin_zone_id
            else "relinked"
        ),
        "from_location": {
            "before": _location(movement.from_thermal_zone_id, zones, organization_id),
            "after": _location(new_origin_zone_id, zones, organization_id),
        },
        "to_location": _location(movement.to_thermal_zone_id, zones, organization_id),
        "note": movement.notes,
    }


def _stored_closer_preview(row, *, new_origin_zone_id, zones, organization_id):
    return {
        "id": row.source_key,
        "source": "reconstructed",
        "status": row.status,
        "starts_on": row.starts_on.isoformat(),
        "ends_before": row.ends_before.isoformat(),
        "effect": (
            "origin_changed"
            if row.from_thermal_zone_id != new_origin_zone_id
            else "relinked"
        ),
        "from_location": {
            "before": _location(row.from_thermal_zone_id, zones, organization_id),
            "after": _location(new_origin_zone_id, zones, organization_id),
        },
        "to_location": _location(row.to_thermal_zone_id, zones, organization_id),
    }


def _adjacent_row_snapshot(row):
    if row is None:
        return None
    return {
        "id": row.pk,
        "source_key": row.source_key,
        "revision": row.revision,
        "is_removed": row.is_removed,
    }


def _advance_box_revision(box, *, had_location_or_movement_write):
    # Migration 0035 triggers already bump movement_history_revision on any
    # BoxLocation or BoxMovement write. Bump explicitly when only stored rows
    # changed so pending previews and donations still see the change.
    if not had_location_or_movement_write:
        Box.objects.filter(pk=box.pk).update(
            movement_history_revision=F("movement_history_revision") + 1
        )
    box.refresh_from_db(
        fields=["movement_history_revision", "thermal_zone_id", "status"]
    )
    return box.movement_history_revision


def _same_environment(left, right):
    left_value = temperature_decimal(left)
    right_value = temperature_decimal(right)
    return left_value is not None and left_value == right_value


# Removal ----------------------------------------------------------------------


def _check_removal_period_span(
    box,
    movements,
    periods,
    stored_rows,
    retained,
    removed_rows,
    absorbed,
    recorded_closer,
    stored_closer,
):
    end_period = absorbed[-1]
    end = end_period.ends_at
    kept_ids = {retained.pk, *(p.pk for p in absorbed)}
    absorbed_ids = {p.pk for p in absorbed}
    if any(
        period.pk not in kept_ids
        and (end is None or period.starts_at < end)
        and (period.ends_at is None or period.ends_at > retained.starts_at)
        for period in periods
    ):
        raise _period_unproven(transition=removed_rows[0])
    for movement in movements:
        if movement == recorded_closer:
            continue
        inside = movement.moved_at > retained.starts_at and (
            end is None or movement.moved_at < end
        )
        linked = (
            movement.origin_location_id in kept_ids
            or movement.destination_location_id in absorbed_ids
            or (
                movement.destination_location_id == retained.pk
                and (
                    movement.moved_at != retained.starts_at
                    or movement.to_thermal_zone_id != retained.thermal_zone_id
                )
            )
        )
        if inside or linked:
            raise _period_unproven(movement=movement)
    removed_ids = {row.pk for row in removed_rows}
    for row in stored_rows:
        if row.is_removed or row.pk in removed_ids or row == stored_closer:
            continue
        if (
            row.origin_location_id in kept_ids
            or row.destination_location_id in absorbed_ids
        ):
            raise _period_unproven(transition=row)
    if end is None:
        later = [m for m in movements if m.moved_at > retained.ends_at]
        if (
            later
            or end_period.end_date_unknown
            or box.status != Box.Status.ACTIVE
            or box.thermal_zone_id != end_period.thermal_zone_id
        ):
            raise _period_unproven(transition=removed_rows[-1])


def _removal_lifecycle_end(box, movements, retained, end_period, has_closer):
    audits, transitions = lifecycle_audits(box)
    end = end_period.ends_at
    start = retained.ends_at
    barriers = [
        event
        for event in transitions
        if event[0] >= start and (end is None or event[0] <= end)
    ]
    if end is None or has_closer:
        if barriers:
            raise _lifecycle_barrier(barriers[0][1])
        return None
    later = [m for m in movements if m.moved_at > end]
    deactivation_id = None
    if not later:
        deactivation_id = _deactivation_proof(box, end_period, barriers, audits)
    if deactivation_id is None:
        if barriers:
            raise _lifecycle_barrier(barriers[0][1])
        if later:
            raise _lifecycle_barrier_movement(later[0])
        raise _period_unproven()
    return deactivation_id


def _check_unpaired_recorded_departure(box, selected, following, movements):
    """Refuse a recorded successor from B when no period can prove a relink."""
    lower = _monday_instant(selected.imported_bounds()[0])
    upper = _monday_instant(following.ends_before) if following else None
    candidates = [
        (movement.moved_at, movement.moved_at, movement)
        for movement in movements
        if lower <= movement.moved_at and (upper is None or movement.moved_at < upper)
    ]
    for historical in HistoricalBoxMovement.objects.filter(box=box):
        fact = _historical_fact(historical)
        if fact["week_start"] is None:
            if historical.from_thermal_zone_id == selected.to_thermal_zone_id:
                raise _period_unproven(transition=selected)
            continue
        week = date.fromisoformat(fact["week_start"])
        start = _monday_instant(week)
        if lower <= start and (upper is None or start < upper):
            candidates.append(
                (start, _monday_instant(week + timedelta(days=7)), historical)
            )
    if candidates:
        first_end = min(end for _, end, _ in candidates)
        for start, _, movement in candidates:
            if (
                start <= first_end
                and movement.from_thermal_zone_id == selected.to_thermal_zone_id
            ):
                if isinstance(movement, BoxMovement):
                    raise _period_unproven(movement=movement, transition=selected)
                raise _period_unproven(transition=selected)
        if following and first_end < _monday_instant(following.starts_on):
            return (
                None  # The recorded departure is definitely first, and is not from B.
            )
    return following


def _plan_removal(*, box, actor, movements, periods, stored_rows, transition_id):
    selected = next(
        (row for row in stored_rows if row.source_key == transition_id), None
    )
    if selected is None:
        raise BoxMovementNotFound("ReconstructedBoxMovement")
    if selected.is_removed:
        raise _conflict(
            "reconstructed_movement_already_removed",
            "This reconstructed movement has already been removed.",
            transition_id=selected.source_key,
        )
    if selected.status not in EDITABLE_STATUSES:
        raise _conflict(
            "reconstructed_movement_status_not_editable",
            "Only established or environment-only reconstructed movements can be edited.",
            status=selected.status,
            transition_id=selected.source_key,
        )

    active_rows = [row for row in stored_rows if not row.is_removed]
    index = active_rows.index(selected)
    prev_active = active_rows[index - 1] if index > 0 else None
    next_active = active_rows[index + 1] if index + 1 < len(active_rows) else None

    by_period = {period.pk: period for period in periods}
    retained = None
    absorbed = []
    removed_rows = [selected]
    recorded_closer = recorded_closer_dest = None
    stored_closer = None
    deactivation_id = None
    kept_ids = []

    if selected.origin_location_id is not None:
        retained, dest = _prove_stored_periods(selected, by_period, movements)
        absorbed = [dest]
        recorded_at_end = (
            [m for m in movements if m.moved_at == dest.ends_at]
            if dest.ends_at is not None
            else []
        )
        stored_at_end = [
            row
            for row in active_rows
            if row.pk != selected.pk and row.origin_location_id == dest.pk
        ]
        if (
            len(recorded_at_end) > 1
            or len(stored_at_end) > 1
            or (recorded_at_end and stored_at_end)
        ):
            raise _period_unproven(transition=selected)

        if stored_at_end:
            nxt = stored_at_end[0]
            returning = nxt.to_thermal_zone_id == retained.thermal_zone_id
            if nxt.status not in EDITABLE_STATUSES:
                if returning:
                    raise _conflict(
                        "reconstructed_movement_pair_not_editable",
                        "The next reconstructed movement would return to the same location but cannot be removed.",
                        blocking_transition_id=nxt.source_key,
                    )
                raise _period_unproven(transition=nxt)
            _, third = _prove_stored_periods(nxt, by_period, movements)
            if returning:
                removed_rows.append(nxt)
                absorbed.append(third)
                recorded_at_third = (
                    [m for m in movements if m.moved_at == third.ends_at]
                    if third.ends_at is not None
                    else []
                )
                stored_at_third = [
                    row
                    for row in active_rows
                    if row.pk not in {selected.pk, nxt.pk}
                    and row.origin_location_id == third.pk
                ]
                if (
                    len(recorded_at_third) > 1
                    or len(stored_at_third) > 1
                    or (recorded_at_third and stored_at_third)
                ):
                    raise _period_unproven(transition=nxt)
                if recorded_at_third:
                    m_after = recorded_at_third[0]
                    if m_after.to_thermal_zone_id == retained.thermal_zone_id:
                        raise _conflict(
                            "reconstructed_movement_pair_not_editable",
                            "The next recorded movement would return to the same location.",
                            blocking_movement=movement_fact(m_after),
                        )
                    recorded_closer = m_after
                    recorded_closer_dest = _prove_recorded_closer(
                        m_after, by_period, movements, third
                    )
                elif stored_at_third:
                    r_after = stored_at_third[0]
                    if r_after.status not in EDITABLE_STATUSES:
                        raise _period_unproven(transition=r_after)
                    _prove_stored_periods(r_after, by_period, movements)
                    stored_closer = r_after
            else:
                stored_closer = nxt
        elif recorded_at_end:
            m_next = recorded_at_end[0]
            if m_next.to_thermal_zone_id == retained.thermal_zone_id:
                raise _conflict(
                    "reconstructed_movement_pair_not_editable",
                    "The next recorded movement would return to the same location.",
                    blocking_movement=movement_fact(m_next),
                )
            recorded_closer = m_next
            recorded_closer_dest = _prove_recorded_closer(
                m_next, by_period, movements, dest
            )
        elif (
            next_active is not None
            and next_active.origin_location_id is None
            and next_active.from_thermal_zone_id == dest.thermal_zone_id
        ):
            raise _period_unproven(transition=next_active)

        _check_removal_period_span(
            box,
            movements,
            periods,
            stored_rows,
            retained,
            removed_rows,
            absorbed,
            recorded_closer,
            stored_closer,
        )
        end_period = absorbed[-1]
        deactivation_id = _removal_lifecycle_end(
            box,
            movements,
            retained,
            end_period,
            has_closer=(recorded_closer is not None or stored_closer is not None),
        )
        touched = [retained, *absorbed]
        _check_historical_evidence([period.pk for period in touched])
        zones = [period.thermal_zone for period in touched]
        if recorded_closer is not None:
            zones.append(recorded_closer.to_thermal_zone)
        if stored_closer is not None:
            zones.extend(
                [stored_closer.from_thermal_zone, stored_closer.to_thermal_zone]
            )
        _check_zone_ownership(box, zones)
        location_changes = end_period.ends_at is None and (
            box.thermal_zone_id != retained.thermal_zone_id
        )
        if location_changes and not retained.thermal_zone.is_active:
            raise _conflict(
                "movement_destination_inactive",
                "The current destination must be active.",
                location=_zone_ref(retained.thermal_zone, box.organization_id),
            )
        kept_ids = _kept_references(box, [], absorbed, recorded_closer, deactivation_id)
    else:
        zones = [selected.from_thermal_zone, selected.to_thermal_zone]
        _check_zone_ownership(box, zones)
        location_changes = False
        if selected.status == ReconstructedBoxMovement.Status.ESTABLISHED:
            next_active = _check_unpaired_recorded_departure(
                box, selected, next_active, movements
            )
        if next_active is not None:
            if (
                selected.status == ReconstructedBoxMovement.Status.ESTABLISHED
                and next_active.from_thermal_zone_id == selected.to_thermal_zone_id
            ):
                returning = (
                    next_active.to_thermal_zone_id == selected.from_thermal_zone_id
                )
                if returning:
                    if next_active.status not in EDITABLE_STATUSES:
                        raise _conflict(
                            "reconstructed_movement_pair_not_editable",
                            "The next reconstructed movement would return to the same location but cannot be removed.",
                            blocking_transition_id=next_active.source_key,
                        )
                    if next_active.origin_location_id is not None:
                        raise _period_unproven(transition=next_active)
                    removed_rows.append(next_active)
                    # Check if a third active stored row immediately follows the pair.
                else:
                    if (
                        next_active.status
                        != ReconstructedBoxMovement.Status.ESTABLISHED
                        or next_active.origin_location_id is not None
                    ):
                        raise _period_unproven(transition=next_active)
                    _check_zone_ownership(
                        box,
                        [next_active.from_thermal_zone, next_active.to_thermal_zone],
                    )
                    stored_closer = next_active
            elif (
                selected.status == ReconstructedBoxMovement.Status.ENVIRONMENT_ONLY
                and _same_environment(
                    selected.to_environment_c, next_active.from_environment_c
                )
                and _same_environment(
                    next_active.to_environment_c, selected.from_environment_c
                )
            ):
                if (
                    next_active.status
                    != ReconstructedBoxMovement.Status.ENVIRONMENT_ONLY
                ):
                    raise _conflict(
                        "reconstructed_movement_pair_not_editable",
                        "The next reconstructed movement would return to the same environment but cannot be removed.",
                        blocking_transition_id=next_active.source_key,
                    )
                removed_rows.append(next_active)

    zone_map = {}
    for row in [*removed_rows, *(r for r in (stored_closer,) if r is not None)]:
        if row.from_thermal_zone is not None:
            zone_map[row.from_thermal_zone_id] = row.from_thermal_zone
        if row.to_thermal_zone is not None:
            zone_map[row.to_thermal_zone_id] = row.to_thermal_zone
    if retained is not None:
        for period in [retained, *absorbed]:
            zone_map[period.thermal_zone_id] = period.thermal_zone
    if recorded_closer is not None:
        zone_map[recorded_closer.from_thermal_zone_id] = (
            recorded_closer.from_thermal_zone
        )
        zone_map[recorded_closer.to_thermal_zone_id] = recorded_closer.to_thermal_zone

    period_changes = []
    if retained is not None:
        end_period = absorbed[-1]
        retained_after = _period_snapshot(retained, zone_map)
        retained_after["ends_at"] = (
            end_period.ends_at.isoformat() if end_period.ends_at else None
        )
        retained_after["end_date_unknown"] = end_period.end_date_unknown
        period_changes = [
            {
                "period_id": retained.pk,
                "operation": "extended",
                "before": _period_snapshot(retained, zone_map),
                "after": retained_after,
            },
            *(
                {
                    "period_id": period.pk,
                    "operation": "deleted",
                    "before": _period_snapshot(period, zone_map),
                    "after": None,
                }
                for period in absorbed
            ),
        ]

    departure = None
    if recorded_closer is not None:
        before = _departure(recorded_closer)
        departure = {
            "movement_id": recorded_closer.pk,
            "before": before,
            "proven_periods_before": {
                "origin_location_id": absorbed[-1].pk,
                "destination_location_id": recorded_closer_dest.pk,
            },
            "after": {
                "from_thermal_zone_id": retained.thermal_zone_id,
                "origin_location_id": retained.pk,
                "destination_location_id": recorded_closer_dest.pk,
                "revision": recorded_closer.revision + 1,
            },
        }

    stored_closer_after = None
    if stored_closer is not None:
        new_origin_zone_id = (
            retained.thermal_zone_id
            if retained is not None
            else selected.from_thermal_zone_id
        )
        new_origin_location_id = (
            retained.pk if retained is not None else stored_closer.origin_location_id
        )
        imported_from = (
            stored_closer.imported_from_thermal_zone_id
            if stored_closer.imported_from_thermal_zone_id is not None
            else (
                stored_closer.from_thermal_zone_id
                if stored_closer.from_thermal_zone_id != new_origin_zone_id
                else None
            )
        )
        stored_closer_after = {
            **_row_state(stored_closer),
            "from_thermal_zone_id": new_origin_zone_id,
            "imported_from_thermal_zone_id": imported_from,
            "origin_location_id": new_origin_location_id,
            "revision": stored_closer.revision + 1,
        }

    current_change = (
        {
            "before": _zone_ref(box.thermal_zone, box.organization_id),
            "after": _zone_ref(retained.thermal_zone, box.organization_id),
        }
        if location_changes
        else None
    )

    last_removed_index = active_rows.index(removed_rows[-1])
    after_pair = (
        active_rows[last_removed_index + 1]
        if last_removed_index + 1 < len(active_rows)
        else None
    )
    if after_pair == stored_closer:
        after_pair = None

    payload = {
        "version": PLAN_VERSION,
        "operation": "remove",
        "box_id": box.pk,
        "organization_id": box.organization_id,
        "actor_id": actor.pk,
        "requested_transition_id": selected.source_key,
        "movement_history_revision": box.movement_history_revision,
        "status": box.status,
        "current_zone_id": box.thermal_zone_id,
        "removed_rows": [
            {"id": row.pk, "source_key": row.source_key, "state": _row_state(row)}
            for row in removed_rows
        ],
        "stored_closer": (
            {
                "id": stored_closer.pk,
                "source_key": stored_closer.source_key,
                "before": _row_state(stored_closer),
                "after": stored_closer_after,
            }
            if stored_closer is not None
            else None
        ),
        "adjacent_rows": [
            snap
            for snap in (
                _adjacent_row_snapshot(prev_active),
                _adjacent_row_snapshot(after_pair),
            )
            if snap is not None
        ],
        "retained_location_id": retained.pk if retained is not None else None,
        "period_changes": period_changes,
        "next_departure_change": departure,
        "deactivation_audit_id": deactivation_id,
        "kept_reference_audit_ids": kept_ids,
        "current_thermal_zone_change": current_change,
    }
    payload["fingerprint"] = _fingerprint(payload)
    context = {
        "selected": selected,
        "removed_rows": removed_rows,
        "retained": retained,
        "absorbed": absorbed,
        "recorded_closer": recorded_closer,
        "recorded_closer_dest": recorded_closer_dest,
        "stored_closer": stored_closer,
        "stored_closer_after": stored_closer_after,
        "zone_map": zone_map,
    }
    return payload, context


def _explain_removal(box, plan, context):
    zones = context["zone_map"]
    org = box.organization_id
    removed_rows = context["removed_rows"]
    next_movement = None
    if context["recorded_closer"] is not None:
        next_movement = _recorded_movement_preview(
            context["recorded_closer"],
            new_origin_zone_id=context["retained"].thermal_zone_id,
            zones=zones,
            organization_id=org,
        )
    elif context["stored_closer"] is not None:
        next_movement = _stored_closer_preview(
            context["stored_closer"],
            new_origin_zone_id=context["stored_closer_after"]["from_thermal_zone_id"],
            zones=zones,
            organization_id=org,
        )
    deactivation = None
    if plan["deactivation_audit_id"] is not None:
        audit = AuditLog.objects.get(
            organization_id=org, pk=plan["deactivation_audit_id"]
        )
        deactivation = _event_fact(audit)
    change = plan["current_thermal_zone_change"]
    current = _zone_ref(box.thermal_zone, org)
    return {
        "box_id": box.pk,
        "transition_id": plan["requested_transition_id"],
        "fingerprint": plan["fingerprint"],
        "removed_movements": [
            _transition_preview(
                row,
                role="selected" if idx == 0 else "return_to_same_location",
                zones=zones,
                organization_id=org,
            )
            for idx, row in enumerate(removed_rows)
        ],
        "removed_together": len(removed_rows) > 1,
        "next_movement": next_movement,
        "current_location": {
            "before": current,
            "after": change["after"] if change else current,
            "changed": change is not None,
        },
        "periods": [
            {
                "effect": "changed" if row["operation"] == "extended" else "removed",
                "before": _period_preview(row["before"], zones, org),
                "after": _period_preview(row["after"], zones, org),
            }
            for row in plan["period_changes"]
        ],
        "deactivation_kept": deactivation,
    }


def plan_reconstructed_movement_removal(
    *, organization_id, box_id, transition_id, actor
):
    """Read-only preview of removing one stored reconstructed movement."""
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=False
    )
    movements, periods, stored_rows = _load_read_only_history(box)
    plan, context = _plan_removal(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        stored_rows=stored_rows,
        transition_id=transition_id,
    )
    return _explain_removal(box, plan, context)


def _find_replay_receipt(*, box, actor, event, fingerprint, **metadata_filters):
    receipt = (
        AuditLog.objects.filter(
            organization_id=box.organization_id,
            user=actor,
            object_type="box",
            metadata__event=event,
            metadata__box_id=box.pk,
            metadata__plan_fingerprint=fingerprint,
            **{f"metadata__{key}": value for key, value in metadata_filters.items()},
        )
        .order_by("pk")
        .first()
    )
    if receipt and event != UNDO_EVENT and _existing_undo_for(box, receipt.pk):
        raise _stale()
    return receipt


def _removal_apply_result(receipt, *, replayed):
    meta = receipt.metadata
    return {
        "receipt_id": receipt.pk,
        "transition_ids": meta["removed_transition_ids"],
        "fingerprint": meta["plan_fingerprint"],
        "current_location_changed": meta.get("current_thermal_zone_change") is not None,
        "replayed": replayed,
    }


@transaction.atomic
def apply_reconstructed_movement_removal(
    *, organization_id, box_id, transition_id, actor, expected_fingerprint, reason=""
):
    """Revalidate under locks, mark removed, merge proven periods, write receipt."""
    lock_local_id_registry()
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=True
    )
    reason = clean_reason(reason)
    movements, periods, stored_rows = _lock_all_history(box)
    replay = _find_replay_receipt(
        box=box,
        actor=actor,
        event=REMOVAL_EVENT,
        fingerprint=expected_fingerprint,
        requested_transition_id=transition_id,
    )
    if replay is not None:
        return _removal_apply_result(replay, replayed=True)

    selected = next(
        (row for row in stored_rows if row.source_key == transition_id), None
    )
    if selected is None:
        raise BoxMovementNotFound("ReconstructedBoxMovement")
    if selected.is_removed:
        raise _stale()

    plan, context = _plan_removal(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        stored_rows=stored_rows,
        transition_id=transition_id,
    )
    if plan["fingerprint"] != expected_fingerprint:
        raise _stale()

    rev_before = box.movement_history_revision
    now = timezone.now()
    removed_rows = context["removed_rows"]
    retained = context["retained"]
    absorbed = context["absorbed"]
    recorded_closer = context["recorded_closer"]
    stored_closer = context["stored_closer"]
    stored_closer_after = context["stored_closer_after"]

    row_changes = []
    for idx, row in enumerate(removed_rows):
        after = {
            **_row_state(row),
            "is_removed": True,
            "removed_at": now.isoformat(),
            "removed_by_id": actor.pk,
            "removal_reason": reason,
            "revision": row.revision + 1,
        }
        row_changes.append(
            _row_change(
                row,
                role="selected" if idx == 0 else "return_to_same_location",
                after=after,
            )
        )
        row.is_removed = True
        row.removed_at = now
        row.removed_by = actor
        row.removal_reason = reason
        row.revision += 1
        row.save(
            update_fields=[
                "is_removed",
                "removed_at",
                "removed_by",
                "removal_reason",
                "revision",
            ]
        )

    if stored_closer is not None:
        row_changes.append(
            _row_change(stored_closer, role="next_relinked", after=stored_closer_after)
        )
        stored_closer.from_thermal_zone_id = stored_closer_after["from_thermal_zone_id"]
        stored_closer.imported_from_thermal_zone_id = stored_closer_after[
            "imported_from_thermal_zone_id"
        ]
        stored_closer.origin_location_id = stored_closer_after["origin_location_id"]
        stored_closer.revision = stored_closer_after["revision"]
        stored_closer.save(
            update_fields=[
                "from_thermal_zone",
                "imported_from_thermal_zone_id",
                "origin_location_id",
                "revision",
            ]
        )

    if recorded_closer is not None:
        recorded_closer.from_thermal_zone = retained.thermal_zone
        recorded_closer.origin_location = retained
        recorded_closer.destination_location = context["recorded_closer_dest"]
        recorded_closer.revision += 1
        recorded_closer.save(
            update_fields=[
                "from_thermal_zone",
                "origin_location",
                "destination_location",
                "revision",
            ]
        )

    had_period_or_movement_write = bool(absorbed or recorded_closer is not None)
    if retained is not None:
        end_period = absorbed[-1]
        ends_at, end_date_unknown = end_period.ends_at, end_period.end_date_unknown
        BoxLocation.objects.filter(pk__in=[period.pk for period in absorbed]).delete()
        retained.ends_at = ends_at
        retained.end_date_unknown = end_date_unknown
        retained.save(update_fields=["ends_at", "end_date_unknown"])
    if plan["current_thermal_zone_change"] is not None:
        box.thermal_zone = retained.thermal_zone
        box.save(update_fields=["thermal_zone"])

    rev_after = _advance_box_revision(
        box, had_location_or_movement_write=had_period_or_movement_write
    )
    selected_row = context["selected"]
    origin_name = (
        selected_row.from_thermal_zone.name
        if selected_row.from_thermal_zone is not None
        else f"{selected_row.from_environment_c} °C"
    )
    dest_name = (
        selected_row.to_thermal_zone.name
        if selected_row.to_thermal_zone is not None
        else f"{selected_row.to_environment_c} °C"
    )
    receipt = write_reconstructed_movement_edit(
        REMOVAL_EVENT,
        action=AuditLog.Action.DELETION,
        box=box,
        actor=actor,
        description=f"Reconstructed box movement removed: {box.global_code}",
        metadata={
            "version": PLAN_VERSION,
            "organization_id": box.organization_id,
            "requested_transition_id": selected_row.source_key,
            "plan_fingerprint": expected_fingerprint,
            "reason": reason,
            "removed_row_ids": [row.pk for row in removed_rows],
            "removed_transition_ids": [row.source_key for row in removed_rows],
            "row_changes": row_changes,
            "adjacent_rows": plan["adjacent_rows"],
            "retained_location_id": plan["retained_location_id"],
            "removed_period_ids": [period.pk for period in absorbed],
            "period_changes": plan["period_changes"],
            "next_departure_change": plan["next_departure_change"],
            "deactivation_audit_id": plan["deactivation_audit_id"],
            "kept_reference_audit_ids": plan["kept_reference_audit_ids"],
            "current_thermal_zone_change": plan["current_thermal_zone_change"],
            "box_status_after": box.status,
            "current_zone_id_after": box.thermal_zone_id,
            "movement_history_revision_before": rev_before,
            "movement_history_revision_after": rev_after,
            "valeurs": {
                "ancienne_zone": origin_name,
                "nouvelle_zone": dest_name,
                "date_deplacement": _interval_label(
                    selected_row.starts_on, selected_row.ends_before
                ),
                "note": reason,
            },
        },
    )
    return _removal_apply_result(receipt, replayed=False)


# Correction -------------------------------------------------------------------


def _check_boundary_shift_references(box, origin_period, dest_period):
    codes = [code for code in (box.global_code, box.previous_global_code) if code]
    effective = effective_status_audits(
        [
            row
            for row in box_audits(
                organization_id=box.organization_id, box_ids=[box.pk], codes=codes
            ).order_by("pk")
            if isinstance(row.metadata, dict)
        ],
        box_ids={box.pk},
        keep_receipts=True,
    )
    audits = without_intentionally_removed_references(effective)
    for audit in audits:
        metadata = audit.metadata
        if metadata.get("event") in (REMOVAL_EVENT, CORRECTION_EVENT, UNDO_EVENT):
            continue
        closed = set()
        for key in ("closed_location_ids", "legacy_closed_location_ids"):
            values = metadata.get(key)
            if isinstance(values, list):
                closed.update(value for value in values if type(value) is int)
        depends = (
            origin_period.pk in closed
            or metadata.get("origin_location_id") == origin_period.pk
            or metadata.get("destination_location_id") == dest_period.pk
        )
        if depends:
            facts = (
                {"blocking_event": _event_fact(audit)}
                if isinstance(metadata.get("transition"), str)
                else {}
            )
            raise _conflict(
                "movement_removal_reference_unproven",
                "Another recorded event refers to the location boundary that would move.",
                **facts,
            )


def _plan_correction(
    *,
    box,
    actor,
    movements,
    periods,
    stored_rows,
    transition_id,
    starts_on,
    ends_before,
):
    new_starts_on = parse_iso_monday(starts_on, field="starts_on")
    new_ends_before = parse_iso_monday(ends_before, field="ends_before")
    if new_starts_on >= new_ends_before:
        raise ReconstructedMovementInvalid(
            {"ends_before": ["ends_before must be after starts_on."]}
        )

    selected = next(
        (row for row in stored_rows if row.source_key == transition_id), None
    )
    if selected is None:
        raise BoxMovementNotFound("ReconstructedBoxMovement")
    if selected.is_removed:
        raise _conflict(
            "reconstructed_movement_already_removed",
            "This reconstructed movement has been removed.",
            transition_id=selected.source_key,
        )
    if selected.status not in EDITABLE_STATUSES:
        raise _conflict(
            "reconstructed_movement_status_not_editable",
            "Only established or environment-only reconstructed movements can be edited.",
            status=selected.status,
            transition_id=selected.source_key,
        )

    min_starts_on, max_ends_before = selected.imported_bounds()
    if new_starts_on < min_starts_on or new_ends_before > max_ends_before:
        raise ReconstructedMovementInvalid(
            "The corrected interval must stay between the two surrounding readings.",
            error_code="reconstructed_movement_interval_out_of_bounds",
            min_starts_on=min_starts_on.isoformat(),
            max_ends_before=max_ends_before.isoformat(),
        )
    if (new_starts_on, new_ends_before) == (selected.starts_on, selected.ends_before):
        raise ReconstructedMovementInvalid(
            "The correction does not change this movement.",
            error_code="reconstructed_movement_edit_invalid",
        )

    active_rows = [row for row in stored_rows if not row.is_removed]
    index = active_rows.index(selected)
    prev_active = active_rows[index - 1] if index > 0 else None
    next_active = active_rows[index + 1] if index + 1 < len(active_rows) else None

    if prev_active is not None and (
        new_starts_on < prev_active.starts_on
        or new_ends_before < prev_active.ends_before
        or new_ends_before <= prev_active.starts_on
    ):
        raise _conflict(
            "reconstructed_movement_chronology_conflict",
            "The corrected interval conflicts with the previous reconstructed movement.",
            blocking_transition_id=prev_active.source_key,
        )
    if next_active is not None and (
        new_ends_before > next_active.ends_before
        or new_starts_on > next_active.starts_on
        or new_starts_on >= next_active.ends_before
    ):
        raise _conflict(
            "reconstructed_movement_chronology_conflict",
            "The corrected interval conflicts with the next reconstructed movement.",
            blocking_transition_id=next_active.source_key,
        )

    _check_zone_ownership(box, [selected.from_thermal_zone, selected.to_thermal_zone])
    by_period = {period.pk: period for period in periods}
    zone_map = {}
    if selected.from_thermal_zone is not None:
        zone_map[selected.from_thermal_zone_id] = selected.from_thermal_zone
    if selected.to_thermal_zone is not None:
        zone_map[selected.to_thermal_zone_id] = selected.to_thermal_zone

    origin_period = dest_period = None
    target_boundary = None
    period_changes = []
    if selected.origin_location_id is not None:
        origin_period, dest_period = _prove_stored_periods(
            selected, by_period, movements
        )
        _check_zone_ownership(
            box, [origin_period.thermal_zone, dest_period.thermal_zone]
        )
        zone_map[origin_period.thermal_zone_id] = origin_period.thermal_zone
        zone_map[dest_period.thermal_zone_id] = dest_period.thermal_zone
        boundary = origin_period.ends_at
        interval_start = _monday_instant(new_starts_on)
        interval_end = _monday_instant(new_ends_before)
        if not (interval_start <= boundary < interval_end):
            # Move the week-precision boundary to a Paris Monday midnight inside
            # the corrected interval (destination week Monday, matching import).
            target_boundary = _monday_instant(new_ends_before - timedelta(days=7))
            if target_boundary <= origin_period.starts_at:
                raise _conflict(
                    "reconstructed_movement_chronology_conflict",
                    "The moved boundary must be after the start of the origin period.",
                )
            if (
                dest_period.ends_at is not None
                and target_boundary >= dest_period.ends_at
            ):
                raise _conflict(
                    "reconstructed_movement_chronology_conflict",
                    "The moved boundary must be before the end of the destination period.",
                )
            if dest_period.end_date_unknown and target_boundary > boundary:
                raise _conflict(
                    "reconstructed_movement_chronology_conflict",
                    "The destination period ended at an unknown date; the boundary cannot move later.",
                )
            _check_historical_evidence([origin_period.pk, dest_period.pk])
            for movement in movements:
                inside = movement.moved_at > origin_period.starts_at and (
                    dest_period.ends_at is None
                    or movement.moved_at < dest_period.ends_at
                )
                if inside:
                    raise _conflict(
                        "reconstructed_movement_chronology_conflict",
                        "Another recorded movement lies within the affected periods.",
                        blocking_movement=movement_fact(movement),
                    )
            span_start = origin_period.starts_at
            span_end = dest_period.ends_at
            for period in periods:
                if period.pk in (origin_period.pk, dest_period.pk):
                    continue
                if (span_end is None or period.starts_at < span_end) and (
                    period.ends_at is None or period.ends_at > span_start
                ):
                    raise _period_unproven(transition=selected)
            for row in stored_rows:
                if row.is_removed or row.pk == selected.pk:
                    continue
                if (
                    row.origin_location_id == origin_period.pk
                    or row.destination_location_id == dest_period.pk
                ):
                    raise _period_unproven(transition=row)
            _, transitions = lifecycle_audits(box)
            low, high = sorted((boundary, target_boundary))
            for changed_at, audit, _before, _after in transitions:
                if low <= changed_at <= high:
                    raise _lifecycle_barrier(audit)
            _check_boundary_shift_references(box, origin_period, dest_period)

            origin_before = _period_snapshot(origin_period, zone_map)
            dest_before = _period_snapshot(dest_period, zone_map)
            period_changes = [
                {
                    "period_id": origin_period.pk,
                    "operation": "shifted",
                    "before": origin_before,
                    "after": {**origin_before, "ends_at": target_boundary.isoformat()},
                },
                {
                    "period_id": dest_period.pk,
                    "operation": "shifted",
                    "before": dest_before,
                    "after": {**dest_before, "starts_at": target_boundary.isoformat()},
                },
            ]

    selected_after = {
        **_row_state(selected),
        "starts_on": new_starts_on.isoformat(),
        "ends_before": new_ends_before.isoformat(),
        "revision": selected.revision + 1,
    }
    payload = {
        "version": PLAN_VERSION,
        "operation": "correct",
        "box_id": box.pk,
        "organization_id": box.organization_id,
        "actor_id": actor.pk,
        "requested_transition_id": selected.source_key,
        "movement_history_revision": box.movement_history_revision,
        "status": box.status,
        "current_zone_id": box.thermal_zone_id,
        "selected": {
            "id": selected.pk,
            "source_key": selected.source_key,
            "before": _row_state(selected),
            "after": selected_after,
        },
        "adjacent_rows": [
            snap
            for snap in (
                _adjacent_row_snapshot(prev_active),
                _adjacent_row_snapshot(next_active),
            )
            if snap is not None
        ],
        "period_changes": period_changes,
    }
    payload["fingerprint"] = _fingerprint(payload)
    context = {
        "selected": selected,
        "selected_after": selected_after,
        "new_starts_on": new_starts_on,
        "new_ends_before": new_ends_before,
        "origin_period": origin_period,
        "dest_period": dest_period,
        "target_boundary": target_boundary,
        "zone_map": zone_map,
    }
    return payload, context


def _explain_correction(box, plan, context):
    selected = context["selected"]
    zones = context["zone_map"]
    org = box.organization_id
    min_starts_on, max_ends_before = selected.imported_bounds()
    return {
        "box_id": box.pk,
        "transition_id": selected.source_key,
        "fingerprint": plan["fingerprint"],
        "movement": _transition_preview(
            selected, role="selected", zones=zones, organization_id=org
        ),
        "interval": {
            "before": {
                "starts_on": selected.starts_on.isoformat(),
                "ends_before": selected.ends_before.isoformat(),
            },
            "after": {
                "starts_on": context["new_starts_on"].isoformat(),
                "ends_before": context["new_ends_before"].isoformat(),
            },
            "bounds": {
                "min_starts_on": min_starts_on.isoformat(),
                "max_ends_before": max_ends_before.isoformat(),
            },
        },
        "periods": [
            {
                "effect": "changed",
                "before": _period_preview(row["before"], zones, org),
                "after": _period_preview(row["after"], zones, org),
            }
            for row in plan["period_changes"]
        ],
    }


def plan_reconstructed_movement_correction(
    *, organization_id, box_id, transition_id, starts_on, ends_before, actor
):
    """Read-only preview of correcting one stored reconstructed movement interval."""
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=False
    )
    movements, periods, stored_rows = _load_read_only_history(box)
    plan, context = _plan_correction(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        stored_rows=stored_rows,
        transition_id=transition_id,
        starts_on=starts_on,
        ends_before=ends_before,
    )
    return _explain_correction(box, plan, context)


def _correction_apply_result(receipt, *, replayed):
    meta = receipt.metadata
    change = meta["row_changes"][0]
    return {
        "receipt_id": receipt.pk,
        "transition_id": meta["requested_transition_id"],
        "starts_on": change["after"]["starts_on"],
        "ends_before": change["after"]["ends_before"],
        "revision": change["after"]["revision"],
        "periods_changed": bool(meta.get("period_changes")),
        "fingerprint": meta["plan_fingerprint"],
        "replayed": replayed,
    }


@transaction.atomic
def apply_reconstructed_movement_correction(
    *,
    organization_id,
    box_id,
    transition_id,
    starts_on,
    ends_before,
    actor,
    expected_fingerprint,
    reason="",
):
    """Revalidate under locks, update interval (and proven boundary if outside), write receipt."""
    lock_local_id_registry()
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=True
    )
    reason = clean_reason(reason)
    movements, periods, stored_rows = _lock_all_history(box)
    replay = _find_replay_receipt(
        box=box,
        actor=actor,
        event=CORRECTION_EVENT,
        fingerprint=expected_fingerprint,
        requested_transition_id=transition_id,
    )
    if replay is not None:
        return _correction_apply_result(replay, replayed=True)

    selected = next(
        (row for row in stored_rows if row.source_key == transition_id), None
    )
    if selected is None:
        raise BoxMovementNotFound("ReconstructedBoxMovement")
    if selected.is_removed:
        raise _stale()

    plan, context = _plan_correction(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        stored_rows=stored_rows,
        transition_id=transition_id,
        starts_on=starts_on,
        ends_before=ends_before,
    )
    if plan["fingerprint"] != expected_fingerprint:
        raise _stale()

    rev_before = box.movement_history_revision
    selected_row = context["selected"]
    before_label = _interval_label(selected_row.starts_on, selected_row.ends_before)
    after_label = _interval_label(context["new_starts_on"], context["new_ends_before"])

    row_changes = [
        _row_change(selected_row, role="selected", after=context["selected_after"])
    ]
    selected_row.starts_on = context["new_starts_on"]
    selected_row.ends_before = context["new_ends_before"]
    selected_row.revision += 1
    selected_row.save(update_fields=["starts_on", "ends_before", "revision"])

    had_period_write = context["target_boundary"] is not None
    if had_period_write:
        origin_period = context["origin_period"]
        dest_period = context["dest_period"]
        origin_period.ends_at = context["target_boundary"]
        origin_period.save(update_fields=["ends_at"])
        dest_period.starts_at = context["target_boundary"]
        dest_period.save(update_fields=["starts_at"])

    rev_after = _advance_box_revision(
        box, had_location_or_movement_write=had_period_write
    )
    origin_name = (
        selected_row.from_thermal_zone.name
        if selected_row.from_thermal_zone is not None
        else f"{selected_row.from_environment_c} °C"
    )
    dest_name = (
        selected_row.to_thermal_zone.name
        if selected_row.to_thermal_zone is not None
        else f"{selected_row.to_environment_c} °C"
    )
    receipt = write_reconstructed_movement_edit(
        CORRECTION_EVENT,
        action=AuditLog.Action.UPDATE,
        box=box,
        actor=actor,
        description=f"Reconstructed box movement corrected: {box.global_code}",
        metadata={
            "version": PLAN_VERSION,
            "organization_id": box.organization_id,
            "requested_transition_id": selected_row.source_key,
            "plan_fingerprint": expected_fingerprint,
            "reason": reason,
            "row_changes": row_changes,
            "adjacent_rows": plan["adjacent_rows"],
            "removed_period_ids": [],
            "period_changes": plan["period_changes"],
            "next_departure_change": None,
            "current_thermal_zone_change": None,
            "box_status_after": box.status,
            "current_zone_id_after": box.thermal_zone_id,
            "movement_history_revision_before": rev_before,
            "movement_history_revision_after": rev_after,
            "valeurs": {
                "ancienne_zone": origin_name,
                "nouvelle_zone": dest_name,
                "date_deplacement": after_label,
                "note": reason,
            },
            "modifications": {
                "date_deplacement": {
                    "avant": before_label,
                    "apres": after_label,
                }
            },
        },
    )
    return _correction_apply_result(receipt, replayed=False)


# Undo -------------------------------------------------------------------------


def _undo_dependency_changed(reason_code, detail, **facts):
    return _conflict(
        "reconstructed_movement_undo_dependency_changed",
        detail,
        reason_code=reason_code,
        **facts,
    )


def _find_edit_receipt(box, receipt_id):
    receipt = AuditLog.objects.filter(
        organization_id=box.organization_id,
        object_type="box",
        pk=receipt_id,
        metadata__box_id=box.pk,
        metadata__event__in=(REMOVAL_EVENT, CORRECTION_EVENT),
    ).first()
    if receipt is None:
        raise BoxMovementNotFound("AuditLog")
    return receipt


def _existing_undo_for(box, receipt_id):
    return (
        AuditLog.objects.filter(
            organization_id=box.organization_id,
            object_type="box",
            metadata__event=UNDO_EVENT,
            metadata__box_id=box.pk,
            metadata__undone_receipt_id=receipt_id,
        )
        .order_by("pk")
        .first()
    )


def _parse_iso_dt(value):
    return parse_datetime(value) if isinstance(value, str) else None


def _receipt_revisions(metadata):
    yield (
        ("box", metadata["box_id"]),
        metadata["movement_history_revision_before"],
        metadata["movement_history_revision_after"],
    )
    for change in metadata.get("row_changes", ()):
        yield (
            ("stored", change["id"]),
            change["before"]["revision"],
            change["after"]["revision"],
        )
    if departure := metadata.get("next_departure_change"):
        yield (
            ("recorded", departure["movement_id"]),
            departure["before"]["revision"],
            departure["after"]["revision"],
        )


def _undone_revision_equivalences(box, receipt_id):
    """Collapse only complete edit/undo pairs, independently for each entity."""
    receipts = (
        AuditLog.objects.filter(
            pk__gt=receipt_id,
            organization_id=box.organization_id,
            object_type="box",
            metadata__box_id=box.pk,
            metadata__event__in=(REMOVAL_EVENT, CORRECTION_EVENT, UNDO_EVENT),
        )
        .order_by("pk")
        .values_list("pk", "metadata")
    )
    edits = {}
    equivalent = {}
    for pk, metadata in receipts:
        if metadata["event"] != UNDO_EVENT:
            edits[pk] = {
                key: (before, after)
                for key, before, after in _receipt_revisions(metadata)
            }
            continue
        original = edits.pop(metadata["undone_receipt_id"], {})
        for key, before, after in _receipt_revisions(metadata):
            if key not in original:
                continue
            original_before, original_after = original[key]
            # A gap is an intervening write not accounted for by a completed
            # undo, even if it happened to restore the same field values.
            if equivalent.get((key, before), before) == original_after:
                equivalent[key, after] = equivalent.get(
                    (key, original_before), original_before
                )
    return equivalent


def _plan_undo(*, box, actor, movements, periods, stored_rows, receipt_id):
    receipt = _find_edit_receipt(box, receipt_id)
    existing_undo = _existing_undo_for(box, receipt.pk)
    if existing_undo is not None:
        raise _conflict(
            "reconstructed_movement_undo_already_undone",
            "This edit receipt has already been undone.",
            undo_receipt_id=existing_undo.pk,
        )
    meta = receipt.metadata
    row_changes = meta.get("row_changes") or []
    period_changes = meta.get("period_changes") or []
    departure = meta.get("next_departure_change")
    current_change = meta.get("current_thermal_zone_change")
    equivalent = _undone_revision_equivalences(box, receipt.pk)

    def same_revision(key, actual, expected):
        return equivalent.get((key, actual), actual) == equivalent.get(
            (key, expected), expected
        )

    def same_state(key, actual, expected):
        return (
            same_revision(key, actual["revision"], expected["revision"])
            and {**actual, "revision": expected["revision"]} == expected
        )

    stored_by_id = {row.pk: row for row in stored_rows}
    for change in row_changes:
        row = stored_by_id.get(change["id"])
        if row is None or not same_state(
            ("stored", row.pk), _row_state(row), change["after"]
        ):
            raise _undo_dependency_changed(
                "row_revision_changed",
                "A stored movement changed after this receipt.",
                transition_id=change["source_key"],
            )

    for adjacent in meta.get("adjacent_rows") or []:
        row = stored_by_id.get(adjacent["id"])
        if (
            row is None
            or not same_revision(("stored", row.pk), row.revision, adjacent["revision"])
            or row.is_removed != adjacent["is_removed"]
        ):
            raise _undo_dependency_changed(
                "adjacent_movement_changed",
                "A neighbouring stored movement changed after this receipt.",
                transition_id=adjacent["source_key"],
            )

    touched_location_history = bool(
        period_changes or departure is not None or current_change is not None
    )
    by_period = {period.pk: period for period in periods}
    by_movement = {movement.pk: movement for movement in movements}
    zones_needed = set()

    if touched_location_history:
        if not same_revision(
            ("box", box.pk),
            box.movement_history_revision,
            meta.get("movement_history_revision_after"),
        ):
            raise _undo_dependency_changed(
                "history_revision_changed",
                "The box location history changed after this receipt.",
            )
        if box.status != meta.get(
            "box_status_after"
        ) or box.thermal_zone_id != meta.get("current_zone_id_after"):
            raise _undo_dependency_changed(
                "current_location_changed",
                "The box status or current location changed after this receipt.",
            )

    restored_current_zone = None
    if current_change is not None:
        target_zone_id = current_change["before"]["id"]
        zones_needed.add(target_zone_id)
        restored_current_zone = ThermalZone.objects.filter(
            pk=target_zone_id, organization_id=box.organization_id
        ).first()
        if restored_current_zone is None or not restored_current_zone.is_active:
            raise _undo_dependency_changed(
                "location_inactive",
                "The location to restore is no longer active.",
            )

    for change in period_changes:
        op = change["operation"]
        if op in ("extended", "shifted"):
            period = by_period.get(change["period_id"])
            if period is None:
                raise _undo_dependency_changed(
                    "period_changed",
                    "A location period changed after this receipt.",
                )
            after = change["after"]
            if (
                period.thermal_zone_id != after["thermal_zone"]["id"]
                or period.starts_at != _parse_iso_dt(after["starts_at"])
                or period.ends_at != _parse_iso_dt(after["ends_at"])
                or period.end_date_unknown != after["end_date_unknown"]
            ):
                raise _undo_dependency_changed(
                    "period_changed",
                    "A location period changed after this receipt.",
                )
            zones_needed.add(period.thermal_zone_id)
        elif op == "deleted":
            if (
                change["period_id"] in by_period
                or BoxLocation.objects.filter(pk=change["period_id"]).exists()
            ):
                raise _undo_dependency_changed(
                    "period_changed",
                    "A deleted period identifier is no longer free.",
                )
            zones_needed.add(change["before"]["thermal_zone"]["id"])

    recorded_closer = None
    undo_departure = None
    if departure is not None:
        recorded_closer = by_movement.get(departure["movement_id"])
        if recorded_closer is None or not same_state(
            ("recorded", recorded_closer.pk),
            _departure(recorded_closer),
            departure["after"],
        ):
            raise _undo_dependency_changed(
                "recorded_movement_changed",
                "The relinked recorded movement changed after this receipt.",
                blocking_movement=(
                    movement_fact(recorded_closer)
                    if recorded_closer is not None
                    else None
                ),
            )
        zones_needed.add(departure["before"]["from_thermal_zone_id"])
        zones_needed.add(recorded_closer.to_thermal_zone_id)
        undo_departure = {
            "movement_id": recorded_closer.pk,
            "before": _departure(recorded_closer),
            "after": {
                "from_thermal_zone_id": departure["before"]["from_thermal_zone_id"],
                "origin_location_id": departure["before"]["origin_location_id"],
                "destination_location_id": departure["before"][
                    "destination_location_id"
                ],
                "revision": recorded_closer.revision + 1,
            },
        }

    for change in row_changes:
        for side in (change["before"], change["after"]):
            if side.get("from_thermal_zone_id") is not None:
                zones_needed.add(side["from_thermal_zone_id"])
        row = stored_by_id[change["id"]]
        if row.to_thermal_zone_id is not None:
            zones_needed.add(row.to_thermal_zone_id)

    zone_map = {
        zone.pk: zone
        for zone in ThermalZone.objects.filter(
            organization_id=box.organization_id, pk__in=zones_needed
        )
    }
    if zones_needed - set(zone_map):
        raise _undo_dependency_changed(
            "location_changed",
            "A location referenced by this receipt is no longer available.",
        )

    undo_row_changes = []
    for change in row_changes:
        row = stored_by_id[change["id"]]
        restored = {
            **change["before"],
            "revision": row.revision + 1,
        }
        undo_row_changes.append(_row_change(row, role=change["role"], after=restored))

    undo_period_changes = [
        {
            "period_id": change["period_id"],
            "operation": (
                "restored" if change["operation"] == "deleted" else change["operation"]
            ),
            "before": change["after"],
            "after": change["before"],
        }
        for change in period_changes
    ]
    undo_current_change = (
        {"before": current_change["after"], "after": current_change["before"]}
        if current_change is not None
        else None
    )

    payload = {
        "version": PLAN_VERSION,
        "operation": "undo",
        "box_id": box.pk,
        "organization_id": box.organization_id,
        "actor_id": actor.pk,
        "undone_receipt_id": receipt.pk,
        "undone_event": meta["event"],
        "movement_history_revision": box.movement_history_revision,
        "status": box.status,
        "current_zone_id": box.thermal_zone_id,
        "row_changes": undo_row_changes,
        "period_changes": undo_period_changes,
        "next_departure_change": undo_departure,
        "current_thermal_zone_change": undo_current_change,
    }
    payload["fingerprint"] = _fingerprint(payload)
    context = {
        "receipt": receipt,
        "stored_by_id": stored_by_id,
        "by_period": by_period,
        "recorded_closer": recorded_closer,
        "restored_current_zone": restored_current_zone,
        "zone_map": zone_map,
    }
    return payload, context


def _explain_undo(box, plan, context):
    zones = context["zone_map"]
    org = box.organization_id
    change = plan["current_thermal_zone_change"]
    current = _zone_ref(box.thermal_zone, org)
    return {
        "box_id": box.pk,
        "receipt_id": plan["undone_receipt_id"],
        "undone_event": plan["undone_event"],
        "fingerprint": plan["fingerprint"],
        "movements": [
            {
                "id": item["source_key"],
                "role": item["role"],
                "before": item["before"],
                "after": item["after"],
            }
            for item in plan["row_changes"]
        ],
        "next_movement": (
            _recorded_movement_preview(
                context["recorded_closer"],
                new_origin_zone_id=plan["next_departure_change"]["after"][
                    "from_thermal_zone_id"
                ],
                zones=zones,
                organization_id=org,
            )
            if context["recorded_closer"] is not None
            else None
        ),
        "current_location": {
            "before": current,
            "after": change["after"] if change else current,
            "changed": change is not None,
        },
        "periods": [
            {
                "effect": "created" if row["operation"] == "restored" else "changed",
                "before": _period_preview(row["before"], zones, org),
                "after": _period_preview(row["after"], zones, org),
            }
            for row in plan["period_changes"]
        ],
    }


def plan_reconstructed_movement_undo(*, organization_id, box_id, receipt_id, actor):
    """Read-only preview of undoing one stored reconstructed movement receipt."""
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=False
    )
    movements, periods, stored_rows = _load_read_only_history(box)
    plan, context = _plan_undo(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        stored_rows=stored_rows,
        receipt_id=receipt_id,
    )
    return _explain_undo(box, plan, context)


def _undo_apply_result(receipt, *, replayed):
    meta = receipt.metadata
    return {
        "receipt_id": receipt.pk,
        "undone_receipt_id": meta["undone_receipt_id"],
        "transition_ids": [item["source_key"] for item in meta["row_changes"]],
        "fingerprint": meta["plan_fingerprint"],
        "current_location_changed": meta.get("current_thermal_zone_change") is not None,
        "replayed": replayed,
    }


@transaction.atomic
def apply_reconstructed_movement_undo(
    *, organization_id, box_id, receipt_id, actor, expected_fingerprint, reason=""
):
    """Revalidate under locks, restore rows/periods/movement, and write undo receipt."""
    lock_local_id_registry()
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=True
    )
    reason = clean_reason(reason)
    movements, periods, stored_rows = _lock_all_history(box)
    replay = _find_replay_receipt(
        box=box,
        actor=actor,
        event=UNDO_EVENT,
        fingerprint=expected_fingerprint,
        undone_receipt_id=receipt_id,
    )
    if replay is not None:
        return _undo_apply_result(replay, replayed=True)

    receipt = _find_edit_receipt(box, receipt_id)
    if _existing_undo_for(box, receipt.pk) is not None:
        raise _stale()

    plan, context = _plan_undo(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        stored_rows=stored_rows,
        receipt_id=receipt_id,
    )
    if plan["fingerprint"] != expected_fingerprint:
        raise _stale()

    rev_before = box.movement_history_revision
    by_period = context["by_period"]
    had_period_or_movement_write = bool(
        plan["period_changes"] or plan["next_departure_change"] is not None
    )

    # Restore extended/shifted periods before recreating deleted ones so no
    # overlapping intervals exist even momentarily.
    for change in plan["period_changes"]:
        if change["operation"] in ("extended", "shifted"):
            period = by_period[change["period_id"]]
            after = change["after"]
            period.starts_at = _parse_iso_dt(after["starts_at"])
            period.ends_at = _parse_iso_dt(after["ends_at"])
            period.end_date_unknown = after["end_date_unknown"]
            period.save(update_fields=["starts_at", "ends_at", "end_date_unknown"])

    for change in plan["period_changes"]:
        if change["operation"] == "restored":
            after = change["after"]
            BoxLocation.objects.create(
                pk=after["id"],
                box=box,
                thermal_zone_id=after["thermal_zone"]["id"],
                starts_at=_parse_iso_dt(after["starts_at"]),
                ends_at=_parse_iso_dt(after["ends_at"]),
                end_date_unknown=after["end_date_unknown"],
                notes=after.get("notes", ""),
            )

    recorded_closer = context["recorded_closer"]
    if recorded_closer is not None:
        after = plan["next_departure_change"]["after"]
        recorded_closer.from_thermal_zone_id = after["from_thermal_zone_id"]
        recorded_closer.origin_location_id = after["origin_location_id"]
        recorded_closer.destination_location_id = after["destination_location_id"]
        recorded_closer.revision = after["revision"]
        recorded_closer.save(
            update_fields=[
                "from_thermal_zone",
                "origin_location",
                "destination_location",
                "revision",
            ]
        )

    if plan["current_thermal_zone_change"] is not None:
        box.thermal_zone = context["restored_current_zone"]
        box.save(update_fields=["thermal_zone"])

    stored_by_id = context["stored_by_id"]
    for change in plan["row_changes"]:
        row = stored_by_id[change["id"]]
        after = change["after"]
        row.is_removed = after["is_removed"]
        row.removed_at = _parse_iso_dt(after["removed_at"])
        row.removed_by_id = after["removed_by_id"]
        row.removal_reason = after["removal_reason"]
        row.starts_on = date.fromisoformat(after["starts_on"])
        row.ends_before = date.fromisoformat(after["ends_before"])
        row.from_thermal_zone_id = after["from_thermal_zone_id"]
        row.imported_from_thermal_zone_id = after["imported_from_thermal_zone_id"]
        row.origin_location_id = after["origin_location_id"]
        row.destination_location_id = after["destination_location_id"]
        row.revision = after["revision"]
        row.save(
            update_fields=[
                "is_removed",
                "removed_at",
                "removed_by",
                "removal_reason",
                "starts_on",
                "ends_before",
                "from_thermal_zone",
                "imported_from_thermal_zone_id",
                "origin_location_id",
                "destination_location_id",
                "revision",
            ]
        )

    rev_after = _advance_box_revision(
        box, had_location_or_movement_write=had_period_or_movement_write
    )
    undo_receipt = write_reconstructed_movement_edit(
        UNDO_EVENT,
        action=AuditLog.Action.UPDATE,
        box=box,
        actor=actor,
        description=f"Reconstructed box movement edit undone: {box.global_code}",
        metadata={
            "version": PLAN_VERSION,
            "organization_id": box.organization_id,
            "undone_receipt_id": receipt.pk,
            "undone_event": plan["undone_event"],
            "requested_transition_id": receipt.metadata.get("requested_transition_id"),
            "plan_fingerprint": expected_fingerprint,
            "reason": reason,
            "row_changes": plan["row_changes"],
            "period_changes": plan["period_changes"],
            "next_departure_change": plan["next_departure_change"],
            "current_thermal_zone_change": plan["current_thermal_zone_change"],
            "box_status_after": box.status,
            "current_zone_id_after": box.thermal_zone_id,
            "movement_history_revision_before": rev_before,
            "movement_history_revision_after": rev_after,
            "valeurs": {"note": reason},
        },
    )
    return _undo_apply_result(undo_receipt, replayed=False)
