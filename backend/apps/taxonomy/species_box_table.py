"""Read-only projection shared by both species page entries."""

from django.db.models import Max, Min, OuterRef, Subquery

from apps.cultures.models import Box
from apps.cultures.zone_visibility import visible_zone
from apps.measurements.models import BiologicalMeasurement


def species_box_table(organization, species_id):
    """Return table rows for an already authorized institution and species."""
    canonical = BiologicalMeasurement.objects.canonical().filter(box_id=OuterRef("pk"))
    dates = (
        canonical.order_by()
        .values("box_id")
        .annotate(first=Min("measured_on"), last=Max("measured_on"))
    )
    latest = canonical.order_by("-week_start", "-created_at", "-pk")
    # The table only needs date bounds and two counts, not full measurement
    # serializers, observer details, or the effective polyp-state history.
    # The canonical polyp count is non-null, so NULL here means no reading.
    boxes = (
        Box.objects.filter(
            organization=organization,
            strain__species_id=species_id,
            merged_into__isnull=True,
        )
        .select_related("thermal_zone")
        .only(
            "global_code",
            "status",
            "organization_id",
            "strain_id",
            "thermal_zone__name",
            "thermal_zone__organization_id",
        )
        .annotate(
            first_measurement_on=Subquery(dates.values("first")),
            last_measurement_on=Subquery(dates.values("last")),
            latest_polyps=Subquery(latest.values("polyp_count")[:1]),
            latest_ephyrae=Subquery(latest.values("ephyrae_count")[:1]),
        )
        .order_by("global_code")
    )
    rows = []
    for box in boxes:
        zone = visible_zone(box.thermal_zone, organization.pk)
        rows.append(
            {
                "id": box.pk,
                "global_code": box.global_code,
                "status": box.status,
                "organization": {"id": organization.pk},
                "strain": {"id": box.strain_id},
                "thermal_zone": {"id": zone.pk, "name": zone.name} if zone else None,
                "first_measurement_on": box.first_measurement_on,
                "last_measurement_on": box.last_measurement_on,
                "latest_measurement": {
                    "polyp_count": box.latest_polyps,
                    "ephyrae_count": box.latest_ephyrae,
                }
                if box.latest_polyps is not None
                else None,
            }
        )
    return rows
