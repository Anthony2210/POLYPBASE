from calendar import monthrange
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from decimal import Decimal

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import DatabaseError, IntegrityError, connection, transaction
from django.db.models import (
    Case,
    CharField,
    Count,
    DateField,
    Exists,
    F,
    Max,
    Min,
    OuterRef,
    Prefetch,
    Q,
    Subquery,
    Sum,
    Value,
    When,
)
from django.db.models.functions import Coalesce, ExtractYear, TruncDate, TruncWeek
from django.http import Http404
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.decorators import method_decorator
from django.views.decorators.cache import never_cache
from rest_framework import generics, status
from rest_framework.exceptions import APIException, NotFound, PermissionDenied
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.pagination import LimitOffsetPagination
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import (
    get_active_admin_organization_ids,
    get_active_organization_from_request,
    get_active_organization_ids,
    get_authorized_organization_ids,
    get_required_active_organization_from_request,
    user_can_administer_organization,
    user_can_write_lab_data,
)
from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action
from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    Probe,
    ProbeLocationAssignment,
    SalinityMeasurement,
)
from apps.measurements.probe_linking import create_initial_probe_assignment
from apps.measurements.probe_readings import zone_probe_monitoring
from apps.measurements.thermal_control import with_latest_probe_observations
from apps.measurements.thermal_monitoring import zones_thermal_monitoring_batch
from apps.measurements.services import (
    MeasurementNotFound,
    MeasurementWeekConflict,
    MeasurementWriteError,
    MeasurementWriteForbidden,
    MeasurementWriteInvalid,
    _changed_values,
    _json_value,
    # The historical importer still uses these compatibility aliases.
    _measurement_audit_values as _measurement_audit_values,
    _record_measurement_audit as _record_measurement_audit,
    _validate_measurement_create_permission,
    _validated_measurement_data,
    correct_biological_measurement,
    create_biological_measurement,
)
from apps.organizations.calendar import institution_today, institution_zone
from apps.organizations.models import Organization
from apps.organizations.serializers import OrganizationSummarySerializer

from .location_deletion import (
    ThermalZoneChanged,
    ThermalZoneDeletionForbidden,
    ThermalZoneInUse,
    delete_unused_thermal_zone,
    thermal_zone_usage_reasons,
)
from .box_history import box_chart_lifecycle_events
from .box_inventory_ordering import (
    inventory_latest_locations,
    inventory_latest_measurements,
    order_box_inventory,
    parse_inventory_ordering,
)
from .historical_location_transitions import merge_zone_history
from .reconstructed_movement_reader import (
    read_reconstructed_movements_by_box,
    read_zone_history_rows,
)
from .read_only_snapshot import read_only_snapshot
from .label_printing import box_label_strain_names
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLabelPrintState,
    BoxLineage,
    BoxLocalIdAlias,
    BoxLocation,
    BoxMovement,
    LocationBlock,
    ThermalZone,
)
from .serializers import (
    BOX_INVENTORY_BATCH_MAX_ITEMS,
    HISTORICAL_BOX_IMPORT_DATE,
    AuditLogAccessSerializer,
    BiologicalMeasurementSerializer,
    BoxActivateSerializer,
    BoxBatchQualifySerializer,
    BoxBulkPlannedWeekdaySerializer,
    BoxDeactivateSerializer,
    BoxDetailSerializer,
    BoxInitialLocationSerializer,
    BoxInventorySerializer,
    BoxLabelSerializer,
    BoxLocationSerializer,
    BoxMoveCreateSerializer,
    BoxMovementSerializer,
    BoxPlannedWeekdaySerializer,
    BoxQualifySerializer,
    BoxTemperatureHistoryQuerySerializer,
    ManualSalinityCreateSerializer,
    ManualSalinityUpdateSerializer,
    ManualTemperatureCreateSerializer,
    ProbeCreateSerializer,
    SalinityMeasurementSerializer,
    ScopedBoxDetailSerializer,
    ScopedBoxListSerializer,
    SubcultureCodePreviewQuerySerializer,
    SubcultureCreateSerializer,
    SubcultureEventSerializer,
    with_observer_photo_urls,
    THERMAL_ZONE_DUPLICATE_NAME_MESSAGE,
    LOCATION_BLOCK_DUPLICATE_NAME_MESSAGE,
    LocationBlockLocationsSerializer,
    LocationBlockSerializer,
    ThermalZoneCreateSerializer,
    ThermalZoneMovementEventSerializer,
    ThermalZoneMovementHistoryQuerySerializer,
    ThermalZoneSerializer,
    salinity_editable_until,
)
from .identity_resolution import (
    box_local_id_search_ids,
    resolve_box_global_id,
    resolve_box_identity,
    resolve_box_local_id,
)
from .overview_temperature import overview_chart_temperatures
from .family_charts import (
    FAMILY_CHART_BATCH_SIZE,
    FamilyChartBoxesError,
    build_family_charts,
)
from .temperature_history import (
    box_historical_temperature_queryset,
    box_temperature_queryset,
    has_merged_identity,
    historical_temperature_history_points,
    overview_temperature_stays,
    temperature_history_point,
    temperature_support_periods,
)
from .record_period_temperature import (
    annotate_record_period_temperatures,
    canonical_record_days,
    page_record_period_payloads,
)
from .temperature_setpoints import box_setpoint_weeks
from .transferred_boxes import BOX_TRANSFERRED, BoxTransferredError
from .box_codes import lock_local_id_registry, preview_box_codes
from .box_identity import box_strain_display_names
from .automatic_box_creation import (
    automatic_box_strain_options,
    cancel_automatic_box_intent,
    create_automatic_box,
    execute_automatic_box_intent,
    register_automatic_box_intent,
    inspect_automatic_box_request,
    resolve_automatic_box_request,
    stable_field_error_code,
)
from .polyp_state import (
    current_state_prefetches,
    current_polyp_total,
    resolve_current_polyp_state,
)
from .movement_corrections import (
    BoxMovementConflict,
    BoxMovementForbidden,
    BoxMovementInvalid,
    BoxMovementNotFound,
    correct_box_movement,
)
from .movement_insertions import insert_box_movement
from .services import (
    BoxMovementWeekConflict,
    SubcultureInvalid,
    SubcultureStateChanged,
    StaleBoxLocationError,
    assign_unlocated_active_box,
    build_lineage_graph,
    create_subculture,
    deactivate_box,
    move_box_to_thermal_zone,
    qualify_pending_box,
    reactivate_box,
    set_box_planned_weekday,
    set_boxes_planned_weekday,
)
from .weekly_planning import overview_weekly_status, weekly_record_annotations
from .zone_visibility import visible_zone


def _thermal_zone_audit_values(zone):
    return {
        "nom": zone.name,
        "type": zone.zone_type,
        "temperature_consigne": _json_value(zone.target_temperature_c),
        "capacite": zone.capacity,
        "salinite_psu": _json_value(zone.salinity_psu),
        "active": zone.is_active,
    }


def _salinity_measurement_audit_values(measurement):
    return {
        "date": _json_value(measurement.measured_on),
        "salinite_psu": _json_value(measurement.salinity_psu),
        "note": measurement.notes,
    }


def _recorded_movements():
    return BoxMovement.objects.select_related(
        "from_thermal_zone", "to_thermal_zone", "user"
    ).order_by("-moved_at", "-pk")


def box_queryset_for_user(user, organization_ids=None, *, include_merged=False):
    """Return boxes with serializer data; only None selects the user's default scope."""
    if organization_ids is None:
        organization_ids = get_authorized_organization_ids(user)
    queryset = Box.objects.all()
    if not include_merged:
        queryset = queryset.filter(merged_into__isnull=True)
    return (
        queryset.select_related(
            "organization",
            "strain",
            "strain__species",
            "strain__origin",
            "origin",
            "thermal_zone",
        )
        .prefetch_related(
            *current_state_prefetches(),
            Prefetch(
                "biological_measurements",
                queryset=BiologicalMeasurement.objects.canonical()
                .select_related("user", "original_observer", "imported_by")
                .order_by("-week_start", "-created_at", "-pk"),
            ),
            Prefetch(
                "parent_lineages",
                queryset=BoxLineage.objects.filter(
                    parent_box__organization_id__in=organization_ids,
                ).select_related(
                    "parent_box",
                    "parent_box__strain",
                    "parent_box__strain__species",
                    "parent_box__thermal_zone",
                    "subculture_event",
                    "subculture_event__user",
                ),
            ),
            Prefetch(
                "child_lineages",
                queryset=BoxLineage.objects.filter(
                    child_box__organization_id__in=organization_ids,
                ).select_related(
                    "child_box",
                    "child_box__strain",
                    "child_box__strain__species",
                    "child_box__thermal_zone",
                    "subculture_event",
                    "subculture_event__user",
                ),
            ),
            Prefetch(
                "locations",
                queryset=BoxLocation.objects.filter(
                    thermal_zone__organization_id__in=organization_ids,
                )
                .select_related("thermal_zone")
                .order_by("-starts_at"),
            ),
            Prefetch(
                "movements",
                queryset=_recorded_movements(),
            ),
            Prefetch(
                "local_id_aliases",
                queryset=BoxLocalIdAlias.objects.filter(
                    box__organization_id__in=organization_ids,
                ).order_by("pk"),
                to_attr="list_local_id_aliases",
            ),
            "tags",
        )
        .filter(organization_id__in=organization_ids)
    )


def box_list_queryset_for_user(user, organization_ids=None):
    """Lightweight queryset for the box list.

    Only the latest measurement object and date bounds are needed, so avoid the heavy
    detail prefetches (full history, lineages, movements, locations, tags).
    Sliced prefetches select one measurement per box using a window query on
    PostgreSQL and SQLite, without a latest-ID lookup for every historical row.
    """
    if organization_ids is None:
        organization_ids = get_authorized_organization_ids(user)

    latest_measurements = (
        BiologicalMeasurement.objects.canonical()
        .select_related("user", "original_observer", "imported_by")
        .order_by("-week_start", "-created_at", "-pk")[:1]
    )

    measurement_dates = (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id=OuterRef("pk"))
        .order_by()
        .values("box_id")
        .annotate(first=Min("measured_on"), last=Max("measured_on"))
    )
    latest_salinity = Subquery(
        BiologicalMeasurement.objects.canonical()
        .filter(box_id=OuterRef("pk"), salinity_psu__isnull=False)
        .order_by("-week_start", "-created_at", "-pk")
        .values("salinity_psu")[:1]
    )
    current_location_started_at = Subquery(
        BoxLocation.objects.filter(
            box_id=OuterRef("pk"),
            thermal_zone_id=OuterRef("thermal_zone_id"),
            thermal_zone__organization_id__in=organization_ids,
            ends_at__isnull=True,
            end_date_unknown=False,
        )
        .order_by("-starts_at", "-id")
        .values("starts_at")[:1]
    )

    return (
        Box.objects.select_related(
            "organization",
            "strain",
            "strain__species",
            "strain__origin",
            "origin",
            "thermal_zone",
        )
        .annotate(
            latest_salinity_annotation=latest_salinity,
            current_location_started_at_annotation=current_location_started_at,
            first_measurement_on_annotation=Subquery(measurement_dates.values("first")),
            last_measurement_on_annotation=Subquery(measurement_dates.values("last")),
        )
        .prefetch_related(
            *current_state_prefetches(),
            Prefetch(
                "biological_measurements",
                queryset=latest_measurements,
                to_attr="list_latest_measurements",
            ),
            Prefetch(
                "local_id_aliases",
                queryset=BoxLocalIdAlias.objects.filter(
                    box__organization_id__in=organization_ids,
                ).order_by("pk"),
                to_attr="list_local_id_aliases",
            ),
        )
        .filter(organization_id__in=organization_ids, merged_into__isnull=True)
    )


def box_inventory_queryset_for_user(user, organization_ids=None):
    """Minimal queryset for the paginated administration inventory."""
    if organization_ids is None:
        organization_ids = get_authorized_organization_ids(user)

    first_measurement_on = Subquery(
        BiologicalMeasurement.objects.canonical()
        .filter(box_id=OuterRef("pk"))
        .order_by("measured_on")
        .values("measured_on")[:1]
    )

    has_biological_measurement = Exists(
        BiologicalMeasurement.objects.canonical().filter(box_id=OuterRef("pk"))
    )
    latest_measurement_on = Subquery(
        inventory_latest_measurements()
        .filter(box_id=OuterRef("pk"))
        .values("measured_on")[:1],
        output_field=DateField(),
    )

    # PERF: Sliced prefetches use a per-box window query instead of re-running
    # a correlated latest-ID subquery for every historical row on the page.
    latest_measurements = inventory_latest_measurements().select_related(
        "user",
        "original_observer",
        "imported_by",
    )[:1]
    latest_locations = inventory_latest_locations(
        F("box__organization_id"),
    ).select_related("thermal_zone")[:1]

    return (
        Box.objects.select_related(
            "strain",
            "strain__species",
            "thermal_zone",
        )
        .annotate(
            inventory_created_on_annotation=Case(
                When(
                    created_on=HISTORICAL_BOX_IMPORT_DATE,
                    then=Coalesce(first_measurement_on, F("created_on")),
                ),
                default=F("created_on"),
                output_field=DateField(),
            ),
            has_biological_measurement_annotation=has_biological_measurement,
        )
        .alias(
            latest_measurement_on_annotation=latest_measurement_on,
            inventory_created_year_annotation=ExtractYear(
                "inventory_created_on_annotation",
            ),
        )
        .prefetch_related(
            *current_state_prefetches(),
            Prefetch(
                "biological_measurements",
                queryset=latest_measurements,
                to_attr="list_latest_measurements",
            ),
            Prefetch(
                "locations",
                queryset=latest_locations,
                to_attr="inventory_last_locations",
            ),
        )
        .filter(organization_id__in=organization_ids, merged_into__isnull=True)
    )


def thermal_zone_summary_queryset(queryset, *, include_box_codes=False):
    """Attach only the latest readings needed by the zone summary serializer."""

    now = timezone.now()
    box_fields = ["thermal_zone", "organization", "polyp_state_revision"]
    if include_box_codes:
        box_fields.extend(["global_code", "local_code", "merged_into_id"])
    # Explicit lookups avoid Django re-traversing the original reverse one-to-one
    # after the nested prefetch has already stored it under a different attribute.
    state_prefetches = [
        Prefetch(
            f"current_state_boxes__{prefetch.prefetch_through}",
            queryset=prefetch.queryset,
            to_attr=prefetch.to_attr,
        )
        for prefetch in current_state_prefetches()
    ]
    return queryset.select_related("organization").prefetch_related(
        Prefetch(
            "boxes",
            queryset=Box.objects.filter(
                status=Box.Status.ACTIVE,
                organization_id=F("thermal_zone__organization_id"),
            )
            .only(*box_fields)
            .order_by(),
            to_attr="current_state_boxes",
        ),
        *state_prefetches,
        Prefetch(
            "daily_temperatures",
            queryset=DailyTemperature.objects.order_by("-date", "-id")[:1],
            to_attr="latest_daily_temperatures",
        ),
        Prefetch(
            "salinity_measurements",
            queryset=SalinityMeasurement.objects.order_by("-measured_on", "-id")[:1],
            to_attr="latest_salinity_measurements",
        ),
        Prefetch(
            "probes",
            queryset=Probe.objects.filter(
                organization_id=F("thermal_zone__organization_id")
            ),
        ),
        Prefetch(
            "probe_assignments",
            queryset=ProbeLocationAssignment.objects.filter(
                probe__organization_id=F("thermal_zone__organization_id"),
                probe__is_active=True,
                valid_from__lte=now,
            )
            .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
            .prefetch_related(
                Prefetch(
                    "probe",
                    queryset=with_latest_probe_observations(
                        Probe.objects.filter(is_active=True)
                    ),
                )
            ),
            to_attr="active_probe_assignments",
        ),
    )


class HealthAPIView(APIView):
    """Small public endpoint used by deployments and infrastructure checks."""

    permission_classes = [AllowAny]

    def get(self, request):
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT 1")
                cursor.fetchone()
        except DatabaseError:
            return Response(
                {
                    "status": "unavailable",
                    "service": "polypbase",
                    "timestamp": timezone.now().isoformat(),
                },
                status=status.HTTP_503_SERVICE_UNAVAILABLE,
            )

        return Response(
            {
                "status": "ok",
                "service": "polypbase",
                "timestamp": timezone.now().isoformat(),
            }
        )


def _dashboard_environment_locations(entries, organization_ids):
    # The serializer already accepts a cache of serialized periods. Seed even
    # empty sources so they do not fall back to one query per source box.
    periods_by_box = {
        entry.visible_environment_source_box_id: []
        for entry in entries
        if entry.visible_environment_source_box_id is not None
    }
    if not periods_by_box:
        return {}

    locations = (
        BoxLocation.objects.filter(
            box_id__in=periods_by_box.keys(),
            box__organization_id__in=organization_ids,
            thermal_zone__organization_id=F("box__organization_id"),
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    )
    for location in locations:
        periods_by_box[location.box_id].append(location)
    return {
        box_id: BoxLocationSerializer(periods, many=True).data
        for box_id, periods in periods_by_box.items()
    }


class DashboardAPIView(APIView):
    """Return the first dashboard payload consumed by the React app."""

    def get(self, request):
        organization = get_active_organization_from_request(request)
        organizations = [organization] if organization is not None else []
        organization_ids = [org.pk for org in organizations]

        boxes = Box.objects.filter(
            organization_id__in=organization_ids, merged_into__isnull=True
        )
        box_totals = boxes.aggregate(
            boxes_total=Count("pk"),
            active_boxes=Count("pk", filter=Q(status=Box.Status.ACTIVE)),
            species_count=Count("strain__species", distinct=True),
        )
        measurements = BiologicalMeasurement.objects.canonical().filter(
            box__organization_id__in=organization_ids
        )
        access_candidates = (
            AuditLog.objects.filter(
                organization_id__in=organization_ids,
                user=request.user,
                action__in=[AuditLog.Action.SCAN, AuditLog.Action.VIEW],
                object_type="box",
            )
            .select_related("user")
            .order_by("-created_at", "-id")[:40]
        )
        recent_accesses = []
        accessed_box_codes = set()
        for access in access_candidates:
            if access.object_id in accessed_box_codes:
                continue
            recent_accesses.append(access)
            accessed_box_codes.add(access.object_id)
            if len(recent_accesses) == 8:
                break
        current_totals = current_polyp_total(
            boxes.filter(status=Box.Status.ACTIVE).prefetch_related(
                *current_state_prefetches()
            )
        )
        latest_entries = list(
            measurements.select_related(
                "box", "user", "original_observer", "imported_by"
            )
            .annotate(
                visible_environment_source_box_id=Case(
                    When(
                        environment_source_box__organization_id=F(
                            "box__organization_id"
                        ),
                        then=F("environment_source_box_id"),
                    )
                )
            )
            .order_by("-measured_on", "-created_at", "-id")[:8]
        )
        measurement_totals = measurements.aggregate(
            polyps=Sum("polyp_count"),
            ephyrae=Sum("ephyrae_count"),
            strobilae=Sum("strobila_count"),
            strobila_known=Count("strobila_count"),
            measurement_rows=Count("id"),
        )
        # NULL strobilae mean "not measured": never report them as a zero total.
        strobilae_total = (
            None
            if measurement_totals["measurement_rows"]
            and not measurement_totals["strobila_known"]
            else measurement_totals["strobilae"] or 0
        )

        return Response(
            {
                "organizations": OrganizationSummarySerializer(
                    organizations, many=True
                ).data,
                "stats": {
                    **box_totals,
                    "thermal_zones": ThermalZone.objects.filter(
                        organization_id__in=organization_ids
                    ).count(),
                    "current_polyps": current_totals["polyp_count"],
                    "current_polyps_unknown_box_count": current_totals[
                        "unknown_box_count"
                    ],
                    "measured_polyps": measurement_totals["polyps"] or 0,
                    "measured_ephyrae": measurement_totals["ephyrae"] or 0,
                    "measured_strobilae": strobilae_total,
                },
                "latest_entries": BiologicalMeasurementSerializer(
                    latest_entries,
                    many=True,
                    context={
                        "request": request,
                        "environment_locations_by_box": _dashboard_environment_locations(
                            latest_entries, organization_ids
                        ),
                    },
                ).data,
                "recent_accesses": AuditLogAccessSerializer(
                    recent_accesses, many=True
                ).data,
            }
        )


def _active_overview_boxes(organization_ids, today, tz, *, today_only=False):
    boxes = Box.objects.filter(
        organization_id__in=organization_ids,
        status=Box.Status.ACTIVE,
        merged_into__isnull=True,
    )
    annotations = weekly_record_annotations(today, tz)
    if today_only:
        return boxes.filter(planned_weekday=today.isoweekday()).annotate(
            recorded_current_week=annotations["recorded_current_week"]
        )
    return boxes.annotate(**annotations)


def _overview_planning_payload(
    *, organization_ids, today, tz, active_boxes, include_page_metadata=False
):
    boxes = active_boxes
    if include_page_metadata:
        measurement_dates = BiologicalMeasurement.objects.canonical().filter(
            box_id=OuterRef("pk")
        )
        earliest_measurement = (
            measurement_dates.order_by()
            .values("box_id")
            .annotate(earliest=Min("measured_on"))
            .values("earliest")[:1]
        )
        latest_measurement = (
            measurement_dates.order_by()
            .values("box_id")
            .annotate(latest=Max("measured_on"))
            .values("latest")[:1]
        )
        boxes = boxes.select_related("strain__species", "thermal_zone").annotate(
            earliest_biological_measurement_on=Subquery(earliest_measurement),
            latest_biological_measurement_on=Subquery(latest_measurement),
        )
        boxes = boxes.only(
            "global_code",
            "organization_id",
            "strain__code",
            "strain__species__scientific_name",
            "thermal_zone__name",
            "thermal_zone__organization_id",
            "planned_weekday",
            "created_on",
            "entered_on",
        )
    else:
        boxes = boxes.only("planned_weekday", "created_on", "entered_on")
    boxes = list(boxes.order_by("pk"))
    per_box_status, planning = overview_weekly_status(
        boxes=boxes, organization_ids=organization_ids, today=today, tz=tz
    )
    results = []
    for box in boxes:
        result = {
            "id": box.pk,
            "planned_weekday": box.planned_weekday,
            **per_box_status[box.pk],
        }
        if include_page_metadata:
            zone = visible_zone(box.thermal_zone, box.organization_id)
            latest = box.latest_biological_measurement_on
            result.update(
                {
                    "global_code": box.global_code,
                    "species_id": box.strain.species_id,
                    "species_name": box.strain.species.scientific_name,
                    "strain_code": box.strain.code,
                    "thermal_zone": (
                        {"id": zone.id, "name": zone.name} if zone else None
                    ),
                    "earliest_biological_measurement_on": (
                        box.earliest_biological_measurement_on.isoformat()
                        if box.earliest_biological_measurement_on is not None
                        else None
                    ),
                    "latest_biological_measurement_on": (
                        latest.isoformat() if latest is not None else None
                    ),
                }
            )
        results.append(result)
    return {"planning": planning, "results": results}


def _overview_next_planned_day(*, today, organization_ids):
    counts_by_weekday = dict(
        Box.objects.filter(
            organization_id__in=organization_ids,
            status=Box.Status.ACTIVE,
            merged_into__isnull=True,
            planned_weekday__isnull=False,
        )
        .values("planned_weekday")
        .annotate(box_count=Count("pk"))
        .values_list("planned_weekday", "box_count")
    )
    if not counts_by_weekday:
        return None

    today_weekday = today.isoweekday()
    next_weekday = min(
        counts_by_weekday,
        key=lambda weekday: (weekday - today_weekday) % 7 or 7,
    )
    days_ahead = (next_weekday - today_weekday) % 7 or 7
    return {
        "date": (today + timedelta(days=days_ahead)).isoformat(),
        "count": counts_by_weekday[next_weekday],
    }


def _overview_today_payload(
    *,
    today,
    active_boxes,
    organization_ids,
    organization=None,
    include_thermal_monitoring=False,
):
    only_fields = [
        "local_code",
        "global_code",
        "organization_id",
        "thermal_zone__name",
        "thermal_zone__organization_id",
    ]
    if include_thermal_monitoring:
        only_fields.append("thermal_zone__target_temperature_c")
    boxes = (
        active_boxes.select_related("thermal_zone").only(*only_fields).order_by("pk")
    )
    results = []
    visible_zones = []
    for box in boxes:
        zone = visible_zone(box.thermal_zone, box.organization_id)
        if zone is not None:
            visible_zones.append(zone)
        results.append(
            {
                "id": box.pk,
                "local_code": box.local_code,
                "global_code": box.global_code,
                "thermal_zone": {"id": zone.pk, "name": zone.name} if zone else None,
                "status": "recorded" if box.recorded_current_week else "due_today",
            }
        )
    next_planned_day = (
        _overview_next_planned_day(today=today, organization_ids=organization_ids)
        if not results
        else None
    )
    payload = {
        "reference_date": today.isoformat(),
        "results": results,
        "next_planned_day": next_planned_day,
    }
    if include_thermal_monitoring:
        payload["thermal_monitoring"] = (
            zones_thermal_monitoring_batch(visible_zones, organization)
            if organization is not None
            else None
        )
    return payload


class OverviewActiveBoxesAPIView(APIView):
    """Return authorized active boxes and their Overview data projections."""

    chart_batch_size = 48
    # Cached historical zones accumulate across batches, unlike per-batch box IDs.
    chart_known_zone_limit = 256

    def get(self, request):
        months = self._get_months(request)
        complete_history = request.query_params.get("history") == "full"
        active_organization = get_active_organization_from_request(request)
        organization_ids = [active_organization.id] if active_organization else []
        institution_tz = institution_zone(active_organization)
        reference_date = institution_today(active_organization)
        today_only = request.query_params.get("today_only") == "1"
        chart_batch = request.query_params.get("chart_batch") == "1"
        temperature_format = request.query_params.get("temperature_format")
        raw_reference_date = request.query_params.get("reference_date")
        if chart_batch or (
            temperature_format == "shared_chart"
            and request.query_params.get("projection") == "charts"
            and raw_reference_date is not None
            and not today_only
            and request.query_params.get("planning_only") != "1"
        ):
            reference_date = self._get_chart_batch_reference_date(
                raw_reference_date or "", reference_date
            )
        history_start_date = _subtract_calendar_months(reference_date, months)
        if chart_batch:
            requested_box_ids = self._get_chart_batch_box_ids(request)
            active_boxes = Box.objects.filter(
                organization_id__in=organization_ids,
                status=Box.Status.ACTIVE,
                merged_into__isnull=True,
                pk__in=requested_box_ids,
            )
        else:
            active_boxes = _active_overview_boxes(
                organization_ids, reference_date, institution_tz, today_only=today_only
            )
        if today_only:
            include_thermal_monitoring = (
                request.query_params.get("include_thermal_monitoring") == "1"
            )
            organization = (
                Organization.objects.only(
                    "id",
                    "temperature_watch_threshold_c",
                    "temperature_out_threshold_c",
                )
                .filter(pk=organization_ids[0])
                .first()
                if include_thermal_monitoring and organization_ids
                else None
            )
            payload = _overview_today_payload(
                today=reference_date,
                active_boxes=active_boxes,
                organization_ids=organization_ids,
                organization=organization,
                include_thermal_monitoring=include_thermal_monitoring,
            )
            headers = (
                {"Cache-Control": "no-store"} if include_thermal_monitoring else None
            )
            return Response(payload, headers=headers)
        if request.query_params.get("planning_only") == "1":
            include_page_metadata = request.query_params.get("projection") == "page"
            planning_payload = _overview_planning_payload(
                organization_ids=organization_ids,
                today=reference_date,
                tz=institution_tz,
                active_boxes=active_boxes,
                include_page_metadata=include_page_metadata,
            )
            if not include_page_metadata:
                return Response(planning_payload)
            return Response(
                {
                    "months": months,
                    "history_start_date": history_start_date.isoformat(),
                    "history_end_date": reference_date.isoformat(),
                    "complete_history": complete_history,
                    **planning_payload,
                }
            )
        if chart_batch and request.query_params.get("projection") != "charts":
            raise DRFValidationError(
                {"projection": "Chart batches require projection=charts."}
            )
        # Keep shared stable for callers; the benchmark's single-request control
        # opts into the same chart metadata that batches already return.
        shared_temperatures = temperature_format in {"shared", "shared_chart"}
        chart_temperature_details = chart_batch or temperature_format == "shared_chart"
        chart_projection = request.query_params.get("projection") == "charts"
        if temperature_format == "shared_chart" and not chart_projection:
            raise DRFValidationError(
                {
                    "temperature_format": "Detailed shared temperatures require projection=charts."
                }
            )
        if chart_batch and temperature_format != "shared":
            raise DRFValidationError(
                {"temperature_format": "Chart batches require shared temperatures."}
            )
        known_temperature_zone_ids = (
            self._get_chart_batch_known_zone_ids(request) if chart_batch else set()
        )
        # Complete succession is needed to resolve unknown ends without extending chart bands.
        location_history = (
            BoxLocation.objects.filter(
                thermal_zone__organization_id__in=organization_ids,
            )
            .select_related("thermal_zone")
            .order_by("starts_at")
        )
        # Local midnights include the entire boundary days, even on DST days.
        # Movements stay on Europe/Paris by decision.
        movement_start = timezone.make_aware(
            datetime.combine(history_start_date, time.min), MOVEMENT_WEEK_TIME_ZONE
        )
        movement_end = timezone.make_aware(
            datetime.combine(reference_date + timedelta(days=1), time.min),
            MOVEMENT_WEEK_TIME_ZONE,
        )
        recorded_movements = _recorded_movements().filter(moved_at__lt=movement_end)
        movement_extent = Q(moved_at__gte=movement_start)
        if complete_history:
            # Older movements qualify only within their own box's chart history.
            recorded_movements = recorded_movements.alias(
                movement_day=TruncDate("moved_at", tzinfo=MOVEMENT_WEEK_TIME_ZONE)
            )
            measured_by_movement_day = BiologicalMeasurement.objects.canonical().filter(
                box_id=OuterRef("box_id"), measured_on__lte=OuterRef("movement_day")
            )
            movement_extent |= Q(Exists(measured_by_movement_day))
        recorded_movements = recorded_movements.filter(movement_extent)
        boxes = list(
            active_boxes.select_related("strain__species", "thermal_zone")
            .only(
                "global_code",
                "previous_global_code",
                "strain__code",
                "strain__species__scientific_name",
                "thermal_zone__name",
                "thermal_zone__organization_id",
                "organization_id",
                *(() if chart_projection else ("polyp_state_revision",)),
                *(("status", "deactivated_on") if chart_temperature_details else ()),
                "planned_weekday",
                "created_on",
                "entered_on",
            )
            .prefetch_related(
                *(() if chart_projection else current_state_prefetches()),
                *(
                    ()
                    if chart_temperature_details
                    else (
                        Prefetch(
                            "locations",
                            queryset=location_history,
                            to_attr="overview_locations",
                        ),
                    )
                ),
                Prefetch(
                    "movements",
                    queryset=recorded_movements,
                    to_attr="overview_movements",
                ),
            )
            .order_by("strain__species__scientific_name", "global_code")
        )
        box_ids = [box.id for box in boxes]
        stays_by_box = {}
        if chart_temperature_details:
            stays_by_box = overview_temperature_stays(boxes, organization_ids)
            for box in boxes:
                box.overview_locations = [
                    stay.location
                    for stay in stays_by_box.get(box.pk, ())
                    if stay.location.box_id == box.pk
                    and visible_zone(stay.location.thermal_zone, box.organization_id)
                    is not None
                ]
        # Same historical transitions as box history, batched per institution, so
        # the Overview draws the same reconstructed movement markers.
        transitions_by_box = read_reconstructed_movements_by_box(
            organization_ids=organization_ids,
            boxes=boxes,
        )
        # December 7, 2026: the Overview draws the box page's markers, including
        # deactivations. The box history projection itself runs for every box
        # in a fixed number of queries, never once per box.
        lifecycle_by_box = box_chart_lifecycle_events(boxes=boxes)
        measurements_by_box = defaultdict(list)
        app_tracked_box_ids = set()
        earliest_measurement_by_box = {}
        chain_days_by_box = defaultdict(list)
        previous_days = {}
        measurements = BiologicalMeasurement.objects.canonical().filter(
            box_id__in=box_ids
        )
        if not complete_history:
            # Aggregate the one older anchor needed for each loaded chain instead
            # of materialising all pre-window records and computing their periods.
            metadata = (
                measurements.order_by()
                .values("box_id")
                .annotate(
                    earliest=Min("measured_on"),
                    previous=Max(
                        "measured_on", filter=Q(measured_on__lt=history_start_date)
                    ),
                    **({} if chart_projection else {"tracked_count": Count("user_id")}),
                )
            )
            for row in metadata:
                box_id = row["box_id"]
                earliest_measurement_by_box[box_id] = row["earliest"]
                previous_days[box_id] = row["previous"]
                if row.get("tracked_count"):
                    app_tracked_box_ids.add(box_id)
            measurements = measurements.filter(measured_on__gte=history_start_date)

        points = measurements.order_by(
            "box_id", "measured_on", "created_at"
        ).values_list(
            "box_id",
            "measured_on",
            "polyp_count",
            "polyp_count_estimated",
            "ephyrae_count",
            "ephyrae_count_estimated",
            "salinity_psu",
            *(() if chart_projection or not complete_history else ("user_id",)),
        )
        for (
            box_id,
            measured_on,
            polyp_count,
            polyp_count_estimated,
            ephyrae_count,
            ephyrae_count_estimated,
            salinity_psu,
            *author,
        ) in points:
            chain_days_by_box[box_id].append(measured_on)
            if complete_history:
                # The first chart point is also the earliest canonical measurement.
                earliest_measurement_by_box.setdefault(box_id, measured_on)
                if author and author[0] is not None:
                    app_tracked_box_ids.add(box_id)
            measurements_by_box[box_id].append(
                {
                    "date": measured_on.isoformat(),
                    "polyp_count": polyp_count,
                    "polyp_count_estimated": polyp_count_estimated,
                    "ephyrae_count": ephyrae_count,
                    "ephyrae_count_estimated": ephyrae_count_estimated,
                    "salinity_psu": _json_value(salinity_psu),
                }
            )

        complete_temperatures_by_box = {}
        if chart_temperature_details:
            complete_temperatures_by_box, temperatures_by_zone = (
                overview_chart_temperatures(
                    boxes,
                    organization_ids,
                    history_start=history_start_date,
                    reference_date=reference_date,
                    complete_history=complete_history,
                    chart_batch=chart_batch,
                    known_zone_ids=known_temperature_zone_ids,
                    earliest_measurement_by_box=earliest_measurement_by_box,
                    measurement_days_by_box=chain_days_by_box,
                    stays_by_box=stays_by_box,
                    transitions_by_box=transitions_by_box,
                )
            )
        else:
            temperatures_by_zone = defaultdict(list)
            zone_ids = {
                box.thermal_zone_id
                for box in boxes
                if visible_zone(box.thermal_zone, box.organization_id) is not None
            }
            temperatures = (
                DailyTemperature.objects.filter(
                    thermal_zone_id__in=zone_ids,
                    thermal_zone__organization_id__in=organization_ids,
                    date__range=(history_start_date, reference_date),
                )
                .order_by("thermal_zone_id", "date")
                .values_list("thermal_zone_id", "date", "average_temperature_c")
            )
            for zone_id, sample_date, average_temperature_c in temperatures:
                temperatures_by_zone[zone_id].append(
                    {
                        "date": sample_date.isoformat(),
                        "average_temperature_c": float(average_temperature_c),
                    }
                )

        period_payloads_by_box = page_record_period_payloads(
            boxes,
            chain_days_by_box,
            organization_ids,
            today=reference_date,
            previous_days=previous_days,
        )
        for box_id, points in measurements_by_box.items():
            payload_by_day = period_payloads_by_box.get(box_id, {})
            for point, day in zip(points, chain_days_by_box[box_id], strict=True):
                point["period_temperature"] = payload_by_day.get(day)

        if chart_batch:
            results = []
            for box in boxes:
                payload = self._box_payload(
                    box,
                    measurements_by_box[box.id],
                    None,
                    None,
                    earliest_measurement_by_box.get(box.id),
                )
                results.append(
                    {
                        "id": box.id,
                        "earliest_biological_measurement_on": payload[
                            "earliest_biological_measurement_on"
                        ],
                        "locations": payload["locations"],
                        "movements": payload["movements"],
                        "measurements": payload["measurements"],
                        "historical_transitions": transitions_by_box.get(box.id, []),
                        "lifecycle_events": lifecycle_by_box.get(box.id, []),
                        **complete_temperatures_by_box[box.id],
                    }
                )
            return Response(
                {
                    "months": months,
                    "history_start_date": history_start_date.isoformat(),
                    "history_end_date": reference_date.isoformat(),
                    "complete_history": complete_history,
                    "results": results,
                    "temperatures_by_zone": {
                        str(zone_id): values
                        for zone_id, values in temperatures_by_zone.items()
                    },
                }
            )

        per_box_status, planning = overview_weekly_status(
            boxes=boxes,
            organization_ids=organization_ids,
            today=reference_date,
            tz=institution_tz,
        )
        return Response(
            {
                "months": months,
                "history_start_date": history_start_date.isoformat(),
                "history_end_date": reference_date.isoformat(),
                "complete_history": complete_history,
                "planning": planning,
                "results": [
                    {
                        **self._box_payload(
                            box,
                            measurements_by_box[box.id],
                            None
                            if shared_temperatures
                            else temperatures_by_zone.get(box.thermal_zone_id, []),
                            None if chart_projection else box.id in app_tracked_box_ids,
                            earliest_measurement_by_box.get(box.id),
                        ),
                        **per_box_status[box.id],
                        "historical_transitions": transitions_by_box.get(box.id, []),
                        "lifecycle_events": lifecycle_by_box.get(box.id, []),
                        **complete_temperatures_by_box.get(box.id, {}),
                    }
                    for box in boxes
                ],
                **(
                    {"temperatures_by_zone": temperatures_by_zone}
                    if shared_temperatures
                    else {}
                ),
            }
        )

    @staticmethod
    def _get_chart_batch_reference_date(raw_date, server_today):
        message = "Provide the server's current or previous date in YYYY-MM-DD format."
        try:
            reference_date = date.fromisoformat(raw_date)
        except ValueError as error:
            raise DRFValidationError({"reference_date": message}) from error
        if reference_date.isoformat() != raw_date or not (
            0 <= (server_today - reference_date).days <= 1
        ):
            raise DRFValidationError({"reference_date": message})
        return reference_date

    def _get_chart_batch_box_ids(self, request):
        raw_ids = request.query_params.get("box_ids", "")
        parts = raw_ids.split(",") if raw_ids else []
        invalid_parts = any(
            not part.isascii() or not part.isdigit() or len(part) > 19 for part in parts
        )
        box_ids = [] if invalid_parts else [int(part) for part in parts]
        if (
            not parts
            or len(parts) > self.chart_batch_size
            or invalid_parts
            or any(box_id <= 0 or box_id > 2**63 - 1 for box_id in box_ids)
            or len(set(box_ids)) != len(box_ids)
        ):
            raise DRFValidationError(
                {
                    "box_ids": (
                        f"Provide 1 to {self.chart_batch_size} distinct positive box IDs."
                    )
                }
            )
        return box_ids

    def _get_chart_batch_known_zone_ids(self, request):
        raw_ids = request.query_params.get("known_zone_ids", "")
        parts = raw_ids.split(",") if raw_ids else []
        invalid_parts = any(
            not part.isascii() or not part.isdigit() or len(part) > 19 for part in parts
        )
        zone_ids = [] if invalid_parts else [int(part) for part in parts]
        if (
            len(parts) > self.chart_known_zone_limit
            or invalid_parts
            or any(zone_id <= 0 or zone_id > 2**63 - 1 for zone_id in zone_ids)
            or len(set(zone_ids)) != len(zone_ids)
        ):
            raise DRFValidationError(
                {"known_zone_ids": "Provide distinct positive thermal-zone IDs."}
            )
        return set(zone_ids)

    def _get_months(self, request):
        try:
            months = int(request.query_params.get("months", 3))
        except (TypeError, ValueError):
            months = 3
        return max(1, min(months, 12))

    def _box_payload(
        self, box, measurements, temperatures, tracked_in_app, earliest_measurement_on
    ):
        zone = visible_zone(box.thermal_zone, box.organization_id)
        return {
            "id": box.id,
            "global_code": box.global_code,
            # Shared Species reference, so the card can link to the member species page.
            "species_id": box.strain.species_id,
            "species_name": box.strain.species.scientific_name,
            "strain_code": box.strain.code,
            "planned_weekday": box.planned_weekday,
            **(
                {"tracked_in_app": tracked_in_app} if tracked_in_app is not None else {}
            ),
            "earliest_biological_measurement_on": (
                earliest_measurement_on.isoformat()
                if earliest_measurement_on is not None
                else None
            ),
            "thermal_zone": (
                {
                    "id": zone.id,
                    "name": zone.name,
                }
                if zone
                else None
            ),
            "locations": [
                {
                    **location,
                    "thermal_zone": {
                        "id": location["thermal_zone"]["id"],
                        "name": location["thermal_zone"]["name"],
                    },
                }
                for location in BoxLocationSerializer(
                    box.overview_locations, many=True
                ).data
            ],
            "movements": BoxMovementSerializer(box.overview_movements, many=True).data,
            **(
                {"current_polyp_state": resolve_current_polyp_state(box)}
                if tracked_in_app is not None
                else {}
            ),
            "measurements": measurements,
            **(
                {"temperatures": temperatures if zone else []}
                if temperatures is not None
                else {}
            ),
        }


@method_decorator(never_cache, name="dispatch")
class AutomaticBoxIntentAPIView(APIView):
    permission_classes = [IsAuthenticated]
    operation = staticmethod(register_automatic_box_intent)

    def post(self, request):
        organization = get_required_active_organization_from_request(request)
        receipt = self.operation(
            organization=organization, actor=request.user, data=request.data
        )
        if receipt.box_id is not None:
            box = get_object_or_404(
                box_queryset_for_user(
                    request.user,
                    organization_ids=[organization.pk],
                    include_merged=True,
                ),
                pk=receipt.box_id,
            )
            return Response(
                {
                    "status": "created",
                    "box": BoxDetailSerializer(box, context={"request": request}).data,
                }
            )
        if receipt.failure is not None:
            return Response({"status": "rejected", "errors": receipt.failure})
        return Response({"status": "cancelled" if receipt.cancelled else "pending"})


class AutomaticBoxIntentExecuteAPIView(AutomaticBoxIntentAPIView):
    operation = staticmethod(execute_automatic_box_intent)


class AutomaticBoxIntentCancelAPIView(AutomaticBoxIntentAPIView):
    operation = staticmethod(cancel_automatic_box_intent)


class AutomaticBoxCreateAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def post(self, request):
        organization = get_required_active_organization_from_request(request)
        try:
            box, created = create_automatic_box(
                organization=organization,
                actor=request.user,
                data=request.data,
            )
        except DRFValidationError as error:
            code = stable_field_error_code(error.get_codes())
            if code is not None:
                payload = {
                    field: [str(item) for item in items]
                    if isinstance(items, list)
                    else str(items)
                    for field, items in error.detail.items()
                }
                payload["code"] = code
                return Response(payload, status=status.HTTP_400_BAD_REQUEST)
            raise
        # Serialize only after the service's transaction has committed.
        box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=[organization.pk]),
            pk=box.pk,
        )
        return Response(
            BoxDetailSerializer(box, context={"request": request}).data,
            status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
        )


@method_decorator(never_cache, name="dispatch")
class AutomaticBoxStrainOptionsAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        organization = get_required_active_organization_from_request(request)
        return Response(
            automatic_box_strain_options(organization=organization, actor=request.user)
        )


@method_decorator(never_cache, name="dispatch")
class AutomaticBoxResolveAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def get(self, request):
        organization = get_required_active_organization_from_request(request)
        outcome, box = inspect_automatic_box_request(
            organization=organization,
            actor=request.user,
            data=request.query_params.dict(),
        )
        if box is None:
            return Response({"status": outcome})
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=[organization.pk], include_merged=True
            ),
            pk=box.pk,
        )
        return Response(
            {
                "status": "created",
                "box": BoxDetailSerializer(box, context={"request": request}).data,
            }
        )

    def post(self, request):
        organization = get_required_active_organization_from_request(request)
        box = resolve_automatic_box_request(
            organization=organization,
            actor=request.user,
            data=request.data,
        )
        if box is None:
            return Response({"status": "cancelled"})
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=[organization.pk], include_merged=True
            ),
            pk=box.pk,
        )
        return Response(
            {
                "status": "created",
                "box": BoxDetailSerializer(box, context={"request": request}).data,
            }
        )


class BoxListAPIView(generics.ListAPIView):
    # Ordinary creation goes through AutomaticBoxCreateAPIView: users never
    # choose Box identifiers, so this collection endpoint is read-only.
    serializer_class = ScopedBoxListSerializer

    def get_serializer_class(self):
        if self.request.query_params.get("view") == "labels":
            return BoxLabelSerializer
        return super().get_serializer_class()

    def list(self, request, *args, **kwargs):
        if request.query_params.get("view") == "occupancy":
            return self._occupancy(request)
        queryset = self.filter_queryset(self.get_queryset())
        page = self.paginate_queryset(queryset)
        boxes = page if page is not None else list(queryset)
        context = self.get_serializer_context()
        if self.get_serializer_class() is not BoxLabelSerializer:
            context["box_list_environment_locations"] = self._environment_locations(
                boxes
            )
        context["box_strain_names"] = box_strain_display_names(boxes)
        if self.get_serializer_class() is BoxLabelSerializer:
            context["box_label_strain_names"] = box_label_strain_names(boxes)
        data = self.get_serializer(boxes, many=True, context=context).data
        return self.get_paginated_response(data) if page is not None else Response(data)

    @staticmethod
    def _occupancy(request):
        # The former Box list excluded merged boxes and hid foreign zones.
        rows = (
            Box.objects.filter(
                organization_id__in=get_active_organization_ids(request),
                merged_into__isnull=True,
                thermal_zone__organization_id=F("organization_id"),
            )
            .order_by()
            .values("thermal_zone_id")
            .annotate(
                total=Count("pk"),
                active=Count("pk", filter=Q(status=Box.Status.ACTIVE)),
            )
        )
        return Response(
            {
                row["thermal_zone_id"]: {"total": row["total"], "active": row["active"]}
                for row in rows
            }
        )

    @staticmethod
    def _environment_locations(boxes):
        # A source with no eligible location rows still needs a cached empty list.
        locations_by_source = {
            (measurement.environment_source_box_id, box.organization_id): []
            for box in boxes
            for measurement in box.list_latest_measurements
            if measurement.environment_source_box_id is not None
        }
        if not locations_by_source:
            return locations_by_source

        locations = (
            BoxLocation.objects.filter(
                box_id__in={source_id for source_id, _ in locations_by_source},
                box__organization_id__in={org_id for _, org_id in locations_by_source},
                thermal_zone__organization_id=F("box__organization_id"),
            )
            .select_related("thermal_zone")
            .order_by("starts_at", "pk")
        )
        serializer = BoxLocationSerializer()
        for location in locations:
            key = (location.box_id, location.thermal_zone.organization_id)
            if key in locations_by_source:
                locations_by_source[key].append(serializer.to_representation(location))
        return locations_by_source

    def get_queryset(self):
        organization_ids = get_active_organization_ids(self.request)
        if not organization_ids:
            return Box.objects.none()
        if self.get_serializer_class() is BoxLabelSerializer:
            # Keep inactive boxes: a previously selected one is still printable.
            # A transferred box has left: its label is no longer this institution's.
            queryset = (
                Box.objects.filter(
                    organization_id__in=organization_ids, merged_into__isnull=True
                )
                .exclude(status=Box.Status.TRANSFERRED)
                .select_related("strain__species", "thermal_zone")
                .prefetch_related(
                    Prefetch(
                        "label_print_states",
                        queryset=BoxLabelPrintState.objects.filter(
                            organization_id__in=organization_ids
                        ),
                        to_attr="_label_print_states",
                    )
                )
                .only(
                    "global_code",
                    "local_code",
                    "status",
                    "organization_id",
                    "strain__code",
                    "strain__organization_id",
                    "strain__species__scientific_name",
                    "thermal_zone__name",
                    "thermal_zone__organization_id",
                )
            )
        else:
            queryset = box_list_queryset_for_user(
                self.request.user,
                organization_ids=organization_ids,
            )
        queryset = queryset.order_by("global_code")

        status_filter = self.request.query_params.get("status")
        if status_filter:
            queryset = queryset.filter(status=status_filter)

        organization_filter = self.request.query_params.get("organization")
        if organization_filter:
            queryset = self._filter_by_organization(queryset, organization_filter)

        search = self.request.query_params.get("q")
        if search:
            queryset = queryset.filter(
                Q(
                    pk__in=box_local_id_search_ids(
                        Box.objects.filter(organization_id__in=organization_ids),
                        search,
                    )
                )
                | Q(local_code__icontains=search)
                | Q(box_number__icontains=search)
                | Q(strain__code__icontains=search)
                | Q(strain__species__scientific_name__icontains=search)
            )

        return queryset

    def _filter_by_organization(self, queryset, value):
        if value.isdigit():
            return queryset.filter(organization_id=int(value))
        return queryset.filter(organization__slug=value)


class BoxInventoryPagination(LimitOffsetPagination):
    default_limit = 24
    max_limit = 96

    def paginate_queryset(self, queryset, request, view=None):
        self._prefetched_count = getattr(view, "inventory_filtered_count", None)
        return super().paginate_queryset(queryset, request, view=view)

    def get_count(self, queryset):
        if self._prefetched_count is not None:
            return self._prefetched_count
        return super().get_count(queryset)


def _subtract_calendar_months(value, months):
    month_index = value.year * 12 + value.month - 1 - months
    year, zero_based_month = divmod(month_index, 12)
    month = zero_based_month + 1
    day = min(value.day, monthrange(year, month)[1])
    return date(year, month, day)


def _box_inventory_filter_state(request):
    reference_date = timezone.localdate()
    raw_reference_date = request.query_params.get("reference_date", "").strip()
    if raw_reference_date:
        try:
            reference_date = date.fromisoformat(raw_reference_date)
        except ValueError as error:
            raise DRFValidationError(
                {"reference_date": "Invalid reference date."}
            ) from error

    creation_year = None
    raw_creation_year = request.query_params.get("creation_year", "").strip()
    if raw_creation_year:
        try:
            creation_year = int(raw_creation_year)
        except ValueError as error:
            raise DRFValidationError(
                {"creation_year": "Invalid creation year."}
            ) from error
        if creation_year < 1 or creation_year > 9999:
            raise DRFValidationError({"creation_year": "Invalid creation year."})

    measurement_filter = request.query_params.get("measurement_filter", "").strip()
    if measurement_filter not in {"", "older_than", "none"}:
        raise DRFValidationError({"measurement_filter": "Unknown measurement filter."})

    age_months = None
    if measurement_filter == "older_than":
        raw_age_months = request.query_params.get("age_months", "").strip()
        try:
            age_months = int(raw_age_months)
        except ValueError as error:
            raise DRFValidationError(
                {"age_months": "Enter a valid number of months."}
            ) from error
        if age_months < 1 or age_months > 1200:
            raise DRFValidationError({"age_months": "Enter between 1 and 1200 months."})

    return {
        "age_months": age_months,
        "creation_year": creation_year,
        "measurement_filter": measurement_filter,
        "reference_date": reference_date,
    }


def _apply_box_inventory_filters(queryset, request, organization_ids, filter_state):
    status_filter = request.query_params.get("status", "").strip()
    if status_filter:
        if status_filter not in Box.Status.values:
            raise DRFValidationError({"status": "Unknown box status."})
        queryset = queryset.filter(status=status_filter)

    location_filter = request.query_params.get("location", "").strip()
    if location_filter == "none":
        queryset = queryset.filter(thermal_zone__isnull=True)
    elif location_filter:
        try:
            thermal_zone_id = int(location_filter)
        except (TypeError, ValueError) as error:
            raise DRFValidationError({"location": "Invalid thermal zone."}) from error
        if not ThermalZone.objects.filter(
            id=thermal_zone_id,
            organization_id__in=organization_ids,
            is_active=True,
        ).exists():
            raise DRFValidationError({"location": "Unknown thermal zone."})
        queryset = queryset.filter(thermal_zone_id=thermal_zone_id)

    search = request.query_params.get("q", "").strip()
    if search:
        queryset = queryset.filter(
            Q(
                pk__in=box_local_id_search_ids(
                    Box.objects.filter(organization_id__in=organization_ids),
                    search,
                )
            )
            | Q(local_code__icontains=search)
            | Q(strain__species__scientific_name__icontains=search)
        )

    if filter_state["creation_year"] is not None:
        queryset = queryset.filter(
            inventory_created_year_annotation=filter_state["creation_year"],
        )

    if filter_state["measurement_filter"] == "none":
        queryset = queryset.filter(has_biological_measurement_annotation=False)
    elif filter_state["measurement_filter"] == "older_than":
        cutoff_date = _subtract_calendar_months(
            filter_state["reference_date"],
            filter_state["age_months"],
        )
        queryset = queryset.filter(latest_measurement_on_annotation__lt=cutoff_date)

    return queryset


def _count_filtered_inventory(queryset, status_filter):
    """Return (filtered_total, pending_review_eligible_count) in one query."""
    if status_filter == Box.Status.PENDING_REVIEW:
        total = queryset.order_by().count()
        return total, total
    if status_filter in (
        Box.Status.ACTIVE,
        Box.Status.INACTIVE,
        Box.Status.TRANSFERRED,
    ):
        return queryset.order_by().count(), 0
    counts = queryset.order_by().aggregate(
        total_count=Count("pk"),
        eligible_count=Count("pk", filter=Q(status=Box.Status.PENDING_REVIEW)),
    )
    return counts["total_count"], counts["eligible_count"]


class AdminBoxInventoryListAPIView(generics.ListAPIView):
    """Paginated inventory for administrators of the active organization."""

    serializer_class = BoxInventorySerializer
    pagination_class = BoxInventoryPagination

    def get_queryset(self):
        organization_ids = get_active_admin_organization_ids(self.request)
        if not organization_ids:
            raise PermissionDenied("This user cannot view this box inventory.")
        self.inventory_organization_ids = organization_ids
        ordering = parse_inventory_ordering(self.request.query_params)
        self.include_inventory_meta = self.request.query_params.get(
            "include_meta", "1"
        ).strip().lower() not in {"0", "false"}
        self.inventory_filter_state = _box_inventory_filter_state(self.request)

        base_queryset = box_inventory_queryset_for_user(
            self.request.user,
            organization_ids=organization_ids,
        )
        filtered_queryset = _apply_box_inventory_filters(
            base_queryset,
            self.request,
            organization_ids,
            self.inventory_filter_state,
        )
        status_filter = self.request.query_params.get("status", "").strip()
        has_filters = bool(
            status_filter
            or self.request.query_params.get("location", "").strip()
            or self.request.query_params.get("q", "").strip()
            or self.inventory_filter_state["creation_year"] is not None
            or self.inventory_filter_state["measurement_filter"]
        )

        if self.include_inventory_meta:
            # Institution-wide counters, independent of the current page and filters.
            summary_counts = Box.objects.filter(
                organization_id__in=organization_ids,
                merged_into__isnull=True,
            ).aggregate(
                total_count=Count("pk"),
                pending_review_count=Count(
                    "pk", filter=Q(status=Box.Status.PENDING_REVIEW)
                ),
                active_without_location_count=Count(
                    "pk",
                    filter=Q(status=Box.Status.ACTIVE, thermal_zone__isnull=True),
                ),
                pending_without_location_count=Count(
                    "pk",
                    filter=Q(
                        status=Box.Status.PENDING_REVIEW, thermal_zone__isnull=True
                    ),
                ),
            )
            unfiltered_total = summary_counts.pop("total_count")
            self.inventory_summary = summary_counts
            self.available_creation_years = list(
                base_queryset.order_by()
                .annotate(
                    inventory_created_year=ExtractYear(
                        "inventory_created_on_annotation"
                    ),
                )
                .values_list("inventory_created_year", flat=True)
                .distinct()
                .order_by("inventory_created_year")
            )
            if not has_filters:
                self.inventory_filtered_count = unfiltered_total
                self.selection_eligible_count = self.inventory_summary[
                    "pending_review_count"
                ]
            else:
                (
                    self.inventory_filtered_count,
                    self.selection_eligible_count,
                ) = _count_filtered_inventory(filtered_queryset, status_filter)
        else:
            self.inventory_summary = None
            self.available_creation_years = None
            (
                self.inventory_filtered_count,
                self.selection_eligible_count,
            ) = _count_filtered_inventory(filtered_queryset, status_filter)

        return order_box_inventory(
            filtered_queryset, ordering, organization_ids=organization_ids
        )

    def list(self, request, *args, **kwargs):
        queryset = self.filter_queryset(self.get_queryset())
        page = self.paginate_queryset(queryset)
        boxes = page if page is not None else list(queryset)
        context = self.get_serializer_context()
        # PERF: Batch-load source locations for merged measurements so the
        # serializer never issues one BoxLocation query per box on the page.
        context["box_list_environment_locations"] = (
            BoxListAPIView._environment_locations(boxes)
        )
        if not request.user.is_superuser:
            # get_active_admin_organization_ids already confirmed active ADMIN
            # membership for every scoped organization.
            context["measurement_role_by_organization"] = {
                org_id: OrganizationMembership.Role.ADMIN
                for org_id in self.inventory_organization_ids
            }
        data = self.get_serializer(boxes, many=True, context=context).data
        return self.get_paginated_response(data) if page is not None else Response(data)

    def get_paginated_response(self, data):
        response = super().get_paginated_response(data)
        filter_options = {
            "reference_date": self.inventory_filter_state["reference_date"].isoformat(),
        }
        if self.include_inventory_meta:
            response.data["summary"] = self.inventory_summary
            filter_options["creation_years"] = self.available_creation_years
        response.data["filter_options"] = filter_options
        response.data["selection"] = {
            "eligible_count": self.selection_eligible_count,
            "max_count": BOX_INVENTORY_BATCH_MAX_ITEMS,
        }
        return response


class AdminBoxInventorySelectionAPIView(APIView):
    """Return only the filtered pending boxes needed for an explicit selection."""

    def get(self, request):
        organization_ids = get_active_admin_organization_ids(request)
        if not organization_ids:
            raise PermissionDenied("This user cannot select this box inventory.")

        filter_state = _box_inventory_filter_state(request)
        queryset = _apply_box_inventory_filters(
            box_inventory_queryset_for_user(
                request.user, organization_ids=organization_ids
            ),
            request,
            organization_ids,
            filter_state,
        )
        counts = queryset.order_by().aggregate(
            matched_count=Count("pk"),
            eligible_count=Count(
                "pk",
                filter=Q(status=Box.Status.PENDING_REVIEW),
            ),
        )
        eligible_count = counts["eligible_count"]
        if eligible_count > BOX_INVENTORY_BATCH_MAX_ITEMS:
            return Response(
                {
                    "detail": (
                        f"The filtered selection contains {eligible_count} eligible boxes. "
                        f"Narrow the filters to {BOX_INVENTORY_BATCH_MAX_ITEMS} boxes or fewer."
                    ),
                    "code": "selection_too_large",
                    "eligible_count": eligible_count,
                    "max_count": BOX_INVENTORY_BATCH_MAX_ITEMS,
                },
                status=status.HTTP_400_BAD_REQUEST,
            )

        selected_boxes = list(
            order_box_inventory(
                queryset.filter(status=Box.Status.PENDING_REVIEW)
            ).values(
                "id",
                "global_code",
                "status",
                "thermal_zone_id",
                "strain__species__scientific_name",
            )
        )
        return Response(
            {
                "matched_count": counts["matched_count"],
                "eligible_count": eligible_count,
                "ineligible_count": counts["matched_count"] - eligible_count,
                "max_count": BOX_INVENTORY_BATCH_MAX_ITEMS,
                "results": [
                    {
                        "id": item["id"],
                        "global_code": item["global_code"],
                        "status": item["status"],
                        "has_location": item["thermal_zone_id"] is not None,
                        "species_name": item["strain__species__scientific_name"],
                    }
                    for item in selected_boxes
                ],
            }
        )


class AdminBoxInventoryBatchQualifyAPIView(APIView):
    """Qualify explicitly selected historical boxes with per-box atomicity."""

    def post(self, request):
        organization_ids = get_active_admin_organization_ids(request)
        if not organization_ids:
            raise PermissionDenied("This user cannot qualify this box inventory.")

        serializer = BoxBatchQualifySerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        box_ids = serializer.validated_data["box_ids"]
        target_status = serializer.validated_data["target_status"]
        reason = serializer.validated_data["reason"]
        reason_missing = serializer.validated_data["reason_missing_from_history"]

        successes = []
        failures = []
        for box_id in box_ids:
            global_code = None
            success_item = None
            try:
                with transaction.atomic():
                    lock_local_id_registry()
                    box = (
                        Box.objects.select_for_update()
                        .filter(
                            id=box_id,
                            organization_id__in=organization_ids,
                            merged_into__isnull=True,
                        )
                        .first()
                    )
                    if box is None:
                        failures.append(
                            {
                                "box_id": box_id,
                                "global_code": None,
                                "error": "Box not found in the active institution.",
                            }
                        )
                        continue

                    global_code = box.global_code
                    qualified_box = qualify_pending_box(
                        box=box,
                        target_status=target_status,
                        user=request.user,
                        reason=reason,
                        reason_missing_from_history=reason_missing,
                    )
                    success_item = {
                        "box_id": qualified_box.id,
                        "global_code": qualified_box.global_code,
                        "status": qualified_box.status,
                        "has_location": qualified_box.thermal_zone_id is not None,
                    }
                successes.append(success_item)
            except BoxTransferredError as exc:
                # Per-item outcome like the others; the batch itself succeeds.
                failures.append(
                    {
                        "box_id": box_id,
                        "global_code": global_code,
                        "error": str(exc.detail["detail"]),
                        "code": BOX_TRANSFERRED,
                    }
                )
            except DjangoValidationError as exc:
                failures.append(
                    {
                        "box_id": box_id,
                        "global_code": global_code,
                        "error": "; ".join(str(message) for message in exc.messages),
                    }
                )
            except Box.DoesNotExist:
                failures.append(
                    {
                        "box_id": box_id,
                        "global_code": global_code,
                        "error": "Box no longer exists in the active institution.",
                    }
                )
            except DatabaseError:
                failures.append(
                    {
                        "box_id": box_id,
                        "global_code": global_code,
                        "error": "The box could not be updated because of a database error.",
                    }
                )

        active_with_location_count = sum(
            1
            for item in successes
            if item["status"] == Box.Status.ACTIVE and item["has_location"]
        )
        active_without_location_count = sum(
            1
            for item in successes
            if item["status"] == Box.Status.ACTIVE and not item["has_location"]
        )
        return Response(
            {
                "requested_count": len(box_ids),
                "success_count": len(successes),
                "failure_count": len(failures),
                "active_with_location_count": active_with_location_count,
                "active_without_location_count": active_without_location_count,
                "successes": successes,
                "failures": failures,
            },
            status=status.HTTP_200_OK,
        )


class AdminBoxInitialLocationAPIView(APIView):
    """Assign a first current location to an active historical box."""

    def post(self, request, box_id):
        organization_ids = get_active_admin_organization_ids(request)
        if not organization_ids:
            raise PermissionDenied("This user cannot assign box locations.")
        box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=organization_ids),
            id=box_id,
        )
        serializer = BoxInitialLocationSerializer(
            data=request.data,
            context={"box": box},
        )
        serializer.is_valid(raise_exception=True)
        try:
            assign_unlocated_active_box(
                box=box,
                thermal_zone=serializer.validated_data["thermal_zone"],
                user=request.user,
                notes=serializer.validated_data["notes"],
            )
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc

        updated_box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=organization_ids),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


class BoxDetailAPIView(generics.RetrieveAPIView):
    serializer_class = ScopedBoxDetailSerializer

    def retrieve(self, request, *args, **kwargs):
        box = self.get_object()
        context = self.get_serializer_context()
        context["box_strain_names"] = box_strain_display_names([box])
        return Response(self.get_serializer(box, context=context).data)

    def get_queryset(self):
        organization_ids = get_active_organization_ids(self.request)
        if not organization_ids:
            return Box.objects.none()
        return box_queryset_for_user(
            self.request.user,
            organization_ids=organization_ids,
            include_merged=True,
        )

    def get_object(self):
        box = resolve_box_identity(self.get_queryset(), self.kwargs["pk"])
        self.check_object_permissions(self.request, box)
        return box


class BoxDetailByCodeAPIView(BoxDetailAPIView):
    """Retrieve an operational Box by an exact current or historical Local ID."""

    def get_queryset(self):
        organization = get_required_active_organization_from_request(self.request)
        return box_queryset_for_user(
            self.request.user,
            organization_ids=[organization.pk],
            include_merged=True,
        )

    def get_object(self):
        box = resolve_box_local_id(self.get_queryset(), self.kwargs["code"])
        self.check_object_permissions(self.request, box)
        return box


class BoxTemperatureHistoryPagination(LimitOffsetPagination):
    default_limit = 100
    max_limit = 500


class BoxTemperatureHistoryAPIView(generics.GenericAPIView):
    """Read a bounded range of daily temperatures from recorded occupancy."""

    permission_classes = [IsAuthenticated]
    serializer_class = BoxTemperatureHistoryQuerySerializer
    pagination_class = BoxTemperatureHistoryPagination

    def get(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        box = resolve_box_identity(
            Box.objects.filter(organization=organization), box_id
        )
        query = self.get_serializer(data=request.query_params)
        query.is_valid(raise_exception=True)
        # Narrow the date scan to recorded zones before checking day-level occupancy.
        # Keep retired identities in scope so their historical zones are not lost.
        recorded_zones = (
            BoxLocation.objects.filter(
                Q(box_id=box.pk) | Q(box__merged_into_id=box.pk),
                box__organization_id=organization.pk,
            )
            .order_by()
            .values("thermal_zone_id")
            .distinct()
        )
        temperatures = box_temperature_queryset(box, **query.validated_data).filter(
            thermal_zone_id__in=recorded_zones,
        )
        page = self.paginate_queryset(temperatures)
        support = temperature_support_periods(box) if has_merged_identity(box) else None
        return self.get_paginated_response(
            [temperature_history_point(temperature, support) for temperature in page]
        )


class BoxHistoricalTemperatureAPIView(generics.GenericAPIView):
    """Read confirmed week-precision temperatures recorded with a Box's counts."""

    permission_classes = [IsAuthenticated]
    serializer_class = BoxTemperatureHistoryQuerySerializer
    pagination_class = BoxTemperatureHistoryPagination

    def get(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        box = resolve_box_identity(
            Box.objects.filter(organization=organization), box_id
        )
        query = self.get_serializer(data=request.query_params)
        query.is_valid(raise_exception=True)
        readings = box_historical_temperature_queryset(box, **query.validated_data)
        page = self.paginate_queryset(readings)
        return self.get_paginated_response(
            historical_temperature_history_points(box, page)
        )


class BoxTemperatureSetpointAPIView(APIView):
    """Read the zone setpoints displayed between a Box's real temperatures.

    Display-only chart data: every point is marked ``zone_setpoint`` and no
    evidence row or stored series changes. Real readings always win over the
    fill, which never covers a probe outage after probe data has started.
    """

    permission_classes = [IsAuthenticated]

    def get(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        box = resolve_box_identity(
            Box.objects.filter(organization=organization), box_id
        )
        return Response({"results": box_setpoint_weeks(box)})


class BoxScanAPIView(APIView):
    """Resolve and record a printed QR link in its active organization."""

    permission_classes = [IsAuthenticated]

    def post(self, request, box_id=None, global_id=None):
        organization = get_required_active_organization_from_request(request)
        boxes = Box.objects.filter(organization=organization)
        if global_id is None:
            box = resolve_box_identity(boxes, box_id)
            requested = {"requested_box_id": box_id}
        else:
            box = resolve_box_global_id(boxes, global_id)
            requested = {"requested_global_id": str(global_id)}
        AuditLog.objects.create(
            organization=box.organization,
            user=request.user,
            action=AuditLog.Action.SCAN,
            object_type="box",
            object_id=box.global_code,
            description=f"QR scan of {box.global_code}",
            metadata={
                "box_id": box.id,
                **requested,
                "source": "qr_link",
            },
        )
        return Response(
            {"id": box.id, "global_code": box.global_code},
            status=status.HTTP_201_CREATED,
        )


class BoxGlobalIdResolveAPIView(APIView):
    """Resolve a Box Global ID within the explicitly active institution only.

    A Global ID identifies a physical Box; it never authorizes access. Unknown,
    uninitialized and other institutions' identities all answer the same 404.
    """

    permission_classes = [IsAuthenticated]

    def get(self, request, global_id):
        organization = get_required_active_organization_from_request(request)
        box = resolve_box_global_id(
            Box.objects.filter(organization=organization).only(
                "id", "global_code", "global_identity"
            ),
            global_id,
        )
        return Response(
            {
                "id": box.id,
                "global_id": (
                    str(box.global_identity_id) if box.global_identity_id else None
                ),
                "global_code": box.global_code,
            }
        )


class BoxAccessAPIView(APIView):
    """Store a box consultation for the current account across devices."""

    def post(self, request, box_id):
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box_id,
        )
        AuditLog.objects.create(
            organization=box.organization,
            user=request.user,
            action=AuditLog.Action.VIEW,
            object_type="box",
            object_id=box.global_code,
            description=f"Box opened: {box.global_code}",
            metadata={"box_id": box.id, "source": "web_app"},
        )
        return Response(status=status.HTTP_201_CREATED)


class BoxDeactivateAPIView(APIView):
    """Mark a box inactive without deleting its history."""

    def post(self, request, box_id):
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box_id,
        )
        if box.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied("This user cannot deactivate this box.")
        serializer = BoxDeactivateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            deactivate_box(
                box=box,
                user=request.user,
                reason=serializer.validated_data["reason"],
            )
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc

        updated_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


class BoxBulkPlannedWeekdayAPIView(APIView):
    """Set or clear the planned weekday of a batch in the active institution."""

    def post(self, request):
        organization = get_active_organization_from_request(request)
        if organization is None or not user_can_administer_organization(
            request.user, organization
        ):
            raise PermissionDenied()
        serializer = BoxBulkPlannedWeekdaySerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            set_boxes_planned_weekday(
                organization=organization,
                user=request.user,
                **serializer.validated_data,
            )
        except Box.DoesNotExist as exc:
            raise Http404 from exc
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc
        return Response(serializer.data)


class BoxPlannedWeekdayAPIView(APIView):
    """Set or clear the planned weekly record day of one box (admins only)."""

    def patch(self, request, box_id):
        # SECURITY: Scope the lookup first: another institution's box is a 404.
        box = get_object_or_404(
            Box.objects.select_related("organization"),
            organization_id__in=get_active_organization_ids(request),
            merged_into__isnull=True,
            id=box_id,
        )
        if box.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied()
        serializer = BoxPlannedWeekdaySerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            # SECURITY: The write is scoped to the institution authorized above.
            set_box_planned_weekday(
                box=box,
                organization=box.organization,
                planned_weekday=serializer.validated_data["planned_weekday"],
                user=request.user,
            )
        except Box.DoesNotExist as exc:
            raise Http404 from exc
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc

        if request.query_params.get("return") == "planning":
            tz = institution_zone(box.organization)
            today = institution_today(box.organization)
            organization_ids = (box.organization_id,)
            return Response(
                _overview_planning_payload(
                    organization_ids=organization_ids,
                    today=today,
                    tz=tz,
                    active_boxes=_active_overview_boxes(organization_ids, today, tz),
                )
            )
        if request.query_params.get("return") == "minimal":
            return Response(status=status.HTTP_204_NO_CONTENT)
        updated_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


class BoxActivateAPIView(APIView):
    """Reactivate an inactive box in an explicitly selected location."""

    def post(self, request, box_id):
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box_id,
        )
        if box.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied("This user cannot activate this box.")
        serializer = BoxActivateSerializer(
            data=request.data,
            context={"box": box},
        )
        serializer.is_valid(raise_exception=True)
        try:
            reactivate_box(
                box=box,
                thermal_zone=serializer.validated_data["thermal_zone"],
                user=request.user,
                notes=serializer.validated_data["notes"],
            )
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc

        updated_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


class BoxQualifyAPIView(APIView):
    """Resolve the initial review state of one historical box."""

    def post(self, request, box_id):
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box_id,
        )
        if box.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied("This user cannot qualify this box.")
        serializer = BoxQualifySerializer(data=request.data, context={"box": box})
        serializer.is_valid(raise_exception=True)
        try:
            qualify_pending_box(
                box=box,
                target_status=serializer.validated_data["target_status"],
                user=request.user,
                reason=serializer.validated_data["reason"],
                reason_missing_from_history=serializer.validated_data[
                    "reason_missing_from_history"
                ],
                thermal_zone=serializer.validated_data.get("thermal_zone"),
            )
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc

        updated_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


class MeasurementPermissionDenied(PermissionDenied):
    def __init__(self, detail, *, error_code):
        super().__init__({"detail": detail, "code": error_code})


def _measurement_write_error_response(error):
    if isinstance(error, MeasurementNotFound):
        raise Http404(error.detail) from error
    if isinstance(error, MeasurementWriteForbidden):
        raise MeasurementPermissionDenied(
            error.detail, error_code=error.error_code
        ) from error
    if isinstance(error, MeasurementWriteInvalid):
        if error.error_code is not None:
            return Response(
                {"detail": error.detail, "code": error.error_code},
                status=status.HTTP_400_BAD_REQUEST,
            )
        raise DRFValidationError(error.detail) from error
    if isinstance(error, MeasurementWeekConflict):
        return Response(
            {
                "detail": str(error),
                "code": "measurement_week_conflict",
                "measurement_id": error.measurement_id,
                "week_start": error.week_start.isoformat(),
            },
            status=status.HTTP_409_CONFLICT,
        )
    raise error


class BoxMeasurementListCreateAPIView(generics.GenericAPIView):
    serializer_class = BiologicalMeasurementSerializer

    def get(self, request, box_id):
        box = self._get_box(request, box_id)
        queryset = (
            box.biological_measurements.canonical()
            .select_related("user", "original_observer", "imported_by")
            .order_by("-week_start", "-created_at", "-pk")
        )
        page = self.paginate_queryset(queryset)
        # A page is a window: the chain of every canonical record keeps the
        # first record of the page anchored to its real previous record.
        if page is not None:
            annotate_record_period_temperatures(
                box, page, chain_days=canonical_record_days(box)
            )
            serializer = self.get_serializer(page, many=True)
            return self.get_paginated_response(serializer.data)

        measurements = list(queryset)
        annotate_record_period_temperatures(
            box, measurements, chain_days=canonical_record_days(box)
        )
        serializer = self.get_serializer(measurements, many=True)
        return Response({"results": serializer.data})

    def post(self, request, box_id):
        try:
            organization_ids = get_active_organization_ids(request)
            if not organization_ids:
                # Preserve legacy HTTP error precedence without widening the
                # reusable service's scope or reaching a write operation.
                box = self._get_box(request, box_id)
                _validate_measurement_create_permission(user=request.user, box=box)
                _validated_measurement_data(data=lambda: request.data)
                raise MeasurementNotFound("Box")
            measurement = create_biological_measurement(
                box_id=box_id,
                organization_ids=organization_ids,
                user=request.user,
                data=lambda: request.data,
            )
        except MeasurementWriteError as exc:
            return _measurement_write_error_response(exc)

        annotate_record_period_temperatures(
            measurement.box,
            [measurement],
            chain_days=canonical_record_days(box_id),
        )
        return Response(
            BiologicalMeasurementSerializer(
                measurement,
                context=with_observer_photo_urls(
                    {"request": request},
                    organization=measurement.box.organization,
                    measurements=[measurement],
                ),
            ).data,
            status=status.HTTP_201_CREATED,
        )

    def _get_box(self, request, box_id):
        return get_object_or_404(
            box_queryset_for_user(
                request.user,
                organization_ids=get_active_organization_ids(request),
            ),
            id=box_id,
        )


class BoxMeasurementDetailAPIView(generics.GenericAPIView):
    """Edit a single existing measurement (used by the 'Modifier' action)."""

    serializer_class = BiologicalMeasurementSerializer

    def patch(self, request, box_id, pk):
        try:
            measurement = correct_biological_measurement(
                box_id=box_id,
                measurement_id=pk,
                organization_ids=get_active_organization_ids(request),
                user=request.user,
                data=lambda: request.data,
            )
        except MeasurementWriteError as exc:
            return _measurement_write_error_response(exc)
        annotate_record_period_temperatures(
            measurement.box,
            [measurement],
            chain_days=canonical_record_days(box_id),
        )
        return Response(
            BiologicalMeasurementSerializer(
                measurement,
                context=with_observer_photo_urls(
                    {"request": request},
                    organization=measurement.box.organization,
                    measurements=[measurement],
                ),
            ).data
        )


@method_decorator(never_cache, name="dispatch")
class BoxSubcultureCodePreviewAPIView(generics.GenericAPIView):
    permission_classes = [IsAuthenticated]
    serializer_class = SubcultureCodePreviewQuerySerializer

    def get(self, request, box_id):
        parent_box = get_object_or_404(
            Box.objects.select_related("organization", "strain").filter(
                organization_id__in=get_active_organization_ids(request),
            ),
            pk=box_id,
        )
        if not user_can_write_lab_data(request.user, parent_box.organization):
            raise PermissionDenied("This user cannot create subculture events.")
        serializer = self.get_serializer(data=request.query_params)
        serializer.is_valid(raise_exception=True)
        try:
            codes = preview_box_codes(
                parent_box.strain.code, serializer.validated_data["count"]
            )
        except DjangoValidationError as error:
            raise DRFValidationError(error.messages) from error
        return Response(
            {
                "reserved": False,
                "children": [
                    {"position": position, "global_code": code, "box_number": number}
                    for position, (code, number) in enumerate(codes)
                ],
            }
        )


class BoxSubcultureCreateAPIView(generics.GenericAPIView):
    serializer_class = SubcultureCreateSerializer

    def post(self, request, box_id):
        parent_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box_id,
        )
        if not user_can_write_lab_data(request.user, parent_box.organization):
            raise PermissionDenied("This user cannot create subculture events.")

        serializer = self.get_serializer(
            data=request.data,
            context={"parent_box": parent_box},
        )
        serializer.is_valid(raise_exception=True)
        try:
            event, child_boxes = create_subculture(
                parent_box=parent_box,
                organization=parent_box.organization,
                user=request.user,
                **serializer.validated_data,
            )
        except SubcultureStateChanged as error:
            return Response(
                {
                    "code": "subculture_current_state_changed",
                    "detail": error.messages[0],
                    "current_polyp_state": error.current_state,
                },
                status=status.HTTP_409_CONFLICT,
            )
        except SubcultureInvalid as error:
            raise DRFValidationError(
                {"code": error.error_code, "detail": error.messages[0]}
            ) from error
        except DjangoValidationError as error:
            raise DRFValidationError(error.messages) from error
        response_serializer = SubcultureEventSerializer(
            event,
            context={"child_boxes": child_boxes},
        )
        return Response(response_serializer.data, status=status.HTTP_201_CREATED)


class BoxMoveAPIView(generics.GenericAPIView):
    serializer_class = BoxMoveCreateSerializer

    def post(self, request, box_id):
        box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box_id,
        )
        if not user_can_write_lab_data(request.user, box.organization):
            raise PermissionDenied("This user cannot move boxes.")

        serializer = self.get_serializer(data=request.data, context={"box": box})
        serializer.is_valid(raise_exception=True)

        try:
            move_box_to_thermal_zone(
                box=box,
                user=request.user,
                **serializer.validated_data,
            )
        except StaleBoxLocationError as error:
            return Response(
                {
                    "code": "box_location_changed",
                    "detail": error.messages[0],
                    "expected_thermal_zone_id": error.expected_thermal_zone_id,
                    "current_thermal_zone_id": error.current_thermal_zone_id,
                    "current_thermal_zone_name": error.current_thermal_zone_name,
                },
                status=status.HTTP_409_CONFLICT,
            )
        except BoxMovementWeekConflict as error:
            return _box_movement_week_conflict_response(
                movement_id=error.movement_id,
                iso_week_start=error.iso_week_start,
                detail=error.messages[0],
            )
        except DjangoValidationError as error:
            raise DRFValidationError(error.messages) from error

        updated_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


def _box_movement_week_conflict_response(*, movement_id, iso_week_start, detail):
    # The conflicting movement belongs to the same scoped box: no foreign data.
    iso_year, iso_week, _ = iso_week_start.isocalendar()
    return Response(
        {
            "code": "box_movement_week_conflict",
            "detail": detail,
            "conflicting_movement_id": movement_id,
            "iso_week_start": iso_week_start.isoformat(),
            "iso_year": iso_year,
            "iso_week": iso_week,
        },
        status=status.HTTP_409_CONFLICT,
    )


class BoxMovementPermissionDenied(PermissionDenied):
    def __init__(self, detail, *, error_code):
        super().__init__({"detail": detail, "code": error_code})


class BoxMovementValidationError(DRFValidationError):
    def __init__(self, detail, *, error_code):
        if error_code is not None and isinstance(detail, dict):
            detail = {**detail, "code": error_code}
        super().__init__(detail)


@method_decorator(never_cache, name="dispatch")
class BoxMovementInsertAPIView(generics.GenericAPIView):
    """Record an ordinary movement on a proven date in the active institution."""

    def post(self, request, box_id):
        organization_ids = get_active_organization_ids(request)
        try:
            current_location_changed = insert_box_movement(
                box_id=box_id,
                organization_ids=organization_ids,
                user=request.user,
                data=lambda: request.data,
            )
        except BoxMovementNotFound as error:
            raise Http404(error.detail) from error
        except BoxMovementForbidden as error:
            raise BoxMovementPermissionDenied(
                error.detail, error_code=error.error_code
            ) from error
        except BoxMovementInvalid as error:
            raise BoxMovementValidationError(
                error.detail, error_code=error.error_code
            ) from error
        except BoxMovementConflict as error:
            return Response(
                {"code": error.error_code, "detail": error.detail, **error.extra},
                status=status.HTTP_409_CONFLICT,
            )

        box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=organization_ids),
            id=box_id,
        )
        return Response(
            {
                **BoxDetailSerializer(box, context={"request": request}).data,
                "current_location_changed": current_location_changed,
            }
        )


@method_decorator(never_cache, name="dispatch")
class BoxMovementDetailAPIView(generics.GenericAPIView):
    """Correct one persisted movement of a box (explicit PATCH, never a new move)."""

    def patch(self, request, box_id, pk):
        organization_ids = get_active_organization_ids(request)
        try:
            correct_box_movement(
                box_id=box_id,
                movement_id=pk,
                organization_ids=organization_ids,
                user=request.user,
                data=lambda: request.data,
            )
        except BoxMovementNotFound as error:
            raise Http404(error.detail) from error
        except BoxMovementForbidden as error:
            raise BoxMovementPermissionDenied(
                error.detail, error_code=error.error_code
            ) from error
        except BoxMovementInvalid as error:
            raise BoxMovementValidationError(
                error.detail, error_code=error.error_code
            ) from error
        except BoxMovementConflict as error:
            if error.error_code == "box_movement_week_conflict":
                return _box_movement_week_conflict_response(
                    movement_id=error.movement_id,
                    iso_week_start=error.iso_week_start,
                    detail=error.detail,
                )
            return Response(
                {"code": error.error_code, "detail": error.detail, **error.extra},
                status=status.HTTP_409_CONFLICT,
            )

        updated_box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=organization_ids),
            id=box_id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data,
            status=status.HTTP_200_OK,
        )


class BoxLineageGraphAPIView(APIView):
    def get(self, request, box_id):
        organization_ids = get_active_organization_ids(request)
        root_box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=organization_ids),
            id=box_id,
        )
        return Response(
            build_lineage_graph(
                root_box=root_box,
                organization_ids=organization_ids,
            )
        )


class BoxFamilyChartsAPIView(APIView):
    """Chart inputs of the family boxes the "Parenté" tab displays."""

    def get(self, request, box_id):
        active_organization = get_active_organization_from_request(request)
        organization_ids = [active_organization.id] if active_organization else []
        root_box = get_object_or_404(
            box_queryset_for_user(request.user, organization_ids=organization_ids),
            id=box_id,
        )
        raw_ids = request.query_params.get("box_ids", "")
        parts = raw_ids.split(",") if raw_ids else []
        valid = (
            0 < len(parts) <= FAMILY_CHART_BATCH_SIZE
            and all(
                part.isascii() and part.isdigit() and len(part) <= 19 for part in parts
            )
            and len(set(parts)) == len(parts)
        )
        message = (
            f"Provide 1 to {FAMILY_CHART_BATCH_SIZE} distinct box IDs of this family."
        )
        if not valid:
            raise DRFValidationError({"box_ids": message})
        try:
            payload = build_family_charts(
                root_box=root_box,
                organization_ids=organization_ids,
                box_ids=[int(part) for part in parts],
                reference_date=institution_today(active_organization),
            )
        except FamilyChartBoxesError as error:
            # SECURITY: A box outside the visible family reads nothing.
            raise DRFValidationError({"box_ids": message}) from error
        return Response(payload)


class ThermalZoneHistoryPagination(LimitOffsetPagination):
    default_limit = 24
    max_limit = 96


def _thermal_zone_for_history(request, zone_id):
    return get_object_or_404(
        ThermalZone.objects.select_related("organization"),
        pk=zone_id,
        organization_id__in=get_active_organization_ids(request),
    )


def _thermal_zone_event_querysets(zone):
    locations = BoxLocation.objects.filter(
        thermal_zone=zone,
        box__organization_id=zone.organization_id,
    )
    arrival_movement = BoxMovement.objects.filter(
        Q(from_thermal_zone__isnull=True)
        | Q(from_thermal_zone__organization_id=zone.organization_id),
        box_id=OuterRef("box_id"),
        box__organization_id=zone.organization_id,
        to_thermal_zone=zone,
        moved_at=OuterRef("starts_at"),
    ).order_by("-id")
    departure_movement = BoxMovement.objects.filter(
        box_id=OuterRef("box_id"),
        box__organization_id=zone.organization_id,
        from_thermal_zone=zone,
        to_thermal_zone__organization_id=zone.organization_id,
        moved_at=OuterRef("ends_at"),
    ).order_by("-id")

    shared_values = (
        "id",
        "event_type",
        "occurred_at",
        "box_id",
        "box_code",
        "box_status",
        "related_zone_id",
        "related_zone_name",
    )
    arrivals = (
        locations.order_by()
        .annotate(
            event_type=Value("arrival", output_field=CharField()),
            occurred_at=F("starts_at"),
            box_code=F("box__global_code"),
            box_status=F("box__status"),
            related_zone_id=Subquery(
                arrival_movement.values("from_thermal_zone_id")[:1]
            ),
            related_zone_name=Subquery(
                arrival_movement.values("from_thermal_zone__name")[:1]
            ),
        )
        .values(*shared_values)
    )
    departures = (
        locations.filter(ends_at__isnull=False)
        .order_by()
        .annotate(
            event_type=Value("departure", output_field=CharField()),
            occurred_at=F("ends_at"),
            box_code=F("box__global_code"),
            box_status=F("box__status"),
            related_zone_id=Subquery(
                departure_movement.values("to_thermal_zone_id")[:1]
            ),
            related_zone_name=Subquery(
                departure_movement.values("to_thermal_zone__name")[:1]
            ),
        )
        .values(*shared_values)
    )
    return arrivals, departures


def _historical_zone_rows(zone, direction):
    with read_only_snapshot():
        return read_zone_history_rows(zone=zone, direction=direction)


class ThermalZoneMovementHistoryAPIView(generics.ListAPIView):
    serializer_class = ThermalZoneMovementEventSerializer
    pagination_class = ThermalZoneHistoryPagination

    def get_queryset(self):
        zone = _thermal_zone_for_history(self.request, self.kwargs["pk"])
        query_serializer = ThermalZoneMovementHistoryQuerySerializer(
            data=self.request.query_params
        )
        query_serializer.is_valid(raise_exception=True)
        direction = query_serializer.validated_data.get("direction")

        arrivals, departures = _thermal_zone_event_querysets(zone)
        if direction == "arrival":
            operational = arrivals.order_by("-occurred_at", "-id")
        elif direction == "departure":
            operational = departures.order_by("-occurred_at", "-id")
        else:
            operational = arrivals.union(departures, all=True).order_by(
                "-occurred_at",
                "-id",
                "event_type",
            )
        historical = _historical_zone_rows(zone, direction)
        return (
            merge_zone_history(operational, historical) if historical else operational
        )


class ThermalZoneMovementHistorySummaryAPIView(APIView):
    recent_limit = 3
    week_count = 8

    def get(self, request, pk):
        zone = _thermal_zone_for_history(request, pk)
        arrivals, departures = _thermal_zone_event_querysets(zone)
        historical = _historical_zone_rows(zone, None)
        historical_arrivals = [
            row for row in historical if row["event_type"] == "arrival"
        ]
        historical_departures = [
            row for row in historical if row["event_type"] == "departure"
        ]
        recent_arrivals = merge_zone_history(
            arrivals.order_by("-occurred_at", "-id")[: self.recent_limit],
            historical_arrivals,
        )[: self.recent_limit]
        recent_departures = merge_zone_history(
            departures.order_by("-occurred_at", "-id")[: self.recent_limit],
            historical_departures,
        )[: self.recent_limit]

        current_timezone = timezone.get_current_timezone()
        current_date = timezone.localdate()
        current_week_start = current_date - timedelta(days=current_date.weekday())
        window_start_date = current_week_start - timedelta(weeks=self.week_count - 1)
        window_end_date = current_week_start + timedelta(weeks=1)
        window_start = timezone.make_aware(
            datetime.combine(window_start_date, time.min),
            current_timezone,
        )
        window_end = timezone.make_aware(
            datetime.combine(window_end_date, time.min),
            current_timezone,
        )
        scoped_locations = BoxLocation.objects.filter(
            thermal_zone=zone,
            box__organization_id=zone.organization_id,
        )

        def weekly_counts(field, direction):
            return (
                scoped_locations.filter(
                    **{f"{field}__gte": window_start, f"{field}__lt": window_end}
                )
                .order_by()
                .annotate(week=TruncWeek(field, tzinfo=current_timezone))
                .values("week")
                .annotate(count=Count("pk"), direction=Value(direction))
            )

        # Keep each direction's own date range while returning both in one statement.
        counts = {
            (
                item["direction"],
                timezone.localtime(item["week"], current_timezone).date(),
            ): item["count"]
            for item in weekly_counts("starts_at", "entry").union(
                weekly_counts("ends_at", "exit"),
                all=True,
            )
        }
        weeks = []
        for index in range(self.week_count):
            week_start = window_start_date + timedelta(weeks=index)
            iso_year, iso_week, _iso_weekday = week_start.isocalendar()
            weeks.append(
                {
                    "week_start": week_start.isoformat(),
                    "iso_year": iso_year,
                    "iso_week": iso_week,
                    "entry_count": counts.get(("entry", week_start), 0),
                    "exit_count": counts.get(("exit", week_start), 0),
                }
            )

        return Response(
            {
                "recent_arrivals": ThermalZoneMovementEventSerializer(
                    recent_arrivals,
                    many=True,
                ).data,
                "recent_departures": ThermalZoneMovementEventSerializer(
                    recent_departures,
                    many=True,
                ).data,
                "weeks": weeks,
                # Intervals have no single week, so they stay out of the weekly buckets.
                "historical_counts": {
                    "entry_count": len(historical_arrivals),
                    "exit_count": len(historical_departures),
                },
            }
        )


def _save_thermal_zone(serializer, **kwargs):
    """Save a zone, reporting a name taken concurrently as a validation error."""
    instance = serializer.instance
    organization = kwargs.get("organization") or serializer.validated_data.get(
        "organization"
    )
    name = serializer.validated_data.get("name", getattr(instance, "name", None))
    try:
        with transaction.atomic():
            return serializer.save(**kwargs)
    except IntegrityError:
        duplicates = ThermalZone.objects.filter(organization=organization, name=name)
        if instance is not None:
            duplicates = duplicates.exclude(pk=instance.pk)
        if not duplicates.exists():
            raise
        raise DRFValidationError({"name": [THERMAL_ZONE_DUPLICATE_NAME_MESSAGE]})


def _save_location_block(serializer, **kwargs):
    instance = serializer.instance
    organization = kwargs.get("organization") or getattr(instance, "organization", None)
    name = serializer.validated_data.get("name", getattr(instance, "name", None))
    try:
        with transaction.atomic():
            return serializer.save(**kwargs)
    except IntegrityError:
        duplicates = LocationBlock.objects.filter(
            organization=organization, name__iexact=name
        )
        if instance is not None:
            duplicates = duplicates.exclude(pk=instance.pk)
        if not duplicates.exists():
            raise
        raise DRFValidationError({"name": [LOCATION_BLOCK_DUPLICATE_NAME_MESSAGE]})


def _record_location_block_audit(
    *, code, action, object_type, organization, actor, object_id, description
):
    envelope = prepare_audit_action(
        code, action=action, object_type=object_type, facts={}
    )
    return AuditLog.objects.create(
        organization=organization,
        user=actor,
        action=action,
        object_type=object_type,
        object_id=str(object_id),
        description=description,
        metadata={"event": code, "catalogue_action": envelope},
    )


def _lock_location_block_membership(organization_id, *, shared=False):
    # Block writes lock the block before locations; individual edits lock the
    # location before the PostgreSQL trigger locks its block. Gate both orders
    # before either row lock, without serializing individual edits with each other.
    if connection.vendor == "postgresql":
        lock = "pg_advisory_xact_lock_shared" if shared else "pg_advisory_xact_lock"
        with connection.cursor() as cursor:
            cursor.execute(
                f"SELECT pg_catalog.{lock}(pg_catalog.hashtextextended(%s, 0))",
                [f"polypbase:location-blocks:{organization_id}"],
            )


class LocationBlockListCreateAPIView(generics.ListCreateAPIView):
    serializer_class = LocationBlockSerializer

    def get_queryset(self):
        organization = get_active_organization_from_request(self.request)
        return (
            LocationBlock.objects.filter(organization=organization)
            if organization is not None
            else LocationBlock.objects.none()
        )

    @transaction.atomic
    def perform_create(self, serializer):
        organization = get_required_active_organization_from_request(self.request)
        if organization.id not in get_active_admin_organization_ids(self.request):
            raise PermissionDenied("Only institution administrators can manage blocks.")
        block = _save_location_block(serializer, organization=organization)
        _record_location_block_audit(
            code="location_block_created",
            action=AuditLog.Action.CREATION,
            object_type="location_block",
            organization=organization,
            actor=self.request.user,
            object_id=block.pk,
            description=f"Location block created: {block.name}",
        )


class LocationBlockDetailAPIView(generics.RetrieveUpdateDestroyAPIView):
    serializer_class = LocationBlockSerializer

    def get_queryset(self):
        organization = get_active_organization_from_request(self.request)
        queryset = (
            LocationBlock.objects.filter(organization=organization)
            if organization
            else LocationBlock.objects.none()
        )
        if self.request.method in ("PUT", "PATCH", "DELETE"):
            if self.request.method == "DELETE" and organization is not None:
                _lock_location_block_membership(organization.pk)
            queryset = queryset.select_for_update()
        return queryset

    @transaction.atomic
    def update(self, request, *args, **kwargs):
        return super().update(request, *args, **kwargs)

    def perform_update(self, serializer):
        block = serializer.instance
        if block.organization_id not in get_active_admin_organization_ids(self.request):
            raise PermissionDenied("Only institution administrators can manage blocks.")
        block = _save_location_block(serializer)
        _record_location_block_audit(
            code="location_block_updated",
            action=AuditLog.Action.UPDATE,
            object_type="location_block",
            organization=block.organization,
            actor=self.request.user,
            object_id=block.pk,
            description=f"Location block updated: {block.name}",
        )

    @transaction.atomic
    def destroy(self, request, *args, **kwargs):
        block = self.get_object()
        if block.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied("Only institution administrators can manage blocks.")
        zones = list(
            ThermalZone.objects.select_for_update()
            .filter(block=block, organization_id=block.organization_id)
            .order_by("pk")
        )
        for zone in zones:
            zone.block = None
            zone.save(update_fields=["block"])
            _record_location_block_audit(
                code="thermal_zone_block_cleared",
                action=AuditLog.Action.UPDATE,
                object_type="thermal_zone",
                organization=block.organization,
                actor=request.user,
                object_id=zone.pk,
                description=f"Location block cleared: {zone.name}",
            )
        block_name = block.name
        block_id = block.pk
        block.delete()
        _record_location_block_audit(
            code="location_block_deleted",
            action=AuditLog.Action.DELETION,
            object_type="location_block",
            organization=block.organization,
            actor=request.user,
            object_id=block_id,
            description=f"Location block deleted: {block_name}",
        )
        return Response(status=status.HTTP_204_NO_CONTENT)


class LocationBlockLocationsAPIView(APIView):
    """Set this block's locations atomically in the active institution.

    Callers must be institution administrators. Selected locations move from
    any previous block; omitted current members are cleared and each changed
    location receives its specific audit event.
    """

    @transaction.atomic
    def put(self, request, pk):
        organization = get_required_active_organization_from_request(request)
        if not user_can_administer_organization(request.user, organization):
            raise PermissionDenied("Only institution administrators can manage blocks.")
        _lock_location_block_membership(organization.pk)
        block = get_object_or_404(
            LocationBlock.objects.select_for_update().filter(organization=organization),
            pk=pk,
        )
        serializer = LocationBlockLocationsSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        selected_ids = set(serializer.validated_data["location_ids"])
        affected = list(
            ThermalZone.objects.select_for_update()
            .filter(organization=organization)
            .filter(Q(block=block) | Q(pk__in=selected_ids))
            .order_by("pk")
        )
        if not selected_ids.issubset(zone.pk for zone in affected):
            raise DRFValidationError(
                {"location_ids": "One or more locations are not in this institution."}
            )

        for zone in affected:
            if zone.pk in selected_ids:
                if zone.block_id == block.pk:
                    continue
                zone.block = block
                code = "thermal_zone_block_assigned"
                description = f"Location block changed: {zone.name}"
            elif zone.block_id == block.pk:
                zone.block = None
                code = "thermal_zone_block_cleared"
                description = f"Location block cleared: {zone.name}"
            else:
                continue
            zone.save(update_fields=["block"])
            _record_location_block_audit(
                code=code,
                action=AuditLog.Action.UPDATE,
                object_type="thermal_zone",
                organization=organization,
                actor=request.user,
                object_id=zone.pk,
                description=description,
            )
        return Response({"location_ids": sorted(selected_ids)})


class ThermalZoneListCreateAPIView(generics.ListCreateAPIView):
    def get_serializer_class(self):
        if self.request.method == "POST":
            return ThermalZoneCreateSerializer
        return ThermalZoneSerializer

    def get_queryset(self):
        self.active_organization = get_active_organization_from_request(self.request)
        queryset = (
            ThermalZone.objects.filter(organization=self.active_organization)
            if self.active_organization is not None
            else ThermalZone.objects.none()
        )
        include_box_codes = self.request.query_params.get("include_box_codes") == "1"
        return thermal_zone_summary_queryset(
            queryset.select_related("block"),
            include_box_codes=include_box_codes,
        ).order_by("organization__name", "name")

    def list(self, request, *args, **kwargs):
        include_monitoring = (
            request.query_params.get("include_thermal_monitoring") == "1"
        )
        include_box_codes = request.query_params.get("include_box_codes") == "1"
        queryset = self.filter_queryset(self.get_queryset())
        page = self.paginate_queryset(queryset)
        zones = list(page) if page is not None else list(queryset)
        context = self.get_serializer_context()
        if include_box_codes:
            context["include_box_codes"] = True
        if include_monitoring:
            context["thermal_monitoring_batch"] = (
                zones_thermal_monitoring_batch(zones, self.active_organization)
                if self.active_organization is not None
                else None
            )
        serializer = self.get_serializer(zones, many=True, context=context)
        response = (
            self.get_paginated_response(serializer.data)
            if page is not None
            else Response(serializer.data)
        )
        if include_monitoring:
            response["Cache-Control"] = "no-store"
        return response

    def get_serializer_context(self):
        context = super().get_serializer_context()
        if hasattr(self, "active_organization"):
            context["salinity_active_organization"] = self.active_organization
        return context

    @transaction.atomic
    def perform_create(self, serializer):
        # Creating a zone is reserved to administrators of the owning organization.
        organization = serializer.validated_data["organization"]
        if organization.id not in get_active_admin_organization_ids(self.request):
            raise PermissionDenied(
                "Ce compte ne peut pas créer de zone pour cette structure."
            )
        zone = _save_thermal_zone(serializer)
        AuditLog.objects.create(
            organization=zone.organization,
            user=self.request.user,
            action=AuditLog.Action.CREATION,
            object_type="thermal_zone",
            object_id=zone.name,
            description=f"Thermal zone created: {zone.name}",
            metadata={
                "thermal_zone_id": zone.id,
                "valeurs": _thermal_zone_audit_values(zone),
            },
        )


class ThermalZoneDetailAPIView(generics.RetrieveUpdateDestroyAPIView):
    serializer_class = ThermalZoneCreateSerializer

    def retrieve(self, request, *args, **kwargs):
        if request.query_params.get("include_thermal_monitoring") != "1":
            return super().retrieve(request, *args, **kwargs)

        zone = self.get_object()
        batch = zones_thermal_monitoring_batch(
            [zone], zone.organization, include_series=False
        )
        return Response(
            {
                **self.get_serializer(zone).data,
                "thermal_monitoring": batch["zones"][str(zone.pk)],
            },
            headers={"Cache-Control": "no-store"},
        )

    def get_queryset(self):
        organization_ids = get_active_organization_ids(self.request)
        queryset = ThermalZone.objects.filter(organization_id__in=organization_ids)
        if self.request.method in ("PUT", "PATCH"):
            if organization_ids:
                _lock_location_block_membership(organization_ids[0], shared=True)
            # The serializer saves every column of the instance it read, so the
            # row stays locked from read to audit: a concurrent edit cannot be
            # overwritten silently, and the audit "before" values stay exact.
            queryset = queryset.select_for_update()
        return queryset

    @transaction.atomic
    def update(self, request, *args, **kwargs):
        return super().update(request, *args, **kwargs)

    def perform_update(self, serializer):
        zone = serializer.instance
        if zone.organization_id not in get_active_admin_organization_ids(self.request):
            raise PermissionDenied("Ce compte ne peut pas modifier cette zone.")
        previous_block_id = zone.block_id
        before_values = _thermal_zone_audit_values(zone)
        zone = _save_thermal_zone(serializer, organization=zone.organization)
        after_values = _thermal_zone_audit_values(zone)
        if previous_block_id != zone.block_id:
            _record_location_block_audit(
                code=(
                    "thermal_zone_block_assigned"
                    if zone.block_id is not None
                    else "thermal_zone_block_cleared"
                ),
                action=AuditLog.Action.UPDATE,
                object_type="thermal_zone",
                organization=zone.organization,
                actor=self.request.user,
                object_id=zone.pk,
                description=(
                    f"Location block changed: {zone.name}"
                    if zone.block_id is not None
                    else f"Location block cleared: {zone.name}"
                ),
            )
        changes = _changed_values(before_values, after_values)
        if changes or previous_block_id == zone.block_id:
            AuditLog.objects.create(
                organization=zone.organization,
                user=self.request.user,
                action=AuditLog.Action.UPDATE,
                object_type="thermal_zone",
                object_id=zone.name,
                description=f"Thermal zone updated: {zone.name}",
                metadata={
                    "thermal_zone_id": zone.id,
                    "valeurs": after_values,
                    "modifications": changes,
                },
            )

    def destroy(self, request, *args, **kwargs):
        # Outside the active institution the location is not found at all.
        zone = self.get_object()
        if zone.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied("Ce compte ne peut pas supprimer cet emplacement.")
        try:
            delete_unused_thermal_zone(
                zone.pk,
                organization_id=zone.organization_id,
                actor=request.user,
                audit_values=_thermal_zone_audit_values,
            )
        except ThermalZoneDeletionForbidden as error:
            # Membership changed after the request started: refused under lock.
            raise PermissionDenied(
                "Ce compte ne peut pas supprimer cet emplacement."
            ) from error
        except ThermalZone.DoesNotExist as error:
            raise NotFound() from error
        except ThermalZoneInUse as error:
            return _thermal_zone_in_use_response(error.reasons)
        except ThermalZoneChanged:
            return Response(
                {
                    "code": "thermal_zone_changed",
                    "detail": "Cet emplacement a changé pendant la suppression. Rien n’a été supprimé.",
                },
                status=status.HTTP_409_CONFLICT,
            )
        return Response(status=status.HTTP_204_NO_CONTENT)


def _thermal_zone_in_use_response(reasons):
    return Response(
        {
            "code": "thermal_zone_in_use",
            "detail": "Cet emplacement a déjà été utilisé ou a des données associées. Il est conservé.",
            "reasons": reasons,
        },
        status=status.HTTP_409_CONFLICT,
    )


class ThermalZoneDeletionAPIView(APIView):
    """Read-only deletion eligibility for the confirmation dialog.

    Informative only: the DELETE request re-checks everything under a lock.
    """

    def get(self, request, pk):
        zone = ThermalZone.objects.filter(
            pk=pk,
            organization_id__in=get_active_organization_ids(request),
        ).first()
        if zone is None:
            raise NotFound()
        if zone.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied("Ce compte ne peut pas supprimer cet emplacement.")
        reasons = thermal_zone_usage_reasons(zone)
        return Response(
            {
                "thermal_zone_id": zone.id,
                "deletable": not reasons,
                "reasons": reasons,
                "box_count": zone.boxes.filter(
                    organization_id=zone.organization_id, status=Box.Status.ACTIVE
                ).count(),
            }
        )


class ProbeTemperatureEntryConflict(APIException):
    status_code = status.HTTP_409_CONFLICT
    default_detail = (
        "La température de cet emplacement provient de ses sondes, qui transmettent "
        "encore des mesures récentes."
    )
    default_code = "probe_temperature_active"


class ThermalZoneManualTemperatureAPIView(APIView):
    @transaction.atomic
    def post(self, request, pk):
        zone = get_object_or_404(
            # The zone exists before its daily aggregate, so locking it also
            # serializes concurrent first readings for the same zone.
            ThermalZone.objects.select_for_update().select_related("organization"),
            pk=pk,
            organization_id__in=get_active_organization_ids(request),
        )
        if not user_can_write_lab_data(request.user, zone.organization):
            raise PermissionDenied(
                "Ce compte ne peut pas saisir de température pour cet emplacement."
            )
        if not zone_probe_monitoring(zone)["manual_entry_available"]:
            raise ProbeTemperatureEntryConflict()

        serializer = ManualTemperatureCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        measured_on = serializer.validated_data["measured_on"]
        temperature_c = serializer.validated_data["temperature_c"]

        daily_temperature, created = (
            DailyTemperature.objects.select_for_update().get_or_create(
                thermal_zone=zone,
                date=measured_on,
                defaults={
                    "min_temperature_c": temperature_c,
                    "average_temperature_c": temperature_c,
                    "max_temperature_c": temperature_c,
                    "measurement_count": 1,
                },
            )
        )
        if not created:
            previous_count = daily_temperature.measurement_count or 1
            previous_average = daily_temperature.average_temperature_c
            next_count = previous_count + 1
            daily_temperature.average_temperature_c = (
                (previous_average * Decimal(previous_count)) + temperature_c
            ) / Decimal(next_count)
            daily_temperature.min_temperature_c = min(
                value
                for value in [
                    daily_temperature.min_temperature_c,
                    previous_average,
                    temperature_c,
                ]
                if value is not None
            )
            daily_temperature.max_temperature_c = max(
                value
                for value in [
                    daily_temperature.max_temperature_c,
                    previous_average,
                    temperature_c,
                ]
                if value is not None
            )
            daily_temperature.measurement_count = next_count
            # A day that received a manual value is never recomputed from probes.
            daily_temperature.computed_from_probes = False
            daily_temperature.save(
                update_fields=[
                    "min_temperature_c",
                    "average_temperature_c",
                    "max_temperature_c",
                    "measurement_count",
                    "computed_from_probes",
                ]
            )
        AuditLog.objects.create(
            organization=zone.organization,
            user=request.user,
            action=AuditLog.Action.UPDATE,
            object_type="thermal_zone",
            object_id=zone.name,
            description=f"Manual temperature recorded: {zone.name}",
            metadata={
                "thermal_zone_id": zone.id,
                "valeurs": {
                    "date": measured_on.isoformat(),
                    "temperature_c": _json_value(temperature_c),
                },
            },
        )

        refreshed_zone = thermal_zone_summary_queryset(
            ThermalZone.objects.filter(pk=zone.pk)
        ).get()
        return Response(
            ThermalZoneSerializer(refreshed_zone, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )


class ThermalZoneSalinityHistoryAPIView(APIView):
    def get(self, request, pk):
        zone = get_object_or_404(
            ThermalZone.objects,
            pk=pk,
            organization_id__in=get_active_organization_ids(request),
        )
        measurements = (
            SalinityMeasurement.objects.filter(thermal_zone=zone)
            .select_related("thermal_zone__organization")
            .order_by("-measured_on", "-id")
        )
        return Response(
            SalinityMeasurementSerializer(
                measurements, many=True, context={"request": request}
            ).data
        )


class ThermalZoneManualSalinityAPIView(APIView):
    @transaction.atomic
    def post(self, request, pk):
        zone = get_object_or_404(
            ThermalZone.objects.select_for_update().select_related("organization"),
            pk=pk,
            organization_id__in=get_active_organization_ids(request),
        )
        if not user_can_write_lab_data(request.user, zone.organization):
            raise PermissionDenied(
                "Ce compte ne peut pas saisir de salinité pour cet emplacement."
            )

        serializer = ManualSalinityCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        measured_on = serializer.validated_data["measured_on"]
        if SalinityMeasurement.objects.filter(
            thermal_zone=zone,
            measured_on=measured_on,
        ).exists():
            raise DRFValidationError(
                {"measured_on": "Une mesure de salinité existe déjà pour cette date."}
            )

        measurement = SalinityMeasurement.objects.create(
            thermal_zone=zone,
            measured_on=measured_on,
            salinity_psu=serializer.validated_data["salinity_psu"],
            notes=serializer.validated_data["notes"],
            user=request.user,
        )
        AuditLog.objects.create(
            organization=zone.organization,
            user=request.user,
            action=AuditLog.Action.CREATION,
            object_type="salinity_measurement",
            object_id=str(measurement.pk),
            description=f"Manual salinity recorded: {zone.name}",
            metadata={
                "thermal_zone_id": zone.id,
                "valeurs": {
                    "date": measured_on.isoformat(),
                    "salinite_psu": _json_value(measurement.salinity_psu),
                    "note": measurement.notes,
                },
            },
        )

        refreshed_zone = thermal_zone_summary_queryset(
            ThermalZone.objects.filter(pk=zone.pk)
        ).get()
        return Response(
            ThermalZoneSerializer(refreshed_zone, context={"request": request}).data,
            status=status.HTTP_201_CREATED,
        )

    @transaction.atomic
    def patch(self, request, pk, measurement_id):
        zone = get_object_or_404(
            ThermalZone.objects.select_for_update().select_related("organization"),
            pk=pk,
            organization_id__in=get_active_organization_ids(request),
        )
        if not user_can_write_lab_data(request.user, zone.organization):
            raise PermissionDenied(
                "Ce compte ne peut pas modifier la salinité de cet emplacement."
            )

        measurement = get_object_or_404(
            SalinityMeasurement.objects.select_for_update(),
            pk=measurement_id,
            thermal_zone=zone,
        )
        if timezone.now() >= salinity_editable_until(measurement):
            raise PermissionDenied(
                {
                    "detail": "La période de correction de 24 heures est terminée.",
                    "code": "salinity_edit_window_expired",
                }
            )

        serializer = ManualSalinityUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        before_values = _salinity_measurement_audit_values(measurement)
        measurement.salinity_psu = serializer.validated_data["salinity_psu"]
        update_fields = ["salinity_psu"]
        if "notes" in serializer.validated_data:
            measurement.notes = serializer.validated_data["notes"]
            update_fields.append("notes")
        after_values = _salinity_measurement_audit_values(measurement)
        if before_values == after_values:
            refreshed_zone = thermal_zone_summary_queryset(
                ThermalZone.objects.filter(pk=zone.pk)
            ).get()
            return Response(
                ThermalZoneSerializer(refreshed_zone, context={"request": request}).data
            )
        measurement.save(update_fields=update_fields)

        AuditLog.objects.create(
            organization=zone.organization,
            user=request.user,
            action=AuditLog.Action.UPDATE,
            object_type="salinity_measurement",
            object_id=str(measurement.pk),
            description=f"Manual salinity updated: {zone.name}",
            metadata={
                "thermal_zone_id": zone.id,
                "measurement_id": measurement.id,
                "before": before_values,
                "after": after_values,
                "valeurs": after_values,
                "modifications": _changed_values(before_values, after_values),
            },
        )

        refreshed_zone = thermal_zone_summary_queryset(
            ThermalZone.objects.filter(pk=zone.pk)
        ).get()
        return Response(
            ThermalZoneSerializer(refreshed_zone, context={"request": request}).data
        )


class ProbeCreateAPIView(generics.CreateAPIView):
    serializer_class = ProbeCreateSerializer

    @transaction.atomic
    def perform_create(self, serializer):
        # A probe inherits its organization from the chosen zone; only that
        # organization's admins may register it.
        zone = serializer.validated_data["thermal_zone"]
        if zone.organization_id not in get_active_admin_organization_ids(self.request):
            raise PermissionDenied(
                "Ce compte ne peut pas ajouter de sonde à cette zone."
            )
        probe = serializer.save(organization=zone.organization)
        create_initial_probe_assignment(probe, created_by=self.request.user)
        AuditLog.objects.create(
            organization=zone.organization,
            user=self.request.user,
            action=AuditLog.Action.CREATION,
            object_type="probe",
            object_id=probe.code,
            description=f"Probe created: {probe.code}",
            metadata={
                "probe_id": probe.id,
                "valeurs": {
                    "code": probe.code,
                    "emplacement": zone.name,
                    "type": probe.probe_type,
                    "position": probe.location,
                },
            },
        )


class BoxTransferCreateAPIView(APIView):
    """Keep the retired preparation route mounted without processing its payload."""

    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not get_active_admin_organization_ids(request):
            raise PermissionDenied("Ce compte ne peut pas transférer cette boîte.")
        return Response(
            {"code": "box_transfer_create_retired"}, status=status.HTTP_410_GONE
        )


class BoxTransferImportAPIView(APIView):
    """Keep the retired import route mounted without processing its payload."""

    permission_classes = [IsAuthenticated]

    def post(self, request):
        if not get_active_admin_organization_ids(request):
            raise PermissionDenied(
                "Ce compte ne peut pas importer dans cette structure."
            )
        return Response(
            {"code": "box_transfer_import_retired"}, status=status.HTTP_410_GONE
        )
