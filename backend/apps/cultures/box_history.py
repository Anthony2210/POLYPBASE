"""Authorized callers project facts without rewriting or deduplicating sources."""

from collections import Counter, defaultdict
from datetime import datetime, time, timedelta

from django.db.models import Case, F, IntegerField, Q, Value, When
from django.utils.dateparse import parse_datetime

from apps.accounts.identity import serialize_user_identity
from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import user_can_write_lab_data
from apps.audit.box_lookup import (
    DONATION_LIFECYCLE_AUDIT_FILTER,
    box_audits,
    numeric_box_audit_values,
)
from apps.audit.expressions import AuditBoxId
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement

from .historical_location_transitions import project_starting_location
from .reconstructed_movement_reader import read_reconstructed_movements
from .inactive_status_receipts import (
    effective_status_audits,
    repaired_last_tracked_on,
    status_departure_changes,
)
from .movement_removal_history import (
    REMOVAL_EVENT,
    removal_departure_changes,
    without_intentionally_removed_references,
)
from .historical_movements import PROVENANCE, _plan
from .read_only_snapshot import read_only_snapshot
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ThermalZone,
)
from .zone_visibility import visible_zone


def effective_box_audits(audits, *, box_id):
    """Apply the overlay and mark replacement objects, never stored metadata."""
    return effective_status_audits(audits, box_ids={box_id}, keep_receipts=True)


def box_history(*, box, user):
    with read_only_snapshot():
        return _box_history(box=box, user=user)


def box_chart_lifecycle_events(*, boxes):
    """Return deactivation and audit-only resumption events, keyed by box id.

    The query count is fixed, whatever the number of boxes: one read finds the
    boxes with a deactivation audit, then each source is read once for all of
    them. Each box is projected by the same code as ``box_history``, so the
    events are identical to the box page's. Boxes need ``organization_id``,
    ``global_code`` and ``previous_global_code``.
    """
    with read_only_snapshot():
        return _box_chart_lifecycle_events(boxes)


def _event_order(event):
    return (
        event["occurred_at"] or "",
        event["iso_year"] or 0,
        event["iso_week"] or 0,
        event["id"],
    )


def _matched_box(box_ids):
    """The box whose typed numeric id an audit matches, compared in the database."""
    return Case(
        *(When(box_identity=box_id, then=Value(box_id)) for box_id in box_ids),
        default=None,
        output_field=IntegerField(),
    )


def _box_chart_lifecycle_events(boxes):
    by_id = {box.pk: box for box in boxes}
    if not by_id:
        return {}
    organization_ids = {box.organization_id for box in boxes}
    # Typed identity with the audit box index, as on the box page: a legacy
    # string id is never a candidate. The database matches the number; only an
    # integer JSON id is kept, the only kind a lifecycle event accepts.
    candidates = (
        AuditLog.objects.filter(
            organization_id__in=organization_ids,
            object_type="box",
            metadata__transition="active->inactive",
        )
        .annotate(box_identity=AuditBoxId("metadata"))
        .filter(box_identity__in=list(by_id))
        .annotate(matched_box=_matched_box(list(by_id)))
        .order_by()
        .values_list("organization_id", "matched_box", "box_identity")
    )
    stopped = sorted(
        {
            box_id
            for organization_id, box_id, identity in candidates
            if type(identity) is int
            and by_id[box_id].organization_id == organization_id
        }
    )
    if not stopped:
        return {}
    stopped_ids = set(stopped)
    zones_by_org = defaultdict(dict)
    for zone in ThermalZone.objects.filter(organization_id__in=organization_ids):
        zones_by_org[zone.organization_id][zone.pk] = {"id": zone.pk, "name": zone.name}
    members_by_org = defaultdict(set)
    for organization_id, user_id in OrganizationMembership.objects.filter(
        organization_id__in=organization_ids
    ).values_list("organization_id", "user_id"):
        members_by_org[organization_id].add(user_id)
    periods_by_box = defaultdict(list)
    for period in BoxLocation.objects.filter(box_id__in=stopped).order_by(
        "starts_at", "pk"
    ):
        periods_by_box[period.box_id].append(period)
    movements_by_box = defaultdict(list)
    for movement in (
        BoxMovement.objects.filter(box_id__in=stopped)
        .select_related("from_thermal_zone", "to_thermal_zone", "user")
        .order_by("moved_at", "pk")
    ):
        movements_by_box[movement.box_id].append(movement)
    codes_by_box = {
        box_id: [
            code
            for code in (by_id[box_id].global_code, by_id[box_id].previous_global_code)
            if code
        ]
        for box_id in stopped
    }
    scoped = AuditLog.objects.filter(
        organization_id__in=organization_ids, object_type="box"
    )
    # Same membership as box_audits(): typed numeric identity or a legacy code.
    numeric_ids = (
        scoped.alias(box_identity=AuditBoxId("metadata"))
        .filter(box_identity__in=stopped)
        .order_by()
        .values("pk")
    )
    legacy_ids = (
        scoped.filter(
            object_id__in=[code for codes in codes_by_box.values() for code in codes]
        )
        .order_by()
        .values("pk")
    )
    donation_ids = (
        AuditLog.objects.filter(
            DONATION_LIFECYCLE_AUDIT_FILTER, organization_id__in=organization_ids
        )
        .alias(box_identity=AuditBoxId("metadata"))
        .filter(box_identity__in=stopped)
        .order_by()
        .values("pk")
    )
    audits_by_box = defaultdict(list)
    for audit in (
        AuditLog.objects.filter(pk__in=numeric_ids.union(legacy_ids, donation_ids))
        .alias(box_identity=AuditBoxId("metadata"))
        .annotate(matched_box=_matched_box(stopped))
        .select_related("user")
        .order_by("created_at", "pk")
    ):
        for box_id in stopped:
            if audit.organization_id == by_id[box_id].organization_id and (
                audit.matched_box == box_id
                or (
                    audit.object_type == "box"
                    and audit.object_id in codes_by_box[box_id]
                )
            ):
                audits_by_box[box_id].append(audit)
    measurements_by_box = defaultdict(list)
    for measurement in BiologicalMeasurement.objects.filter(
        Q(box_id__in=stopped) | Q(environment_source_box_id__in=stopped),
        box__organization_id__in=organization_ids,
    ).annotate(box_organization_id=F("box__organization_id")):
        for box_id in {measurement.box_id, measurement.environment_source_box_id}:
            if (
                box_id in stopped_ids
                and measurement.box_organization_id == by_id[box_id].organization_id
            ):
                measurements_by_box[box_id].append(measurement)
    historical_by_box = defaultdict(list)
    for historical in HistoricalBoxMovement.objects.filter(box_id__in=stopped):
        historical_by_box[historical.box_id].append(historical)

    events_by_box = {}
    for box_id in stopped:
        box = by_id[box_id]
        zones = zones_by_org[box.organization_id]
        periods = periods_by_box[box_id]
        movements = movements_by_box[box_id]
        by_movement = {m.pk: m for m in movements}
        audits = effective_box_audits(audits_by_box[box_id], box_id=box_id)
        _, event = _event_factory(
            zones=zones, member_ids=members_by_org[box.organization_id]
        )
        events, _ = _lifecycle_events(
            box=box,
            audits=audits,
            periods=periods,
            by_period={p.pk: p for p in periods if p.thermal_zone_id in zones},
            movements=movements,
            by_movement=by_movement,
            recorded_movement_ids=_service_recorded_movement_ids(
                box=box,
                audits=audits,
                by_movement=by_movement,
                zones=zones,
                codes=codes_by_box[box_id],
            ),
            zones=zones,
            measurements=measurements_by_box[box_id],
            historical=historical_by_box[box_id],
            event=event,
        )
        events_by_box[box_id] = sorted(
            (
                event
                for event in events
                if event["kind"] == "deactivation"
                or (
                    event["kind"] == "reactivation"
                    and event["evidence"].get("lifecycle_date_source")
                    == "audit_recorded_at"
                    and not (
                        type(event["evidence"].get("claimed_movement_id")) is int
                        and event["evidence"]["claimed_movement_id"] in by_movement
                        and by_movement[event["evidence"]["claimed_movement_id"]].kind
                        == "reactivation"
                    )
                )
            ),
            key=_event_order,
            reverse=True,
        )
    return events_by_box


def _event_factory(*, zones, member_ids):
    """Build history events; identities are shown only for current members."""

    def identity(actor):
        return (
            serialize_user_identity(actor) if actor and actor.pk in member_ids else None
        )

    def event(
        event_id,
        kind,
        *,
        occurred_at=None,
        year=None,
        week=None,
        origin=None,
        destination=None,
        actor=None,
        provenance,
        evidence=None,
        status="recorded",
        movement_id=None,
        can_correct=False,
        notes="",
    ):
        return {
            "id": event_id,
            "kind": kind,
            "temporal_precision": "exact"
            if occurred_at
            else "iso_week"
            if year
            else "unresolved",
            "occurred_at": occurred_at.isoformat() if occurred_at else None,
            "iso_year": year,
            "iso_week": week,
            "from_thermal_zone": zones.get(origin),
            "to_thermal_zone": zones.get(destination),
            "actor": identity(actor),
            "provenance": provenance,
            "evidence": {"recorded_via_polypbase": False, **(evidence or {})},
            "reconciliation_status": status,
            "recorded_movement_id": movement_id,
            "can_correct": bool(can_correct),
            "notes": notes,
        }

    return identity, event


def _lifecycle_events(
    *,
    box,
    audits,
    periods,
    by_period,
    movements,
    by_movement,
    recorded_movement_ids,
    zones,
    measurements,
    historical,
    event,
):
    """Project lifecycle audits from loaded facts, without any query.

    The box page and the Overview batch both call this, so a deactivation
    marker is the same wherever it is drawn.
    """
    # Numeric identity establishes lifecycle facts; legacy codes remain barriers.
    endpoint_receipts = [
        audit
        for audit in audits
        if isinstance(audit.metadata, dict)
        and audit.metadata.get("event") in ("box_movement_inserted", REMOVAL_EVENT)
    ]
    audits = without_intentionally_removed_references(audits)
    audits = [
        audit
        for audit in audits
        if not isinstance(audit.metadata, dict)
        or audit.metadata.get("box_id", box.pk) == box.pk
    ]
    movement_claims = Counter(
        audit.metadata["movement_id"]
        for audit in audits
        if isinstance(audit.metadata, dict)
        and "transition" in audit.metadata
        and type(audit.metadata.get("movement_id")) is int
    )
    closure_claims = Counter(
        location_id
        for audit in audits
        if isinstance(audit.metadata, dict)
        and "transition" in audit.metadata
        and isinstance(audit.metadata.get("closed_location_ids"), list)
        for location_id in audit.metadata["closed_location_ids"]
        if type(location_id) is int
    )
    lifecycle_period_pairs = {}
    events = []
    for audit in audits:
        metadata = audit.metadata
        if (
            not isinstance(metadata, dict)
            or type(metadata.get("box_id")) is not int
            or metadata["box_id"] != box.pk
        ):
            continue
        transition = metadata.get("transition")
        if not isinstance(transition, str):
            continue
        if transition == "active->transferred":
            changed_at = None
            if audit.action == AuditLog.Action.TRANSFER and isinstance(
                metadata.get("changed_at"), str
            ):
                try:
                    changed_at = parse_datetime(metadata["changed_at"])
                except ValueError:
                    pass
                if changed_at is not None and changed_at.utcoffset() is None:
                    changed_at = None
            values = metadata.get("closed_location_ids", [])
            if (
                changed_at is not None
                and isinstance(values, list)
                and all(type(value) is int for value in values)
            ):
                closed = [
                    p
                    for p in by_period.values()
                    if p.pk in values
                    and p.ends_at == changed_at
                    and p.starts_at < changed_at
                    and not p.end_date_unknown
                ]
                if (
                    len(closed) == len(values)
                    and len(set(values)) == len(values)
                    and all(closure_claims[value] == 1 for value in values)
                    and len(closed) == 1
                ):
                    lifecycle_period_pairs.setdefault(closed[0].pk, []).append(
                        (audit.pk, changed_at)
                    )
            continue
        kind = {
            "active->inactive": "deactivation",
            "inactive->active": "reactivation",
            "transferred->active": "reactivation",
            "pending_review->active": "qualification",
            "pending_review->inactive": "qualification",
        }.get(transition)
        if kind is None:
            continue
        movement_id = metadata.get("movement_id")
        movement = by_movement.get(movement_id) if type(movement_id) is int else None
        expected_action = (
            AuditLog.Action.ARCHIVE
            if transition == "transferred->active"
            else AuditLog.Action.UPDATE
        )
        paired = bool(
            movement
            and movement.kind == kind
            and movement.user_id == audit.user_id
            and audit.action == expected_action
            and transition
            in ("inactive->active", "transferred->active", "pending_review->active")
            and movement_claims[movement.pk] == 1
            and movement.pk in recorded_movement_ids
            and movement.to_thermal_zone_id in zones
            and (
                movement.from_thermal_zone_id is None
                or movement.from_thermal_zone_id in zones
            )
        )
        closed = []
        changed_at = None
        if (
            kind == "deactivation"
            and audit.action == AuditLog.Action.UPDATE
            and isinstance(metadata.get("changed_at"), str)
        ):
            try:
                changed_at = parse_datetime(metadata["changed_at"])
            except ValueError:
                pass
            if changed_at is not None and changed_at.utcoffset() is None:
                changed_at = None
            values = metadata.get("closed_location_ids", [])
            if isinstance(values, list) and all(type(value) is int for value in values):
                closed = [
                    p
                    for p in by_period.values()
                    if p.pk in values
                    and changed_at is not None
                    and p.ends_at == changed_at
                    and p.starts_at < changed_at
                    and not p.end_date_unknown
                ]
                if (
                    len(closed) != len(values)
                    or len(set(values)) != len(values)
                    or any(closure_claims[value] != 1 for value in values)
                ):
                    closed = []
        if len(closed) == 1:
            lifecycle_period_pairs.setdefault(closed[0].pk, []).append(
                (audit.pk, changed_at)
            )
        date_from_audit = not paired and kind in ("reactivation", "qualification")
        at = movement.moved_at if paired else changed_at
        if date_from_audit:
            effective_at = (
                _aware_audit_datetime(metadata.get("changed_at"))
                if getattr(audit, "is_status_repair_overlay", False)
                else None
            )
            at = effective_at if effective_at is not None else audit.created_at
            date_from_audit = effective_at is None
        date_evidence = (
            {"lifecycle_date_source": "audit_recorded_at"} if date_from_audit else {}
        )
        if (
            kind == "deactivation"
            and (day := repaired_last_tracked_on(audit)) is not None
        ):
            date_evidence["last_tracked_on"] = day.isoformat()
        events.append(
            event(
                f"lifecycle:{audit.pk}",
                kind,
                occurred_at=at,
                origin=closed[0].thermal_zone_id if len(closed) == 1 else None,
                destination=movement.to_thermal_zone_id if paired else None,
                actor=audit.user,
                provenance="lifecycle_audit",
                evidence={
                    "audit_id": audit.pk,
                    "transition": transition,
                    "recorded_at": audit.created_at.isoformat(),
                    "claimed_movement_id": movement_id
                    if type(movement_id) is int
                    else None,
                    **date_evidence,
                    "paired_movement_id": movement.pk if paired else None,
                    "lifecycle_pairing_reliable": paired,
                    "closed_location_ids": [p.pk for p in closed],
                    "period_pairing_reliable": len(closed) == 1,
                    "inactive_pairing_reliable": False,
                    "inactive_interval": None,
                },
                status="paired" if paired else "recorded",
            )
        )

    # An insertion splitting the last period, or a removal merging it into the
    # period before, hands the audited deactivation end to the period it names.
    endpoint_keys = {
        "box_movement_inserted": ("destination_location_id", "destination_period"),
        REMOVAL_EVENT: ("retained_location_id", "retained_period"),
    }
    for receipt in endpoint_receipts:
        metadata = receipt.metadata
        period_key, snapshot_key = endpoint_keys[metadata["event"]]
        if (
            type(metadata.get("deactivation_audit_id")) is not int
            or type(metadata.get(period_key)) is not int
            or metadata.get("box_id") != box.pk
        ):
            continue
        deactivation_id = metadata["deactivation_audit_id"]
        destination_id = metadata[period_key]
        deactivation = next(
            (audit for audit in audits if audit.pk == deactivation_id), None
        )
        period = by_period.get(destination_id)
        if (
            deactivation is None
            or period is None
            or period.ends_at is None
            or period.end_date_unknown
            or not any(
                row["evidence"].get("audit_id") == deactivation_id
                and row["evidence"].get("transition") == "active->inactive"
                for row in events
            )
            or not isinstance(metadata.get(snapshot_key), dict)
            or metadata[snapshot_key].get("ends_at") != period.ends_at.isoformat()
        ):
            continue
        lifecycle_period_pairs.setdefault(period.pk, []).append(
            (deactivation_id, period.ends_at)
        )

    _pair_inactive_intervals(
        box=box,
        events=events,
        audits=audits,
        periods=periods,
        by_period=by_period,
        movements=movements,
        measurements=measurements,
        historical=historical,
    )
    return events, lifecycle_period_pairs


def _box_history(*, box, user):
    organization_id = box.organization_id
    zones = {
        zone.pk: {"id": zone.pk, "name": zone.name}
        for zone in ThermalZone.objects.filter(organization_id=organization_id)
    }
    member_ids = set(
        OrganizationMembership.objects.filter(
            organization_id=organization_id
        ).values_list("user_id", flat=True)
    )
    periods = list(box.locations.order_by("starts_at", "pk"))
    by_period = {p.pk: p for p in periods if p.thermal_zone_id in zones}
    movements = list(
        box.movements.select_related(
            "from_thermal_zone", "to_thermal_zone", "user"
        ).order_by("moved_at", "pk")
    )
    by_movement = {m.pk: m for m in movements}
    codes = [code for code in (box.global_code, box.previous_global_code) if code]
    raw_audits = list(
        box_audits(
            organization_id=organization_id,
            box_ids=[box.pk],
            codes=codes,
            include_donation_lifecycle=True,
        )
        .select_related("user")
        .order_by("created_at", "pk")
    )
    effective_audits = effective_box_audits(raw_audits, box_id=box.pk)
    audits = without_intentionally_removed_references(effective_audits)
    # Receipt chains need every receipt: a removal's own departure change, and
    # the insertion receipts of a removed movement, still replay a survivor.
    recorded_movement_ids = _service_recorded_movement_ids(
        box=box,
        audits=effective_audits,
        by_movement=by_movement,
        zones=zones,
        codes=codes,
    )
    events = []
    writable = user.is_active and user_can_write_lab_data(user, box.organization)
    identity, event = _event_factory(zones=zones, member_ids=member_ids)

    for movement in movements:
        origin = by_period.get(movement.origin_location_id)
        destination = by_period.get(movement.destination_location_id)
        origin_matches = bool(
            origin
            and origin.ends_at == movement.moved_at
            and not origin.end_date_unknown
            and origin.thermal_zone_id == movement.from_thermal_zone_id
        )
        destination_matches = bool(
            destination
            and destination.starts_at == movement.moved_at
            and destination.thermal_zone_id == movement.to_thermal_zone_id
        )
        reliable = destination_matches and (
            movement.from_thermal_zone_id is None or origin_matches
        )
        year, week, _ = BoxMovement.week_start_for(movement.moved_at).isocalendar()
        from_zone = visible_zone(movement.from_thermal_zone, organization_id)
        to_zone = visible_zone(movement.to_thermal_zone, organization_id)
        events.append(
            event(
                f"movement:{movement.pk}",
                movement.kind,
                occurred_at=movement.moved_at,
                year=year,
                week=week,
                origin=from_zone.pk if from_zone else None,
                destination=to_zone.pk if to_zone else None,
                actor=movement.user,
                provenance="box_movement",
                evidence={
                    "revision": movement.revision,
                    "recorded_via_polypbase": movement.pk in recorded_movement_ids,
                    "origin_location_id": origin.pk if origin_matches else None,
                    "destination_location_id": destination.pk
                    if destination_matches
                    else None,
                    "period_pairing_reliable": reliable,
                    "has_origin_link": origin_matches,
                    "has_destination_link": destination_matches,
                },
                movement_id=movement.pk,
                can_correct=writable,
                notes=movement.notes,
            )
        )

    plan = _plan(
        organization_id=organization_id,
        box_ids=[box.pk],
        audit_rows=numeric_box_audit_values(audits),
    )
    candidates_by_id = {candidate["id"]: candidate for candidate in plan["candidates"]}
    for historical in box.historical_movements.select_related("accepted_by").order_by(
        "iso_year", "iso_week", "pk"
    ):
        candidate = candidates_by_id.get(historical.candidate_key)
        established = bool(
            candidate
            and candidate["reconciliation_status"] == "accepted"
            and not candidate["blockers"]
            and candidate["evidence"]["basis"] == PROVENANCE
        )
        events.append(
            event(
                f"historical:{historical.pk}",
                "historical_reconstruction",
                year=historical.iso_year if established else None,
                week=historical.iso_week if established else None,
                origin=historical.from_thermal_zone_id,
                destination=historical.to_thermal_zone_id,
                provenance=PROVENANCE
                if established
                else "unverified_week_reconstruction",
                evidence={
                    **historical.evidence,
                    "stored_iso_year": historical.iso_year,
                    "stored_iso_week": historical.iso_week,
                    "period_pairing_reliable": False,
                    "accepted_by": identity(historical.accepted_by),
                    "accepted_at": historical.accepted_at.isoformat(),
                },
                status="accepted" if established else "unresolved",
                notes=historical.notes,
            )
        )

    measurements = list(
        BiologicalMeasurement.objects.filter(
            Q(box_id=box.pk) | Q(environment_source_box_id=box.pk),
            box__organization_id=box.organization_id,
        )
    )
    # Unfiltered on purpose, as for the chart: the projection filters removed
    # references itself and needs the removal receipts that hand over an end.
    lifecycle_events, lifecycle_period_pairs = _lifecycle_events(
        box=box,
        audits=effective_audits,
        periods=periods,
        by_period=by_period,
        movements=movements,
        by_movement=by_movement,
        recorded_movement_ids=recorded_movement_ids,
        zones=zones,
        measurements=measurements,
        historical=list(box.historical_movements.all()),
        event=event,
    )
    events.extend(lifecycle_events)

    # Period boundaries are evidence, not additional physical moves. Keep them
    # even when paired; the consumer decides whether to collapse reliable pairs.
    for period in periods:
        if period.pk not in by_period:
            continue
        for side, at in (("start", period.starts_at), ("end", period.ends_at)):
            if side == "end" and at is None and not period.end_date_unknown:
                continue
            matches = [
                m
                for m in movements
                if (
                    m.destination_location_id == period.pk
                    if side == "start"
                    else m.origin_location_id == period.pk
                )
                and m.moved_at == at
                and (
                    m.to_thermal_zone_id if side == "start" else m.from_thermal_zone_id
                )
                == period.thermal_zone_id
            ]
            reliable = len(matches) == 1 and not (
                side == "end" and period.end_date_unknown
            )
            lifecycle_pairs = (
                lifecycle_period_pairs.get(period.pk, []) if side == "end" else []
            )
            lifecycle_reliable = (
                len(lifecycle_pairs) == 1 and lifecycle_pairs[0][1] == at
            )
            events.append(
                event(
                    f"location:{period.pk}:{side}",
                    "location_evidence",
                    occurred_at=at if reliable or lifecycle_reliable else None,
                    # Unproven legacy boundaries are not certified as weeks.
                    origin=period.thermal_zone_id if side == "end" else None,
                    destination=period.thermal_zone_id if side == "start" else None,
                    provenance="box_location",
                    evidence={
                        "location_id": period.pk,
                        "boundary": side,
                        "stored_boundary": at.isoformat() if at else None,
                        "end_date_unknown": period.end_date_unknown,
                        "paired_movement_id": matches[0].pk if reliable else None,
                        "paired_lifecycle_event_id": f"lifecycle:{lifecycle_pairs[0][0]}"
                        if lifecycle_reliable
                        else None,
                        "lifecycle_pairing_reliable": lifecycle_reliable,
                        "period_pairing_reliable": reliable or lifecycle_reliable,
                    },
                    status="paired" if reliable or lifecycle_reliable else "unresolved",
                    notes=period.notes,
                )
            )

    events.sort(key=_event_order, reverse=True)
    transitions = read_reconstructed_movements(
        organization_id=organization_id, box_ids=[box.pk]
    )
    for transition in transitions:
        linked = transition["representation"] or {}
        # Exact period identities, never zone names or nearby weeks.
        transition["planner_candidate_ids"] = [
            row["id"]
            for row in [*plan["candidates"], *plan["assessments"]]
            if linked.get("kind") == "location_periods"
            and row["evidence"].get("origin_location_id")
            == linked["origin_location_id"]
            and row["evidence"].get("destination_location_id")
            == linked["destination_location_id"]
        ]
    return {
        "events": events,
        "candidates": plan["candidates"],
        "assessments": plan["assessments"],
        "historical_transitions": transitions,
        "starting_location": project_starting_location(
            box=box, periods=periods, zones=zones
        ),
    }


def _aware_audit_datetime(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = parse_datetime(value)
    except ValueError:
        return None
    return parsed if parsed is not None and parsed.utcoffset() is not None else None


def _audit_movement_state(values, *, kind, zones):
    """Compare stable identities, not historical zone display names."""
    if not isinstance(values, dict):
        return None
    at = _aware_audit_datetime(values.get("moved_at"))
    origin, destination = values.get("from_thermal_zone"), values.get("to_thermal_zone")
    if (
        at is None
        or not isinstance(values.get("notes"), str)
        or not isinstance(destination, dict)
        or type(destination.get("id")) is not int
        or destination["id"] not in zones
    ):
        return None
    if origin is not None and (
        not isinstance(origin, dict)
        or type(origin.get("id")) is not int
        or origin["id"] not in zones
    ):
        return None
    if "from_thermal_zone" not in values:
        return None
    week = (
        BoxMovement.week_start_for(at).isoformat()
        if kind == BoxMovement.Kind.ORDINARY
        else None
    )
    if "iso_week_start" not in values or values["iso_week_start"] != week:
        return None
    return {
        "moved_at": at,
        "from_thermal_zone": origin["id"] if origin else None,
        "to_thermal_zone": destination["id"],
        "iso_week_start": week,
        "notes": values["notes"],
    }


def _original_movement_state(
    *, movement, original, corrections, insertion_changes, box, zones
):
    """Walk the complete revision chain back to its original receipt."""
    state = {
        "moved_at": movement.moved_at,
        "from_thermal_zone": movement.from_thermal_zone_id,
        "to_thermal_zone": movement.to_thermal_zone_id,
        "iso_week_start": movement.iso_week_start.isoformat()
        if movement.iso_week_start
        else None,
        "notes": movement.notes,
        "origin_location_id": movement.origin_location_id,
        "destination_location_id": movement.destination_location_id,
        "revision": movement.revision,
    }
    steps = {}
    for audit in corrections:
        metadata = audit.metadata
        revision = metadata.get("revision")
        if (
            type(metadata.get("box_id")) is not int
            or metadata["box_id"] != box.pk
            or metadata.get("movement_kind") != movement.kind
            or type(metadata.get("original_author_id")) is not int
            or metadata["original_author_id"] != movement.user_id
            or audit.user_id is None
            or _aware_audit_datetime(metadata.get("corrected_at")) is None
            or not isinstance(revision, dict)
            or type(revision.get("before")) is not int
            or type(revision.get("after")) is not int
            or revision["after"] != revision["before"] + 1
            or revision["after"] in steps
        ):
            return None
        before = _audit_movement_state(
            metadata.get("movement_before"), kind=movement.kind, zones=zones
        )
        after = _audit_movement_state(
            metadata.get("movement_after"), kind=movement.kind, zones=zones
        )
        fields = metadata.get("changed_fields")
        if (
            before is None
            or after is None
            or not isinstance(fields, list)
            or not fields
            or not all(isinstance(field, str) for field in fields)
            or len(set(fields)) != len(fields)
            or not set(fields) <= {"moved_at", "to_thermal_zone", "notes"}
        ):
            return None
        # The stored ISO week follows moved_at: a correction to another week
        # changes both, but records only the date it was asked to change.
        changed = {key for key in before if before[key] != after[key]} - {
            "iso_week_start"
        }
        if (
            changed != set(fields)
            or before["from_thermal_zone"] != after["from_thermal_zone"]
            or ("moved_at" in changed and movement.kind != BoxMovement.Kind.ORDINARY)
        ):
            return None
        steps[revision["after"]] = (
            "correction",
            revision["before"],
            before,
            after,
            audit,
        )
    for audit, change in insertion_changes:
        before, after = change.get("before"), change.get("after")
        if (
            not isinstance(before, dict)
            or not isinstance(after, dict)
            or type(before.get("revision")) is not int
            or after.get("revision") != before["revision"] + 1
            or after["revision"] in steps
        ):
            return None
        steps[after["revision"]] = (
            "insertion",
            before["revision"],
            before,
            after,
            audit,
        )

    # A status repair converts a reactivation in place at revision 1. Its
    # replacement receipt is the new baseline, not a missing correction step.
    baseline = 0
    if getattr(original, "is_status_repair_overlay", False):
        revision = original.metadata.get("revision")
        if type(revision) is not int or revision != 1:
            return None
        baseline = revision
    if movement.revision < baseline or set(steps) != set(
        range(baseline + 1, movement.revision + 1)
    ):
        return None
    while state["revision"] > baseline:
        step = steps.get(state["revision"])
        if step is None:
            return None
        kind, before_revision, before, after, audit = step
        if before_revision != state["revision"] - 1:
            return None
        if kind == "correction":
            if any(state[key] != after[key] for key in after):
                return None
            state.update(before)
            state["revision"] = before_revision
        else:
            if any(
                state[key] != after[field]
                for key, field in (
                    ("from_thermal_zone", "from_thermal_zone_id"),
                    ("origin_location_id", "origin_location_id"),
                    ("destination_location_id", "destination_location_id"),
                    ("revision", "revision"),
                )
            ):
                return None
            state["from_thermal_zone"] = before.get("from_thermal_zone_id")
            state["origin_location_id"] = before.get("origin_location_id")
            state["destination_location_id"] = before.get("destination_location_id")
            state["revision"] = before_revision
        if (audit.created_at, audit.pk) <= (original.created_at, original.pk):
            return None
    return state


def _service_recorded_movement_ids(*, box, audits, by_movement, zones, codes):
    """Match original, correction, and insertion receipts using loaded audits."""
    originals, corrections, insertions = {}, {}, {}
    for audit in audits:
        metadata = audit.metadata
        if audit.organization_id != box.organization_id or not isinstance(
            metadata, dict
        ):
            continue
        if (
            audit.object_type == "box_donation_proposal"
            and audit.action == AuditLog.Action.ARCHIVE
            and metadata.get("transition") == "transferred->active"
            and type(metadata.get("box_id")) is int
            and metadata["box_id"] == box.pk
        ):
            movement_id = metadata.get("movement_id")
            if type(movement_id) is int and movement_id in by_movement:
                originals.setdefault(movement_id, []).append(audit)
            continue
        if audit.object_type != "box" or audit.action != AuditLog.Action.UPDATE:
            continue
        if "box_id" in metadata:
            if type(metadata["box_id"]) is not int or metadata["box_id"] != box.pk:
                continue
        elif audit.object_id not in codes:
            continue
        movement_id = metadata.get("movement_id")
        if type(movement_id) is not int or movement_id not in by_movement:
            continue
        if metadata.get("event") == "box_movement_correction":
            corrections.setdefault(movement_id, []).append(audit)
        elif metadata.get("event") == "box_movement_inserted":
            insertions.setdefault(movement_id, []).append(audit)
        elif metadata.get("event") is None and metadata.get("transition") is None:
            originals.setdefault(movement_id, []).append(audit)
    inserted_receipts = {}
    for audit in audits:
        metadata = audit.metadata
        if (
            isinstance(metadata, dict)
            and metadata.get("event") == "box_movement_inserted"
            and audit.organization_id == box.organization_id
            and audit.object_type == "box"
            and audit.action == AuditLog.Action.UPDATE
        ):
            change = metadata.get("next_departure_change")
            if isinstance(change, dict) and type(change.get("movement_id")) is int:
                inserted_receipts.setdefault(change["movement_id"], []).append(
                    (audit, change)
                )
    for audit, change in status_departure_changes(audits, box=box):
        inserted_receipts.setdefault(change["movement_id"], []).append((audit, change))
    for audit, change in removal_departure_changes(audits, box=box):
        inserted_receipts.setdefault(change["movement_id"], []).append((audit, change))
    recorded = set()
    for movement_id, receipts in originals.items():
        movement = by_movement[movement_id]
        if (
            len(receipts) != 1
            or movement.box_id != box.pk
            or movement.user_id is None
            or movement.user_id != receipts[0].user_id
            or movement.to_thermal_zone_id not in zones
            or (
                movement.from_thermal_zone_id is not None
                and movement.from_thermal_zone_id not in zones
            )
        ):
            continue
        departure_changes = inserted_receipts.get(movement_id, [])
        state = _original_movement_state(
            movement=movement,
            original=receipts[0],
            corrections=corrections.get(movement_id, []),
            insertion_changes=departure_changes,
            box=box,
            zones=zones,
        )
        if state is None:
            continue
        metadata = receipts[0].metadata
        original_from_zone = state["from_thermal_zone"]
        original_origin_id = state["origin_location_id"]
        # Legacy receipts lack kind and period IDs, but still prove these exact facts.
        if any(
            key not in metadata
            or type(metadata[key]) is not type(value)
            or metadata[key] != value
            for key, value in (
                ("from_thermal_zone_id", original_from_zone),
                ("to_thermal_zone_id", state["to_thermal_zone"]),
            )
        ):
            continue
        if "note" in metadata and metadata["note"] != state["notes"]:
            continue
        expected = {
            "movement_kind": movement.kind,
            "iso_week_start": state["iso_week_start"],
            "origin_location_id": original_origin_id,
            "destination_location_id": state["destination_location_id"],
        }
        if any(
            key in metadata
            and (type(metadata[key]) is not type(value) or metadata[key] != value)
            for key, value in expected.items()
        ):
            continue
        if _aware_audit_datetime(metadata.get("moved_at")) == state["moved_at"]:
            recorded.add(movement_id)
    for movement_id, receipts in insertions.items():
        if len(receipts) != 1:
            continue
        movement = by_movement[movement_id]
        if movement.box_id != box.pk or movement.user_id != receipts[0].user_id:
            continue
        # Replay later corrections and departure changes back to the receipt.
        state = _original_movement_state(
            movement=movement,
            original=receipts[0],
            corrections=corrections.get(movement_id, []),
            insertion_changes=inserted_receipts.get(movement_id, []),
            box=box,
            zones=zones,
        )
        if state is None:
            continue
        metadata = receipts[0].metadata
        expected = {
            "movement_kind": movement.kind,
            "iso_week_start": state["iso_week_start"],
            "origin_location_id": state["origin_location_id"],
            "destination_location_id": state["destination_location_id"],
            "from_thermal_zone_id": state["from_thermal_zone"],
            "to_thermal_zone_id": state["to_thermal_zone"],
            "note": state["notes"],
        }
        if (
            all(metadata.get(key) == value for key, value in expected.items())
            and _aware_audit_datetime(metadata.get("moved_at")) == state["moved_at"]
        ):
            recorded.add(movement_id)
    return recorded


def _measurement_overlap_possible(measurements, start, end):
    """Observation days/weeks are uncertainty intervals, never midnight samples."""
    for measurement in measurements:
        if (
            measurement.temporal_precision
            == BiologicalMeasurement.TemporalPrecision.EXACT_DATE
        ):
            first = measurement.measured_on
            days = 1
        elif (
            measurement.temporal_precision
            == BiologicalMeasurement.TemporalPrecision.LEGACY_UNVERIFIED
        ):
            first = measurement.week_start
            days = 7
        else:
            return True
        try:
            lower = datetime.combine(first, time.min, tzinfo=MOVEMENT_WEEK_TIME_ZONE)
            upper = lower + timedelta(days=days)
        except (ValueError, OverflowError):
            return True
        if lower <= end and upper > start:
            return True
    return False


def _is_planned_weekday_only_audit(audit, *, box):
    """Match exactly the audit set_box_planned_weekday writes, and nothing broader."""
    metadata = audit.metadata
    return (
        audit.action == AuditLog.Action.UPDATE
        and isinstance(metadata, dict)
        and set(metadata) == {"event", "box_id", "modifications"}
        and metadata["event"] == "box_planned_weekday_updated"
        and type(metadata["box_id"]) is int
        and metadata["box_id"] == box.pk
        and isinstance(metadata["modifications"], dict)
        and set(metadata["modifications"]) == {"planned_weekday"}
    )


def _pair_inactive_intervals(
    *, box, events, audits, periods, by_period, movements, measurements, historical
):
    """Pair only proven recorded inactive gaps, not short active location periods."""
    lifecycle = [
        audit
        for audit in audits
        if isinstance(audit.metadata, dict) and "transition" in audit.metadata
    ]
    lifecycle_events = {
        event["evidence"]["audit_id"]: event
        for event in events
        if event["provenance"] == "lifecycle_audit"
    }
    by_movement = {movement.pk: movement for movement in movements}

    def state(audit, field, status, zone_id):
        value = audit.metadata.get(field)
        return (
            isinstance(value, dict)
            and value.get("status") == status
            and "thermal_zone_id" in value
            and type(value["thermal_zone_id"]) is type(zone_id)
            and value["thermal_zone_id"] == zone_id
        )

    for deactivation, reactivation in zip(lifecycle, lifecycle[1:]):
        stopped = lifecycle_events.get(deactivation.pk)
        resumed = lifecycle_events.get(reactivation.pk)
        if (
            not stopped
            or not resumed
            or stopped["kind"] != "deactivation"
            or resumed["kind"] != "reactivation"
        ):
            continue
        if (
            deactivation.action != AuditLog.Action.UPDATE
            or reactivation.action != AuditLog.Action.UPDATE
            or stopped["temporal_precision"] != "exact"
            or not stopped["evidence"]["period_pairing_reliable"]
            or not resumed["evidence"]["lifecycle_pairing_reliable"]
        ):
            continue
        closed_ids = deactivation.metadata.get("closed_location_ids")
        if (
            not isinstance(closed_ids, list)
            or len(closed_ids) != 1
            or type(closed_ids[0]) is not int
        ):
            continue
        if stopped["evidence"]["closed_location_ids"] != closed_ids:
            continue
        previous = by_period.get(closed_ids[0])
        movement = by_movement.get(resumed["evidence"]["paired_movement_id"])
        following = (
            by_period.get(movement.destination_location_id) if movement else None
        )
        if not previous or not following or not movement:
            continue
        start, end = previous.ends_at, movement.moved_at
        if (
            start is None
            or previous.end_date_unknown
            or previous.starts_at >= start
            or end <= start
            or following.starts_at != end
            or following.end_date_unknown
            or (following.ends_at is not None and following.ends_at <= end)
            or following.thermal_zone_id != movement.to_thermal_zone_id
            or movement.from_thermal_zone_id is not None
            or movement.origin_location_id is not None
            or reactivation.metadata.get("legacy_closed_location_ids") != []
        ):
            continue
        if not (start <= deactivation.created_at < end <= reactivation.created_at):
            continue
        if not (
            state(deactivation, "before", "active", previous.thermal_zone_id)
            and state(deactivation, "after", "inactive", None)
            and state(reactivation, "before", "inactive", None)
            and state(reactivation, "after", "active", following.thermal_zone_id)
        ):
            continue
        # A second audit claiming either endpoint makes the association ambiguous.
        closures = [
            audit
            for audit in lifecycle
            if isinstance(audit.metadata.get("closed_location_ids"), list)
            and previous.pk in audit.metadata["closed_location_ids"]
        ]
        openings = [
            audit
            for audit in lifecycle
            if audit.metadata.get("movement_id") == movement.pk
        ]
        if len(closures) != 1 or len(openings) != 1:
            continue
        if any(
            other.pk != movement.pk and start <= other.moved_at <= end
            for other in movements
        ):
            continue
        if any(
            period.pk not in (previous.pk, following.pk)
            and period.starts_at < end
            and (period.ends_at is None or period.ends_at > start)
            for period in periods
        ):
            continue
        # Exact-ID reactivation's own movement audit is part of that same action,
        # and a weekday-only planning edit changes neither status nor location.
        # Every other intervening scoped audit remains a conservative barrier.
        between = [
            audit
            for audit in audits
            if (deactivation.created_at, deactivation.pk)
            < (audit.created_at, audit.pk)
            < (reactivation.created_at, reactivation.pk)
            and not _is_planned_weekday_only_audit(audit, box=box)
        ]
        if any(
            not (
                isinstance(audit.metadata, dict)
                and audit.action == AuditLog.Action.UPDATE
                and audit.user_id == reactivation.user_id
                and audit.metadata.get("movement_id") == movement.pk
                and audit.metadata.get("movement_kind") == "reactivation"
                and audit.metadata.get("destination_location_id") == following.pk
                and "transition" not in audit.metadata
            )
            for audit in between
        ):
            continue
        historical_overlap = False
        for reconstruction in historical:
            try:
                first = datetime.fromisocalendar(
                    reconstruction.iso_year, reconstruction.iso_week, 1
                ).replace(tzinfo=MOVEMENT_WEEK_TIME_ZONE)
                last = first + timedelta(days=7)
            except (ValueError, OverflowError):
                historical_overlap = True
                break
            if first <= end and last > start:
                historical_overlap = True
                break
        if historical_overlap:
            continue
        overlap = _measurement_overlap_possible(measurements, start, end)
        duration = (end - start).total_seconds()
        interval = {
            "deactivation_event_id": stopped["id"],
            "reactivation_event_id": resumed["id"],
            "previous_location_id": previous.pk,
            "next_location_id": following.pk,
            "reactivation_movement_id": movement.pk,
            "starts_at": start.isoformat(),
            "ends_at": end.isoformat(),
            "duration_seconds": duration,
            "measurement_overlap_possible": overlap,
            "masking_eligible": duration < 86400 and not overlap,
        }
        for event in (stopped, resumed):
            event["evidence"]["inactive_pairing_reliable"] = True
            event["evidence"]["inactive_interval"] = interval.copy()
