from datetime import date

from django.db import transaction
from django.db.models import Q
from django.http import HttpResponse
from django.shortcuts import get_object_or_404
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_active_organization_ids,
    get_authorized_organization_ids,
    get_authorized_organizations,
)
from apps.audit.models import AuditLog
from apps.cultures.models import Box, ThermalZone
from apps.cultures.record_period_temperature import (
    annotate_record_period_temperatures,
    canonical_record_days,
)
from apps.cultures.serializers import (
    BiologicalMeasurementSerializer,
    BoxLocationSerializer,
    BoxMovementSerializer,
)
from apps.cultures.zone_visibility import visible_zone
from apps.taxonomy.models import Species, Strain

from .models import DataExport
from .serializers import (
    MeasurementExportFilterSerializer,
    MeasurementTrendFilterSerializer,
)
from .services import (
    build_weekly_measurement_csv,
    build_weekly_measurement_preview,
    get_measurement_export_eligibility,
    select_measurement_export_data,
)


class MeasurementExportOptionsAPIView(APIView):
    """Return the values available in the cumulative export filters."""

    def get(self, request):
        organization_ids = get_active_organization_ids(request)
        boxes = (
            Box.objects.filter(
                organization_id__in=organization_ids,
                merged_into__isnull=True,
            )
            .select_related(
                "organization",
                "strain",
                "strain__species",
                "thermal_zone",
            )
            .order_by(
                "global_code",
            )
        )
        species_ids = boxes.values_list("strain__species_id", flat=True).distinct()
        strain_ids = boxes.values_list("strain_id", flat=True).distinct()

        return Response(
            {
                "organizations": [
                    {
                        "id": organization.id,
                        "name": organization.name,
                        "slug": organization.slug,
                        "city": organization.city,
                        "country": organization.country,
                        "contact_email": organization.contact_email,
                        "notes": organization.notes,
                    }
                    for organization in get_authorized_organizations(request.user)
                    .filter(id__in=organization_ids)
                    .order_by("name")
                ],
                "species": [
                    {"id": species.id, "name": species.scientific_name}
                    for species in Species.objects.filter(id__in=species_ids).order_by(
                        "scientific_name"
                    )
                ],
                "strains": [
                    {
                        "id": strain.id,
                        "code": strain.code,
                        "species_id": strain.species_id,
                        "species_name": strain.species.scientific_name,
                    }
                    for strain in Strain.objects.filter(id__in=strain_ids)
                    .select_related("species")
                    .order_by("species__scientific_name", "code")
                ],
                "boxes": [
                    {
                        "id": box.id,
                        "global_code": box.global_code,
                        "local_code": box.local_code,
                        "species_id": box.strain.species_id,
                        "strain_id": box.strain_id,
                        "thermal_zone_id": getattr(
                            visible_zone(box.thermal_zone, box.organization_id),
                            "id",
                            None,
                        ),
                        "organization_id": box.organization_id,
                    }
                    for box in boxes
                ],
                "zones": [
                    {
                        "id": zone.id,
                        "name": zone.name,
                        "organization_id": zone.organization_id,
                    }
                    for zone in ThermalZone.objects.filter(
                        organization_id__in=organization_ids,
                    ).order_by("organization__name", "name")
                ],
            }
        )


class BoxMeasurementTrendAPIView(APIView):
    """Return only the data needed to draw one box trend in the export page."""

    def get(self, request, box_id):
        serializer = MeasurementTrendFilterSerializer(data=request.query_params)
        serializer.is_valid(raise_exception=True)
        date_from = serializer.validated_data["date_from"]
        date_to = serializer.validated_data["date_to"]
        box = get_object_or_404(
            Box.objects.filter(
                organization_id__in=get_active_organization_ids(request),
                merged_into__isnull=True,
            ).only("id", "created_on", "organization_id"),
            id=box_id,
        )

        _, measurements = select_measurement_export_data(
            boxes=Box.objects.filter(id=box.id),
            date_from=date_from,
            date_to=date_to,
            zone_ids=serializer.validated_data["zones"],
            include_other_zones=serializer.validated_data["include_other_zones"],
        )
        # The trend window is narrower than the box's history: the chain of
        # every canonical record keeps the first loaded record's period
        # anchored to its real previous record.
        measurements = list(measurements)
        annotate_record_period_temperatures(
            box, measurements, chain_days=canonical_record_days(box.id)
        )
        locations = (
            box.locations.filter(
                starts_at__date__lte=date_to,
                thermal_zone__organization_id=box.organization_id,
            )
            .filter(
                Q(ends_at__isnull=True, end_date_unknown=False)
                | Q(ends_at__date__gte=date_from)
                | Q(end_date_unknown=True),
            )
            .select_related("thermal_zone")
            .order_by("starts_at")
        )
        movements = (
            box.movements.filter(
                moved_at__date__gte=date_from,
                moved_at__date__lte=date_to,
            )
            .select_related(
                "from_thermal_zone",
                "to_thermal_zone",
                "user",
            )
            .order_by("moved_at")
        )

        return Response(
            {
                "id": box.id,
                "biological_measurements": BiologicalMeasurementSerializer(
                    measurements,
                    many=True,
                    context={"request": request},
                ).data,
                "locations": BoxLocationSerializer(locations, many=True).data,
                "movements": BoxMovementSerializer(movements, many=True).data,
            }
        )


class WeeklyMeasurementCSVExportAPIView(APIView):
    """Export biological measurements in the historical weekly wide format."""

    def get(self, request):
        filters = _get_validated_export_filters(request)
        boxes = _get_filtered_export_boxes(request, filters)

        if not boxes.exists():
            return Response(
                {"detail": "Aucune boîte ne correspond aux filtres sélectionnés."},
                status=400,
            )

        csv_content, metadata = build_weekly_measurement_csv(
            boxes=boxes,
            date_from=filters.get("date_from"),
            date_to=filters.get("date_to"),
            zone_ids=filters["zones"],
            include_other_zones=filters["include_other_zones"],
        )
        if metadata["box_count"] == 0:
            return Response(
                {
                    "detail": "Aucun relevé ne correspond aux filtres et à la période sélectionnés."
                },
                status=400,
            )
        filename = f"polypbase_suivi_{date.today():%Y%m%d}.csv"
        recorded_filters = {
            key: value.isoformat() if hasattr(value, "isoformat") else value
            for key, value in filters.items()
            if value not in (None, [], "")
        }

        exported_organization_ids = list(
            boxes.filter(id__in=metadata["box_ids"])
            .values_list("organization_id", flat=True)
            .distinct()
        )
        # The export record and its audit entry commit together, and only while
        # the locations they name are locked (see _lock_recorded_export_zones).
        with transaction.atomic():
            recorded_zone_ids = _lock_recorded_export_zones(
                filters["zones"], exported_organization_ids
            )
            for organization_id in exported_organization_ids:
                organization_filters = dict(recorded_filters)
                if filters["zones"]:
                    organization_filters["zones"] = recorded_zone_ids.get(
                        organization_id, []
                    )
                DataExport.objects.create(
                    organization_id=organization_id,
                    export_type=DataExport.ExportType.MEASUREMENTS,
                    file_format=DataExport.FileFormat.CSV,
                    filters=organization_filters,
                    file_name=filename,
                    user=request.user,
                )
                AuditLog.objects.create(
                    organization_id=organization_id,
                    user=request.user,
                    action=AuditLog.Action.EXPORT,
                    object_type="measurements",
                    object_id=filename,
                    description="Weekly biological measurement CSV export",
                    metadata={
                        **organization_filters,
                        "box_count": metadata["box_count"],
                        "measurement_count": metadata["measurement_count"],
                        "week_count": metadata["week_count"],
                    },
                )

        response = HttpResponse(
            f"\ufeff{csv_content}",
            content_type="text/csv; charset=utf-8",
        )
        response["Content-Disposition"] = f'attachment; filename="{filename}"'
        return response


class WeeklyMeasurementPreviewAPIView(APIView):
    """Return aggregated values used by the export preview chart."""

    def get(self, request):
        filters = _get_validated_export_filters(request)
        boxes = _get_filtered_export_boxes(request, filters)

        if not boxes.exists():
            return Response(
                {
                    "points": [],
                    "metadata": {
                        "box_count": 0,
                        "measurement_count": 0,
                        "week_count": 0,
                        "date_from": None,
                        "date_to": None,
                    },
                }
            )

        return Response(
            build_weekly_measurement_preview(
                boxes=boxes,
                date_from=filters.get("date_from"),
                date_to=filters.get("date_to"),
                zone_ids=filters["zones"],
                include_other_zones=filters["include_other_zones"],
            )
        )


class MeasurementExportEligibleBoxesAPIView(APIView):
    """Return boxes that have at least one measurement matching the export scope."""

    def get(self, request):
        filters = _get_validated_export_filters(request)
        boxes = _get_filtered_export_boxes(request, filters)
        box_ids, measurement_count, latest_measurement_on_by_box = (
            get_measurement_export_eligibility(
                boxes=boxes,
                date_from=filters.get("date_from"),
                date_to=filters.get("date_to"),
                zone_ids=filters["zones"],
                include_other_zones=filters["include_other_zones"],
            )
        )
        return Response(
            {
                "box_ids": box_ids,
                "measurement_count": measurement_count,
                "latest_measurement_on_by_box": latest_measurement_on_by_box,
            }
        )


def _lock_recorded_export_zones(zone_ids, organization_ids):
    """Selected location ids that may be recorded, per exported institution.

    A recorded export that names a location is part of that location's history:
    permanent location deletion refuses it. The named locations are locked
    FOR NO KEY UPDATE (the mode box creation and intents use), in id order,
    until the record and its audit commit. This conflicts with the deletion's
    FOR UPDATE lock, so a location being deleted
    is either still present here (and its deletion then refused) or already
    gone. An id that names no location of the institution is not recorded; it
    selected no measurement, so the exported file is unchanged.
    """
    if not zone_ids:
        return {}
    zones = (
        ThermalZone.objects.select_for_update(no_key=True)
        .filter(pk__in=zone_ids, organization_id__in=organization_ids)
        .order_by("pk")
        .values_list("pk", "organization_id")
    )
    organization_by_zone = dict(zones)
    recorded = {}
    for zone_id in zone_ids:
        organization_id = organization_by_zone.get(zone_id)
        if organization_id is not None:
            recorded.setdefault(organization_id, []).append(zone_id)
    return recorded


def _get_validated_export_filters(request):
    serializer = MeasurementExportFilterSerializer(data=request.query_params)
    serializer.is_valid(raise_exception=True)
    return serializer.validated_data


def _get_filtered_export_boxes(request, filters):
    authorized_organization_ids = set(get_authorized_organization_ids(request.user))
    active_organization_ids = set(get_active_organization_ids(request))
    requested_organization_ids = filters.get("organizations")
    organization_ids = (
        active_organization_ids
        if requested_organization_ids is None
        else set(requested_organization_ids)
    )
    if organization_ids - authorized_organization_ids:
        raise PermissionDenied(
            "This user cannot export data from the requested organization."
        )
    if organization_ids - active_organization_ids:
        raise PermissionDenied(
            "This export must stay inside the selected organization."
        )
    boxes = Box.objects.filter(
        organization_id__in=organization_ids, merged_into__isnull=True
    )
    return _apply_measurement_export_filters(boxes, filters)


def _apply_measurement_export_filters(boxes, filters):
    if filters["species"]:
        boxes = boxes.filter(strain__species_id__in=filters["species"])
    if filters["strains"]:
        boxes = boxes.filter(strain_id__in=filters["strains"])
    if filters["boxes"]:
        boxes = boxes.filter(id__in=filters["boxes"])
    return boxes.distinct()
