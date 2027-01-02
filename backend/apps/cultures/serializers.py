import re
from collections import defaultdict
from collections.abc import Mapping
from datetime import date, timedelta
from decimal import Decimal
from functools import cached_property


from django.db.models import (
    BigIntegerField,
    F,
    Max,
    Min,
    Prefetch,
    prefetch_related_objects,
)
from django.db.models.manager import BaseManager
from django.forms import ModelChoiceField
from django.utils import timezone
from django.utils.translation import gettext_lazy as _
from rest_framework import serializers

from apps.accounts.identity import readable_user_identity_label, serialize_user_identity
from apps.accounts.models import OrganizationMembership, UserPreference
from apps.accounts.permissions import (
    get_active_organization_from_request,
    user_can_write_lab_data,
)
from apps.audit.models import AuditLog
from apps.cultures import qr
from apps.cultures.label_printing import box_label_to_print_reason
from apps.cultures.models import (
    Box,
    BoxDnaValidation,
    BoxLocalIdAlias,
    BoxLocation,
    BoxMovement,
    BoxTransfer,
    IdentificationTag,
    LocationBlock,
    SubcultureEvent,
    ThermalZone,
)
from apps.measurements.models import (
    BiologicalMeasurement,
    Probe,
    SalinityMeasurement,
)

# Keep the existing public import path without limiting other serializer exports.
from apps.measurements.serializers import (
    BiologicalMeasurementCreateSerializer as BiologicalMeasurementCreateSerializer,
)
from apps.measurements.probe_readings import (
    probe_monitoring_status,
    zone_probe_monitoring,
)
from apps.measurements.thermal_control import (
    probe_observation_time,
    zone_thermal_control,
)
from apps.measurements.services import (
    get_active_measurement_role,
    get_measurement_editability,
)
from apps.organizations.models import Organization
from apps.organizations.serializers import OrganizationSummarySerializer
from apps.taxonomy.models import Species, Strain
from apps.taxonomy.scoping import eligible_strains
from .observer_photos import observer_photo_urls
from .polyp_state import (
    current_state_prefetches,
    current_polyp_total,
    resolve_current_polyp_state,
)
from .record_period_temperature import annotate_record_period_temperatures
from .temperature_history import (
    MAX_TEMPERATURE_RANGE_DAYS,
    box_temperature_queryset,
    has_merged_identity,
    location_provenance_conflicts,
    temperature_history_point,
    temperature_support_periods,
)
from .zone_visibility import visible_zone

# The historical import stamped existing boxes with its execution date rather
# than their original creation date. The inventory uses their first measurement.
HISTORICAL_BOX_IMPORT_DATE = date(2026, 7, 3)
BOX_INVENTORY_BATCH_MAX_ITEMS = 500


#: Salinity can reach the serializer as a Decimal (model field, PostgreSQL) or
#: as a float (subquery annotation on SQLite). Render it through a real
#: DecimalField so the API always answers the same way ("35.00"), whatever the
#: database.
_SALINITY_FIELD = serializers.DecimalField(max_digits=5, decimal_places=2)


def _render_salinity(value):
    if value is None:
        return None
    return _SALINITY_FIELD.to_representation(Decimal(str(value)))


class SpeciesSummarySerializer(serializers.ModelSerializer):
    class Meta:
        model = Species
        fields = ["id", "scientific_name", "common_name", "genus_species_code"]


class StrainSummarySerializer(serializers.ModelSerializer):
    species = SpeciesSummarySerializer(read_only=True)

    class Meta:
        model = Strain
        fields = ["id", "code", "number", "origin_code", "species"]


class NamedStrainSummarySerializer(StrainSummarySerializer):
    name = serializers.SerializerMethodField(allow_null=True)

    class Meta(StrainSummarySerializer.Meta):
        fields = StrainSummarySerializer.Meta.fields + ["name"]

    def get_name(self, obj):
        return self.context["box_strain_names"].get(obj.pk)


class ThermalZoneSummarySerializer(serializers.ModelSerializer):
    class Meta:
        model = ThermalZone
        fields = ["id", "name", "zone_type", "target_temperature_c", "is_active"]


class IdentificationTagSerializer(serializers.ModelSerializer):
    class Meta:
        model = IdentificationTag
        fields = ["id", "tag_type", "code", "url", "is_active"]


class BoxLocationSerializer(serializers.ModelSerializer):
    thermal_zone = ThermalZoneSummarySerializer(read_only=True)

    class Meta:
        model = BoxLocation
        fields = [
            "id",
            "thermal_zone",
            "starts_at",
            "ends_at",
            "end_date_unknown",
            "notes",
        ]


class BoxMovementSerializer(serializers.ModelSerializer):
    from_thermal_zone = serializers.SerializerMethodField()
    to_thermal_zone = serializers.SerializerMethodField()
    user = serializers.SerializerMethodField()
    user_identity = serializers.SerializerMethodField()
    has_origin_link = serializers.SerializerMethodField()
    has_destination_link = serializers.SerializerMethodField()

    class Meta:
        model = BoxMovement
        fields = [
            "id",
            "kind",
            "from_thermal_zone",
            "to_thermal_zone",
            "moved_at",
            "iso_week_start",
            "revision",
            "notes",
            "user",
            "user_identity",
            "has_origin_link",
            "has_destination_link",
        ]

    def _zone_payload(self, movement, zone):
        zone = visible_zone(zone, movement.box.organization_id)
        return ThermalZoneSummarySerializer(zone).data if zone else None

    def get_from_thermal_zone(self, obj):
        return self._zone_payload(obj, obj.from_thermal_zone)

    def get_to_thermal_zone(self, obj):
        return self._zone_payload(obj, obj.to_thermal_zone)

    # Whether the movement recorded the periods it wrote; the ids stay private.
    def get_has_origin_link(self, obj):
        return obj.origin_location_id is not None

    def get_has_destination_link(self, obj):
        return obj.destination_location_id is not None

    def get_user(self, obj):
        return obj.user.get_username() if obj.user else None

    def get_user_identity(self, obj):
        return serialize_user_identity(obj.user)


OBSERVER_PHOTO_URLS_CONTEXT = "observer_photo_urls"


def with_observer_photo_urls(context, *, organization, measurements):
    """Return ``context`` with the box page's batched observer photo URLs."""
    request = context.get("request")
    return {
        **context,
        OBSERVER_PHOTO_URLS_CONTEXT: observer_photo_urls(
            viewer=request.user if request else None,
            organization=organization,
            measurements=measurements,
        ),
    }


def _environment_source_key(measurement):
    if measurement.environment_source_box_id is None:
        return None
    if hasattr(measurement, "visible_environment_source_box_id"):
        source_id = measurement.visible_environment_source_box_id
        if source_id is not None:
            return source_id, measurement.measurement_organization_id
        return None
    # Freshly written instances and direct serializer callers may not be annotated.
    organization_id = measurement.box.organization_id
    if measurement.environment_source_box.organization_id == organization_id:
        return measurement.environment_source_box_id, organization_id
    return None


def cache_measurement_environment_locations(measurements, cache):
    """Batch visible source periods for already authorized measurements."""
    measurements = list(measurements)
    unannotated = [
        entry
        for entry in measurements
        if entry.environment_source_box_id is not None
        and not hasattr(entry, "visible_environment_source_box_id")
    ]
    prefetch_related_objects(unannotated, "box", "environment_source_box")
    missing = {
        key
        for entry in measurements
        if (key := _environment_source_key(entry)) is not None
    } - cache.keys()
    if not missing:
        return
    cache.update((key, []) for key in missing)
    locations = (
        BoxLocation.objects.filter(
            box_id__in={source_id for source_id, _ in missing},
            thermal_zone__organization_id=F("box__organization_id"),
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    )
    serializer = BoxLocationSerializer()
    for location in locations:
        key = (location.box_id, location.thermal_zone.organization_id)
        if key in missing:
            cache[key].append(serializer.to_representation(location))


class _BiologicalMeasurementListSerializer(serializers.ListSerializer):
    def to_representation(self, data):
        rows = list(data.all() if isinstance(data, BaseManager) else data)
        cache_measurement_environment_locations(
            rows, self.context.setdefault("environment_locations_by_source", {})
        )
        return super().to_representation(rows)


class BiologicalMeasurementSerializer(serializers.ModelSerializer):
    week_start = serializers.DateField(read_only=True)
    user = serializers.SerializerMethodField()
    user_identity = serializers.SerializerMethodField()
    original_observer_identity = serializers.SerializerMethodField()
    original_observer_display = serializers.SerializerMethodField()
    imported_by_identity = serializers.SerializerMethodField()
    imported_by_display = serializers.SerializerMethodField()
    can_edit = serializers.SerializerMethodField()
    edit_deadline = serializers.SerializerMethodField()
    edit_restriction = serializers.SerializerMethodField()
    environment_source_box = serializers.SerializerMethodField()
    environment_locations = serializers.SerializerMethodField()
    period_temperature = serializers.SerializerMethodField()
    # Box page only: the field exists only when the serving view puts the
    # batched ``observer_photo_urls`` map in the context. Exports, sharing,
    # labels and every other reader of this serializer never contain it.
    original_observer_photo_url = serializers.SerializerMethodField()

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if OBSERVER_PHOTO_URLS_CONTEXT not in self.context:
            data.pop("original_observer_photo_url", None)
        return data

    def get_original_observer_photo_url(self, obj):
        urls = self.context.get(OBSERVER_PHOTO_URLS_CONTEXT)
        if (
            not urls
            or obj.observer_status != BiologicalMeasurement.ObserverStatus.KNOWN
        ):
            return None
        return urls.get(obj.original_observer_id)

    def get_period_temperature(self, obj):
        # Serving views attach the computation to the records they serialize;
        # a context without periods (the box list's latest reading) reports
        # null rather than running a hidden per-record query.
        return getattr(obj, "period_temperature", None)

    class Meta:
        model = BiologicalMeasurement
        list_serializer_class = _BiologicalMeasurementListSerializer
        fields = [
            "id",
            "measured_on",
            "week_start",
            "temporal_precision",
            "duplicate_of",
            "environment_source_box",
            "environment_locations",
            "polyp_count",
            "polyp_count_estimated",
            "ephyrae_count",
            "ephyrae_count_estimated",
            "strobila_count",
            "salinity_psu",
            "culture_status",
            "needs_attention",
            "notes",
            "user",
            "user_identity",
            "observer_status",
            "original_observer_identity",
            "original_observer_display",
            "original_observer_photo_url",
            "origin",
            "import_format",
            "imported_by_identity",
            "imported_by_display",
            "created_at",
            "can_edit",
            "edit_deadline",
            "edit_restriction",
            "period_temperature",
        ]
        read_only_fields = [
            "id",
            "user",
            "user_identity",
            "observer_status",
            "temporal_precision",
            "duplicate_of",
            "environment_source_box",
            "environment_locations",
            "origin",
            "import_format",
            "created_at",
            "can_edit",
            "edit_deadline",
            "edit_restriction",
            "period_temperature",
        ]

    def get_user(self, obj):
        return obj.user.get_username() if obj.user else None

    def get_user_identity(self, obj):
        return serialize_user_identity(obj.user)

    def get_original_observer_identity(self, obj):
        return serialize_user_identity(obj.original_observer)

    def get_original_observer_display(self, obj):
        return readable_user_identity_label(obj.original_observer)

    def get_imported_by_identity(self, obj):
        return serialize_user_identity(obj.imported_by)

    def get_imported_by_display(self, obj):
        return readable_user_identity_label(obj.imported_by)

    def get_environment_source_box(self, obj):
        key = _environment_source_key(obj)
        return key[0] if key is not None else None

    def get_environment_locations(self, obj):
        """Return recorded source periods only; null means no visible source."""
        key = _environment_source_key(obj)
        if key is None:
            return None
        cache = self.context.setdefault("environment_locations_by_source", {})
        if key not in cache:
            cache_measurement_environment_locations([obj], cache)
        return cache[key]

    def get_can_edit(self, obj):
        return self._editability(obj)["can_edit"]

    def get_edit_deadline(self, obj):
        return self._editability(obj)["edit_deadline"]

    def get_edit_restriction(self, obj):
        return self._editability(obj)["edit_restriction"]

    def _editability(self, obj):
        cache = self.context.setdefault("measurement_editability", {})
        if obj.pk not in cache:
            request = self.context.get("request")
            user = request.user if request else None
            role_by_organization = self.context.get("measurement_role_by_organization")
            if role_by_organization is None:
                role_by_organization = {}
                if user and user.is_authenticated:
                    role_by_organization = dict(
                        OrganizationMembership.objects.filter(
                            user=user,
                            is_active=True,
                        ).values_list("organization_id", "role")
                    )
                self.context["measurement_role_by_organization"] = role_by_organization
            cache[obj.pk] = get_measurement_editability(
                user=user,
                measurement=obj,
                role=role_by_organization.get(obj.box.organization_id),
            )
        return cache[obj.pk]


class BoxThermalZoneSummarySerializer(ThermalZoneSummarySerializer):
    def get_attribute(self, box):
        return visible_zone(super().get_attribute(box), box.organization_id)


class _LabelSpeciesSerializer(SpeciesSummarySerializer):
    class Meta(SpeciesSummarySerializer.Meta):
        fields = ["id", "scientific_name"]


class _LabelStrainSerializer(NamedStrainSummarySerializer):
    class Meta(NamedStrainSummarySerializer.Meta):
        fields = ["code", "name"]


class _LabelZoneSerializer(BoxThermalZoneSummarySerializer):
    class Meta(BoxThermalZoneSummarySerializer.Meta):
        fields = ["id", "name"]


class _LabelOrganizationSerializer(serializers.Serializer):
    id = serializers.IntegerField(source="organization_id", read_only=True)


class BoxLabelPrintConfirmationSerializer(serializers.Serializer):
    request_id = serializers.UUIDField()
    box_ids = serializers.ListField(
        child=serializers.IntegerField(min_value=1), allow_empty=False
    )

    def validate_box_ids(self, value):
        if len(value) != len(set(value)):
            raise serializers.ValidationError("Box IDs must be unique.")
        return value


class BoxLabelSerializer(serializers.ModelSerializer):
    organization = _LabelOrganizationSerializer(source="*", read_only=True)
    species = _LabelSpeciesSerializer(source="strain.species", read_only=True)
    strain = _LabelStrainSerializer(read_only=True)
    thermal_zone = _LabelZoneSerializer(read_only=True, allow_null=True)
    to_print = serializers.SerializerMethodField()
    to_print_reason = serializers.SerializerMethodField()

    def _to_print_reason(self, box):
        state = next(
            (
                item
                for item in getattr(box, "_label_print_states", ())
                if item.organization_id == box.organization_id
            ),
            None,
        )
        strain_name = self.context["box_label_strain_names"].get(box.pk)
        return box_label_to_print_reason(box, strain_name, state)

    def get_to_print(self, box):
        return self._to_print_reason(box) is not None

    def get_to_print_reason(self, box):
        return self._to_print_reason(box)

    class Meta:
        model = Box
        fields = [
            "id",
            "global_code",
            "local_code",
            "status",
            "organization",
            "species",
            "strain",
            "thermal_zone",
            "to_print",
            "to_print_reason",
        ]


class BoxListSerializer(serializers.ModelSerializer):
    organization = OrganizationSummarySerializer(read_only=True)
    species = SpeciesSummarySerializer(source="strain.species", read_only=True)
    strain = StrainSummarySerializer(read_only=True)
    thermal_zone = BoxThermalZoneSummarySerializer(read_only=True, allow_null=True)
    latest_measurement = serializers.SerializerMethodField()
    first_measurement_on = serializers.SerializerMethodField()
    last_measurement_on = serializers.SerializerMethodField()
    latest_salinity_psu = serializers.SerializerMethodField()
    current_location_started_at = serializers.SerializerMethodField()
    current_polyp_state = serializers.SerializerMethodField()
    former_codes = serializers.SerializerMethodField()
    # Permanent physical identity; NULL until initialized. Read-only: no API
    # accepts a Global ID as input to create, reassign or merge a Box.
    global_id = serializers.UUIDField(source="global_identity_id", read_only=True)
    # Read-only here: admins change it through the dedicated planned weekday endpoint.
    planned_weekday = serializers.IntegerField(read_only=True)

    class Meta:
        model = Box
        fields = [
            "id",
            "global_id",
            "global_code",
            "previous_global_code",
            "former_codes",
            "local_code",
            "box_number",
            "status",
            "organization",
            "species",
            "strain",
            "thermal_zone",
            "created_on",
            "entered_on",
            "first_measurement_on",
            "last_measurement_on",
            "latest_measurement",
            "latest_salinity_psu",
            "current_location_started_at",
            "current_polyp_state",
            "planned_weekday",
        ]

    @cached_property
    def _latest_measurement_serializer(self):
        return BiologicalMeasurementSerializer(context=self.context)

    def _measurement_date(self, obj, name):
        annotation = f"{name}_annotation"
        if hasattr(obj, annotation):
            value = getattr(obj, annotation)
        else:
            # Relation prefetches can contain only the latest row, not history.
            # One cached aggregate keeps bare/detail objects correct and bounded.
            if not hasattr(obj, "_measurement_date_bounds"):
                obj._measurement_date_bounds = (
                    BiologicalMeasurement.objects.canonical()
                    .filter(
                        box_id=obj.pk,
                    )
                    .aggregate(
                        first_measurement_on=Min("measured_on"),
                        last_measurement_on=Max("measured_on"),
                    )
                )
            value = obj._measurement_date_bounds[name]
        return value.isoformat() if value is not None else None

    def get_first_measurement_on(self, obj):
        return self._measurement_date(obj, "first_measurement_on")

    def get_last_measurement_on(self, obj):
        return self._measurement_date(obj, "last_measurement_on")

    def get_current_polyp_state(self, obj):
        return resolve_current_polyp_state(obj)

    def get_former_codes(self, obj):
        aliases = getattr(obj, "list_local_id_aliases", None)
        if aliases is None:
            aliases = _prefetched_list(obj, "local_id_aliases")
        if aliases is None:
            prefetched_by_box = self.context.get("box_list_local_id_aliases")
            if prefetched_by_box is not None:
                aliases = prefetched_by_box.get(obj.pk, ())
        codes = []
        seen = {obj.global_code} if obj.global_code else set()
        if obj.previous_global_code and obj.previous_global_code not in seen:
            seen.add(obj.previous_global_code)
            codes.append(obj.previous_global_code)
        for alias in aliases or ():
            if alias.code and alias.code not in seen:
                seen.add(alias.code)
                codes.append(alias.code)
        return codes

    def get_current_location_started_at(self, obj):
        if hasattr(obj, "current_location_started_at_annotation"):
            return obj.current_location_started_at_annotation

        locations = _prefetched_list(obj, "locations")
        if locations is None:
            return None
        location = next(
            (
                item
                for item in locations
                if item.thermal_zone_id == obj.thermal_zone_id
                and item.ends_at is None
                and not item.end_date_unknown
            ),
            None,
        )
        return location.starts_at if location else None

    def get_latest_measurement(self, obj):
        measurements = getattr(obj, "list_latest_measurements", None)
        if measurements is None:
            measurements = _prefetched_list(obj, "biological_measurements")
        if measurements is not None:
            measurement = next(
                (m for m in measurements if m.duplicate_of_id is None), None
            )
        else:
            measurement = (
                obj.biological_measurements.canonical()
                .order_by("-week_start", "-created_at", "-pk")
                .first()
            )
        return (
            self._latest_measurement_serializer.to_representation(measurement)
            if measurement
            else None
        )

    def get_latest_salinity_psu(self, obj):
        # Salinity is entered per measurement but rarely changes, so we surface
        # the most recent measurement that actually recorded one. This keeps the
        # value visible even when later measurements leave salinity blank.
        annotated = getattr(obj, "latest_salinity_annotation", None)
        if hasattr(obj, "latest_salinity_annotation"):
            return _render_salinity(annotated) if annotated is not None else None

        measurements = _prefetched_list(obj, "biological_measurements")
        if measurements is not None:
            for measurement in measurements:  # ordered most-recent first
                if (
                    measurement.duplicate_of_id is None
                    and measurement.salinity_psu is not None
                ):
                    return _render_salinity(measurement.salinity_psu)
            return None

        latest = (
            obj.biological_measurements.canonical()
            .filter(salinity_psu__isnull=False)
            .order_by("-week_start", "-created_at", "-pk")
            .first()
        )
        return _render_salinity(latest.salinity_psu) if latest else None


class BoxInventorySerializer(serializers.ModelSerializer):
    species = SpeciesSummarySerializer(source="strain.species", read_only=True)
    thermal_zone = BoxThermalZoneSummarySerializer(read_only=True, allow_null=True)
    inventory_created_on = serializers.SerializerMethodField()
    latest_measurement = serializers.SerializerMethodField()
    last_location = serializers.SerializerMethodField()
    current_polyp_state = serializers.SerializerMethodField()

    def get_current_polyp_state(self, obj):
        return resolve_current_polyp_state(obj)

    class Meta:
        model = Box
        fields = [
            "id",
            "global_code",
            "local_code",
            "status",
            "species",
            "thermal_zone",
            "created_on",
            "inventory_created_on",
            "latest_measurement",
            "last_location",
            "current_polyp_state",
        ]

    # PERF: Reuse nested serializers across rows on a page so DRF builds their
    # field maps once per request instead of once per box.
    @cached_property
    def _latest_measurement_serializer(self):
        return BiologicalMeasurementSerializer(context=self.context)

    @cached_property
    def _last_location_serializer(self):
        return BoxLocationSerializer()

    def get_inventory_created_on(self, obj):
        annotated_date = getattr(obj, "inventory_created_on_annotation", None)
        if annotated_date is not None:
            return annotated_date.isoformat()

        if obj.created_on != HISTORICAL_BOX_IMPORT_DATE:
            return obj.created_on.isoformat()

        if hasattr(obj, "first_measurement_on_annotation"):
            first_measurement_on = obj.first_measurement_on_annotation
        else:
            first_measurement_on = (
                obj.biological_measurements.canonical()
                .order_by(
                    "measured_on",
                    "created_at",
                )
                .values_list("measured_on", flat=True)
                .first()
            )
        return (first_measurement_on or obj.created_on).isoformat()

    def get_latest_measurement(self, obj):
        measurements = getattr(obj, "list_latest_measurements", None)
        if measurements is None:
            measurements = _prefetched_list(obj, "biological_measurements")
        if measurements is not None:
            measurement = next(
                (m for m in measurements if m.duplicate_of_id is None), None
            )
        else:
            measurement = (
                obj.biological_measurements.canonical()
                .order_by(
                    "-week_start",
                    "-created_at",
                    "-pk",
                )
                .first()
            )
        return (
            self._latest_measurement_serializer.to_representation(measurement)
            if measurement
            else None
        )

    def get_last_location(self, obj):
        locations = getattr(obj, "inventory_last_locations", None)
        if locations is not None:
            location = next(iter(locations), None)
        else:
            location = (
                obj.locations.filter(thermal_zone__organization_id=obj.organization_id)
                .select_related("thermal_zone")
                .order_by(
                    "-starts_at",
                    "-id",
                )
                .first()
            )
        if (
            location is None
            or visible_zone(location.thermal_zone, obj.organization_id) is None
        ):
            return None
        return self._last_location_serializer.to_representation(location)


class BoxTemperatureHistoryQuerySerializer(serializers.Serializer):
    start = serializers.DateField(input_formats=["%Y-%m-%d"])
    end = serializers.DateField(input_formats=["%Y-%m-%d"])

    def validate(self, attrs):
        for field in ("start", "end"):
            if not re.fullmatch(
                r"[0-9]{4}-[0-9]{2}-[0-9]{2}", self.initial_data[field]
            ):
                raise serializers.ValidationError({field: _("Use YYYY-MM-DD format.")})
        if attrs["end"] < attrs["start"]:
            raise serializers.ValidationError(
                {"end": _("End must be on or after start.")}
            )
        if (attrs["end"] - attrs["start"]).days >= MAX_TEMPERATURE_RANGE_DAYS:
            raise serializers.ValidationError(
                {
                    "end": _("The date range must not exceed 366 days, inclusive."),
                }
            )
        return attrs


class BoxDnaValidationSerializer(serializers.ModelSerializer):
    created_by = serializers.SerializerMethodField()

    class Meta:
        model = BoxDnaValidation
        fields = ["id", "evidence_url", "created_by", "created_at", "revision"]
        read_only_fields = fields

    def get_created_by(self, obj):
        return readable_user_identity_label(obj.created_by) or ""


class BoxDnaValidationCreateSerializer(serializers.Serializer):
    evidence_url = serializers.URLField(max_length=2000, trim_whitespace=True)

    def validate_evidence_url(self, value):
        from django.core.validators import URLValidator

        URLValidator(schemes=["http", "https"])(value)
        return value


class BoxDnaValidationUpdateSerializer(BoxDnaValidationCreateSerializer):
    expected_revision = serializers.IntegerField(min_value=1, required=True)


class BoxDnaValidationRevokeSerializer(serializers.Serializer):
    expected_revision = serializers.IntegerField(min_value=1, required=True)


class BoxDetailSerializer(BoxListSerializer):
    thermal_zone = serializers.SerializerMethodField()
    dna_validation = serializers.SerializerMethodField()
    can_edit_dna_validation = serializers.SerializerMethodField()

    def get_dna_validation(self, obj):
        validation = (
            obj.dna_validations.filter(revoked_at__isnull=True)
            .select_related("created_by")
            .first()
        )
        return BoxDnaValidationSerializer(validation).data if validation else None

    def get_can_edit_dna_validation(self, obj):
        from .dna_validation import can_edit_dna_validation

        request = self.context.get("request")
        return bool(
            request
            and obj.status != Box.Status.TRANSFERRED
            and can_edit_dna_validation(
                user=request.user,
                organization=obj.organization,
            )
        )

    # Read-only: whether PATCH /api/boxes/<id>/details/ would accept this actor.
    can_edit_details = serializers.SerializerMethodField()

    def get_can_edit_details(self, obj):
        from .box_details import can_edit_box_details

        request = self.context.get("request")
        if (
            request is None
            or obj.merged_into_id is not None
            or obj.status == Box.Status.TRANSFERRED
        ):
            return False
        # Every detail response is scoped to the active institution, as the write.
        return can_edit_box_details(
            user=request.user,
            organization=obj.organization,
            role=self._active_role(obj),
        )

    # Read-only: whether that PATCH would also accept a new entry date. A Box
    # created by a transplant keeps the transplant date as its entry date.
    can_edit_entered_on = serializers.SerializerMethodField()

    def get_can_edit_entered_on(self, obj):
        from .box_details import is_created_by_transplant

        return self.get_can_edit_details(obj) and not is_created_by_transplant(obj)

    # Read-only: whether POST /api/boxes/<id>/movements/ (past insertion)
    # would accept this actor. The service rechecks it under the box lock.
    can_insert_movement = serializers.SerializerMethodField()

    def get_can_insert_movement(self, obj):
        from .box_details import can_edit_box_details

        request = self.context.get("request")
        if (
            request is None
            or not request.user.is_active
            or obj.merged_into_id is not None
            or obj.status == Box.Status.TRANSFERRED
        ):
            return False
        # Same rule as the insertion: user_can_administer_organization, here
        # with the membership role already read for this box.
        return can_edit_box_details(
            user=request.user,
            organization=obj.organization,
            role=self._active_role(obj),
        )

    def _active_role(self, obj):
        # One membership lookup per box, shared by the role-based capabilities.
        roles = self.__dict__.setdefault("_active_roles", {})
        if obj.pk not in roles:
            roles[obj.pk] = get_active_measurement_role(
                user=self.context["request"].user, organization=obj.organization
            )
        return roles[obj.pk]

    tags = IdentificationTagSerializer(many=True, read_only=True)
    temperature_history = serializers.SerializerMethodField()
    lineage = serializers.SerializerMethodField()
    locations = serializers.SerializerMethodField()
    movements = serializers.SerializerMethodField()
    biological_measurements = serializers.SerializerMethodField()
    duplicate_measurements = serializers.SerializerMethodField()
    identity_history = serializers.SerializerMethodField()
    location_conflicts = serializers.SerializerMethodField()
    scan_url = serializers.SerializerMethodField()
    qr_image_url = serializers.SerializerMethodField()
    can_create_measurement = serializers.SerializerMethodField()
    biological_timeline = serializers.SerializerMethodField()
    incoming_subcultures = serializers.SerializerMethodField()

    def get_thermal_zone(self, obj):
        zone = visible_zone(obj.thermal_zone, obj.organization_id)
        return ThermalZoneSummarySerializer(zone).data if zone else None

    def get_locations(self, obj):
        locations = _prefetched_list(obj, "locations")
        if locations is None:
            locations = obj.locations.select_related("thermal_zone")
        return _box_location_payload(obj, locations)

    def get_movements(self, obj):
        movements = _prefetched_list(obj, "movements")
        if movements is None:
            movements = obj.movements.select_related(
                "from_thermal_zone", "to_thermal_zone", "user"
            ).order_by("-moved_at", "-pk")
        return BoxMovementSerializer(movements, many=True).data

    def _measurements_with_period_temperatures(self, obj):
        # Resolve the canonical records once per box: the measurements, the
        # embedded timeline entries, and any other serializer field iterating
        # the prefetched relation share the annotated objects, keeping the
        # period computation and its two series queries fixed.
        readings = getattr(obj, "_period_temperature_readings", None)
        if readings is None:
            readings = _prefetched_list(obj, "biological_measurements")
            if readings is None:
                readings = list(
                    obj.biological_measurements.canonical()
                    .with_visible_environment_source()
                    .select_related("user", "original_observer", "imported_by")
                )
            annotate_record_period_temperatures(obj, readings)
            obj._period_temperature_readings = readings
        return readings

    def to_representation(self, instance):
        # The box page reads every detail answer: batch the photo URLs of the
        # canonical records' observers once per box, for the latest record,
        # the history and the timeline. Duplicates stay without the field.
        readings = self._measurements_with_period_temperatures(instance)
        self.context[OBSERVER_PHOTO_URLS_CONTEXT] = observer_photo_urls(
            viewer=getattr(self.context.get("request"), "user", None),
            organization=instance.organization,
            measurements=readings,
        )
        cache_measurement_environment_locations(
            readings, self.context.setdefault("environment_locations_by_source", {})
        )
        return super().to_representation(instance)

    def get_biological_measurements(self, obj):
        readings = self._measurements_with_period_temperatures(obj)
        return BiologicalMeasurementSerializer(
            [m for m in readings if m.duplicate_of_id is None],
            many=True,
            context=self.context,
        ).data

    def get_duplicate_measurements(self, obj):
        # Query the model directly: the related manager may hold a prefetch
        # already restricted to canonical rows, which would hide the evidence.
        readings = (
            BiologicalMeasurement.objects.filter(
                box_id=obj.pk,
                duplicate_of__isnull=False,
            )
            .with_visible_environment_source()
            .select_related("user", "original_observer", "imported_by")
            .order_by("week_start", "pk")
        )
        # Duplicates are evidence, never chain records: no period to report.
        for reading in readings:
            reading.period_temperature = None
        context = {
            key: value
            for key, value in self.context.items()
            if key != OBSERVER_PHOTO_URLS_CONTEXT
        }
        return BiologicalMeasurementSerializer(
            readings, many=True, context=context
        ).data

    def get_identity_history(self, obj):
        sources = obj.merged_sources.filter(
            organization_id=obj.organization_id
        ).prefetch_related("locations__thermal_zone")
        return [
            {
                "id": source.pk,
                "global_code": source.previous_global_code,
                "merged_into": obj.pk,
                "locations": _box_location_payload(source, source.locations.all()),
            }
            for source in sources
        ]

    def get_incoming_subcultures(self, obj):
        from .biological_timeline import incoming_subcultures

        parents = _prefetched_list(obj, "parent_lineages")
        if parents is not None and not any(row.subculture_event_id for row in parents):
            return []
        return incoming_subcultures(obj)

    def get_biological_timeline(self, obj):
        from .biological_timeline import biological_timeline

        return biological_timeline(
            obj,
            context=self.context,
            measurements=self._measurements_with_period_temperatures(obj),
        )

    class Meta(BoxListSerializer.Meta):
        fields = BoxListSerializer.Meta.fields + [
            "created_on",
            "volume_liters",
            "stop_reason",
            "stop_reason_missing_from_history",
            "deactivated_on",
            "notes",
            "tags",
            "temperature_history",
            "lineage",
            "locations",
            "movements",
            "movement_history_revision",
            "biological_measurements",
            "duplicate_measurements",
            "identity_history",
            "location_conflicts",
            "scan_url",
            "qr_image_url",
            "can_create_measurement",
            "biological_timeline",
            "incoming_subcultures",
            "dna_validation",
            "can_edit_dna_validation",
            "can_edit_details",
            "can_edit_entered_on",
            "can_insert_movement",
        ]

    def get_can_create_measurement(self, obj):
        request = self.context.get("request")
        if request is None or obj.status in (
            Box.Status.INACTIVE,
            Box.Status.TRANSFERRED,
        ):
            return False
        role = self._active_role(obj)
        return role in {
            OrganizationMembership.Role.ADMIN,
            OrganizationMembership.Role.LAB_TECHNICIAN,
        }

    def get_scan_url(self, obj):
        return qr.box_scan_url(obj)

    def get_qr_image_url(self, obj):
        return qr.box_qr_image_url(obj)

    def get_temperature_history(self, obj):
        """Return daily temperatures for the zones occupied by this box."""
        today = timezone.localdate()
        lower_bound = today - timedelta(days=180)
        # Ordinary boxes keep the single-query, unannotated contract.
        support = temperature_support_periods(obj) if has_merged_identity(obj) else None
        return [
            temperature_history_point(temperature, support)
            for temperature in box_temperature_queryset(obj, lower_bound, today)
        ]

    def get_location_conflicts(self, obj):
        return location_provenance_conflicts(obj) if has_merged_identity(obj) else []

    def get_lineage(self, obj):
        parent_lineages = _prefetched_list(obj, "parent_lineages")
        child_lineages = _prefetched_list(obj, "child_lineages")
        if parent_lineages is None:
            parent_lineages = obj.parent_lineages.select_related(
                "parent_box",
                "parent_box__strain",
                "parent_box__strain__species",
                "parent_box__thermal_zone",
                "subculture_event",
                "subculture_event__user",
            )
        if child_lineages is None:
            child_lineages = obj.child_lineages.select_related(
                "child_box",
                "child_box__strain",
                "child_box__strain__species",
                "child_box__thermal_zone",
                "subculture_event",
                "subculture_event__user",
            )
        return {
            "parents": [
                _serialize_lineage_relation(lineage, lineage.parent_box)
                for lineage in parent_lineages
            ],
            "children": [
                _serialize_lineage_relation(lineage, lineage.child_box)
                for lineage in child_lineages
            ],
        }


class ScopedBoxListSerializer(BoxListSerializer):
    strain = NamedStrainSummarySerializer(read_only=True)


class ScopedBoxDetailSerializer(BoxDetailSerializer):
    strain = NamedStrainSummarySerializer(read_only=True)


class BoxDeactivateSerializer(serializers.Serializer):
    reason = serializers.CharField(
        max_length=250, allow_blank=False, trim_whitespace=True
    )


class BoxPlannedWeekdaySerializer(serializers.Serializer):
    """Validate one ISO weekday (1 = Monday ... 7 = Sunday), or null to clear it."""

    planned_weekday = serializers.IntegerField(
        min_value=1, max_value=7, allow_null=True
    )

    def to_internal_value(self, data):
        if isinstance(data, Mapping):
            value = data.get("planned_weekday")
            # Strict JSON integers only: reject booleans, strings and floats.
            if value is not None and type(value) is not int:
                raise serializers.ValidationError(
                    {
                        "planned_weekday": [
                            self.fields["planned_weekday"].error_messages["invalid"]
                        ]
                    }
                )
        return super().to_internal_value(data)


def _validate_distinct_box_ids(box_ids):
    if len(box_ids) != len(set(box_ids)):
        raise serializers.ValidationError("Each box can only be selected once.")
    return box_ids


class BoxBulkPlannedWeekdaySerializer(BoxPlannedWeekdaySerializer):
    box_ids = serializers.ListField(
        child=serializers.IntegerField(min_value=1, max_value=2**63 - 1),
        allow_empty=False,
        max_length=500,
    )

    def validate_box_ids(self, box_ids):
        return _validate_distinct_box_ids(box_ids)


class _BoxDestinationField(serializers.PrimaryKeyRelatedField):
    default_error_messages = {
        # Reuse Django's translated choice error; DRF's default echoes the ID.
        "does_not_exist": ModelChoiceField.default_error_messages["invalid_choice"],
    }

    def __init__(self, *, box_context_key="box", **kwargs):
        self.box_context_key = box_context_key
        super().__init__(queryset=ThermalZone.objects.none(), **kwargs)

    def get_queryset(self):
        box = self.context.get(self.box_context_key)
        organization_id = getattr(box, "organization_id", None)
        if organization_id is None:
            return super().get_queryset()
        return ThermalZone.objects.filter(
            organization_id=organization_id, is_active=True
        )


class BoxActivateSerializer(serializers.Serializer):
    thermal_zone_id = _BoxDestinationField(source="thermal_zone")
    notes = serializers.CharField(required=False, allow_blank=True, default="")


class BoxQualifySerializer(serializers.Serializer):
    target_status = serializers.ChoiceField(
        choices=[Box.Status.ACTIVE, Box.Status.INACTIVE],
    )
    reason = serializers.CharField(
        max_length=250,
        required=False,
        allow_blank=True,
        default="",
        trim_whitespace=True,
    )
    reason_missing_from_history = serializers.BooleanField(
        required=False, default=False
    )
    thermal_zone_id = _BoxDestinationField(
        source="thermal_zone",
        required=False,
        allow_null=True,
    )

    def validate(self, attrs):
        target_status = attrs["target_status"]
        reason = attrs["reason"]
        reason_missing = attrs["reason_missing_from_history"]
        thermal_zone = attrs.get("thermal_zone")

        if target_status == Box.Status.ACTIVE:
            box = self.context["box"]
            if box.thermal_zone_id is not None and thermal_zone is not None:
                raise serializers.ValidationError(
                    "A pending box that already has a location cannot be moved during qualification."
                )
            attrs["reason"] = ""
            attrs["reason_missing_from_history"] = False
            return attrs

        if thermal_zone is not None:
            raise serializers.ValidationError(
                "An inactive box cannot be assigned a thermal zone."
            )

        if reason and reason_missing:
            raise serializers.ValidationError(
                "Provide either a reason or indicate that the historical reason is missing."
            )
        if not reason and not reason_missing:
            raise serializers.ValidationError(
                "A reason is required unless it was missing from the historical data."
            )
        return attrs


class BoxBatchQualifySerializer(serializers.Serializer):
    box_ids = serializers.ListField(
        child=serializers.IntegerField(min_value=1),
        allow_empty=False,
        max_length=BOX_INVENTORY_BATCH_MAX_ITEMS,
    )
    target_status = serializers.ChoiceField(
        choices=[Box.Status.ACTIVE, Box.Status.INACTIVE],
    )
    reason = serializers.CharField(
        max_length=250,
        required=False,
        allow_blank=True,
        default="",
        trim_whitespace=True,
    )
    reason_missing_from_history = serializers.BooleanField(
        required=False, default=False
    )

    def validate_box_ids(self, box_ids):
        return _validate_distinct_box_ids(box_ids)

    def validate(self, attrs):
        target_status = attrs["target_status"]
        reason = attrs["reason"]
        reason_missing = attrs["reason_missing_from_history"]

        if target_status == Box.Status.ACTIVE:
            attrs["reason"] = ""
            attrs["reason_missing_from_history"] = False
            return attrs

        if reason and reason_missing:
            raise serializers.ValidationError(
                "Provide either a common reason or indicate that the historical reason is missing."
            )
        if not reason and not reason_missing:
            raise serializers.ValidationError(
                "A common reason is required unless it was missing from the historical data."
            )
        return attrs


class BoxInitialLocationSerializer(serializers.Serializer):
    thermal_zone_id = _BoxDestinationField(source="thermal_zone")
    notes = serializers.CharField(required=False, allow_blank=True, default="")


class BoxMoveCreateSerializer(serializers.Serializer):
    expected_thermal_zone_id = serializers.IntegerField(
        required=True,
        allow_null=True,
        min_value=1,
    )
    thermal_zone_id = _BoxDestinationField(source="thermal_zone")
    moved_at = serializers.DateTimeField(required=False, default=timezone.now)
    notes = serializers.CharField(required=False, allow_blank=True, default="")


class BoxMovementInsertionSerializer(serializers.Serializer):
    date = serializers.DateField(input_formats=["iso-8601"])
    to_thermal_zone_id = serializers.IntegerField(min_value=1, max_value=2**63 - 1)
    expected_revision = serializers.IntegerField(min_value=0, max_value=2**63 - 1)
    notes = serializers.CharField(required=False, allow_blank=True, default="")

    def validate(self, attrs):
        unknown = set(self.initial_data) - set(self.fields)
        if unknown:
            raise serializers.ValidationError(
                {field: [_("Unexpected field.")] for field in sorted(unknown)}
            )
        return attrs


class BoxMovementCorrectionSerializer(serializers.Serializer):
    """Explicit correction of one persisted movement; never a new movement."""

    expected_revision = serializers.IntegerField(required=True, min_value=0)
    moved_at = serializers.DateTimeField(required=False)
    # Date only, for another ISO week: stored at noon Europe/Paris.
    date = serializers.DateField(required=False, input_formats=["iso-8601"])
    to_thermal_zone_id = serializers.PrimaryKeyRelatedField(
        queryset=ThermalZone.objects.none(),
        source="to_thermal_zone",
        required=False,
    )
    notes = serializers.CharField(required=False, allow_blank=True)

    def get_fields(self):
        fields = super().get_fields()
        # Foreign or inactive zones are indistinguishable from missing ones.
        fields["to_thermal_zone_id"].queryset = ThermalZone.objects.filter(
            organization_id=self.context["box"].organization_id,
            is_active=True,
        )
        return fields

    def validate(self, attrs):
        if isinstance(self.initial_data, Mapping):
            unknown = sorted(set(self.initial_data) - set(self.fields))
            if unknown:
                raise serializers.ValidationError(
                    {field: ["This field cannot be corrected."] for field in unknown}
                )
        if not {"moved_at", "date", "to_thermal_zone", "notes"} & set(attrs):
            raise serializers.ValidationError(
                "Provide at least one of moved_at, date, to_thermal_zone_id or notes."
            )
        if {"moved_at", "date"} <= set(attrs):
            raise serializers.ValidationError(
                {"date": ["Provide either moved_at or date, not both."]}
            )
        return attrs


class SubcultureChildCreateSerializer(serializers.Serializer):
    local_code = serializers.CharField(max_length=100, required=False, allow_blank=True)
    thermal_zone_id = _BoxDestinationField(
        source="thermal_zone", box_context_key="parent_box"
    )
    copy_origin = serializers.BooleanField(default=True)
    copy_volume_liters = serializers.BooleanField(default=True, required=False)
    copy_planned_weekday = serializers.BooleanField(default=True, required=False)
    allocated_polyps = serializers.IntegerField(
        min_value=0, max_value=2147483647, required=False, allow_null=True, default=None
    )
    notes = serializers.CharField(required=False, allow_blank=True)

    def to_internal_value(self, data):
        if not isinstance(data, Mapping):
            return super().to_internal_value(data)
        forbidden = {"global_code", "box_number", "initial_polyp_count"} & set(data)
        if forbidden:
            raise serializers.ValidationError(
                {
                    key: _("This field is not accepted for quantitative subculture.")
                    for key in forbidden
                }
            )
        if (
            data.get("allocated_polyps") is not None
            and type(data["allocated_polyps"]) is not int
        ):
            raise serializers.ValidationError(
                {"allocated_polyps": _("A nonnegative integer is required.")}
            )
        return super().to_internal_value(data)


class SubcultureCodePreviewQuerySerializer(serializers.Serializer):
    count = serializers.IntegerField(min_value=1, max_value=20)


class SubcultureCreateSerializer(serializers.Serializer):
    expected_current_state_revision = serializers.CharField(max_length=100)
    reason = serializers.CharField(
        max_length=180, required=False, allow_blank=True, default=""
    )
    notes = serializers.CharField(required=False, allow_blank=True, default="")
    children = SubcultureChildCreateSerializer(many=True, min_length=1, max_length=20)

    def validate(self, attrs):
        parent_box = self.context["parent_box"]
        if (
            not eligible_strains(parent_box.organization)
            .filter(pk=parent_box.strain_id)
            .exists()
        ):
            raise serializers.ValidationError(
                "The parent box strain is not eligible for its organization."
            )
        return attrs

    def to_internal_value(self, data):
        if not isinstance(data, Mapping):
            return super().to_internal_value(data)
        if "event_date" in data or "occurred_at" in data:
            raise serializers.ValidationError(
                {"event_date": _("The server records the actual occurrence time.")}
            )
        return super().to_internal_value(data)


class SubcultureEventSerializer(serializers.ModelSerializer):
    parent_box = serializers.CharField(source="parent_box.global_code", read_only=True)
    user = serializers.SerializerMethodField()
    user_identity = serializers.SerializerMethodField()
    children = serializers.SerializerMethodField()

    class Meta:
        model = SubcultureEvent
        fields = [
            "id",
            "parent_box",
            "event_date",
            "reason",
            "notes",
            "user",
            "user_identity",
            "children",
            "occurred_at",
            "parent_polyp_count_before",
            "allocated_polyp_count",
            "parent_polyp_count_after",
            "parent_state_snapshot",
            "allocations",
        ]

    allocations = serializers.SerializerMethodField()

    def get_allocations(self, obj):
        return list(
            obj.allocations.filter(
                child_box__organization_id=obj.parent_box.organization_id
            ).values(
                "id",
                "position",
                "child_box_id",
                "child_global_code",
                "allocated_polyps",
            )
        )

    def get_user(self, obj):
        return obj.user.get_username() if obj.user else None

    def get_user_identity(self, obj):
        return serialize_user_identity(obj.user)

    def get_children(self, obj):
        child_boxes = self.context.get("child_boxes")
        serializer_context = {}
        if child_boxes is None:
            organization_id = obj.parent_box.organization_id
            child_rows = (
                obj.allocations.all()
                if obj.occurred_at is not None
                else obj.lineages.all()
            )
            child_boxes = [
                lineage.child_box
                for lineage in child_rows.filter(
                    child_box__organization_id=organization_id
                )
                .select_related(
                    "child_box",
                    "child_box__organization",
                    "child_box__strain",
                    "child_box__strain__species",
                    "child_box__thermal_zone",
                )
                .prefetch_related(
                    Prefetch(
                        "child_box__local_id_aliases",
                        queryset=BoxLocalIdAlias.objects.filter(
                            box__organization_id=organization_id
                        ).order_by("pk"),
                        to_attr="list_local_id_aliases",
                    )
                )
            ]
        else:
            missing = [
                box
                for box in child_boxes
                if not hasattr(box, "list_local_id_aliases")
                and _prefetched_list(box, "local_id_aliases") is None
            ]
            if missing:
                organization_id = obj.parent_box.organization_id
                aliases_by_box = defaultdict(list)
                for alias in BoxLocalIdAlias.objects.filter(
                    box_id__in=[box.pk for box in missing],
                    box__organization_id=organization_id,
                ).order_by("pk"):
                    aliases_by_box[alias.box_id].append(alias)
                serializer_context["box_list_local_id_aliases"] = aliases_by_box
        return BoxListSerializer(
            child_boxes, many=True, context=serializer_context
        ).data


def salinity_editable_until(measurement):
    return measurement.created_at + timedelta(hours=24)


class SalinityMeasurementSerializer(serializers.ModelSerializer):
    can_edit = serializers.SerializerMethodField()
    editable_until = serializers.SerializerMethodField()

    class Meta:
        model = SalinityMeasurement
        fields = [
            "id",
            "measured_on",
            "salinity_psu",
            "notes",
            "created_at",
            "can_edit",
            "editable_until",
        ]

    def get_editable_until(self, obj):
        return salinity_editable_until(obj)

    def get_can_edit(self, obj):
        request = self.context.get("request")
        if request is None or timezone.now() >= salinity_editable_until(obj):
            return False
        if "salinity_active_organization" not in self.context:
            self.context["salinity_active_organization"] = (
                get_active_organization_from_request(request)
            )
        active_organization = self.context["salinity_active_organization"]
        if (
            active_organization is None
            or active_organization.pk != obj.thermal_zone.organization_id
        ):
            return False
        permissions = self.context.setdefault("salinity_write_permissions", {})
        if obj.thermal_zone.organization_id not in permissions:
            permissions[obj.thermal_zone.organization_id] = user_can_write_lab_data(
                request.user, obj.thermal_zone.organization
            )
        return permissions[obj.thermal_zone.organization_id]


LOCATION_BLOCK_DUPLICATE_NAME_MESSAGE = (
    "A block with this name already exists in this institution."
)


class LocationBlockSerializer(serializers.ModelSerializer):
    class Meta:
        model = LocationBlock
        fields = ["id", "name"]

    def validate_name(self, value):
        value = value.strip()
        if not value:
            raise serializers.ValidationError("Block name is required.")
        organization = (
            self.instance.organization
            if self.instance is not None
            else get_active_organization_from_request(self.context.get("request"))
        )
        matches = LocationBlock.objects.filter(
            organization=organization, name__iexact=value
        )
        if self.instance is not None:
            matches = matches.exclude(pk=self.instance.pk)
        if matches.exists():
            raise serializers.ValidationError(LOCATION_BLOCK_DUPLICATE_NAME_MESSAGE)
        return value


class LocationBlockLocationsSerializer(serializers.Serializer):
    location_ids = serializers.ListField(
        child=serializers.IntegerField(
            min_value=1, max_value=BigIntegerField.MAX_BIGINT
        ),
        allow_empty=True,
    )

    def validate_location_ids(self, value):
        if len(value) != len(set(value)):
            raise serializers.ValidationError("Duplicate location IDs are not allowed.")
        return value


class ThermalZoneSerializer(serializers.ModelSerializer):
    organization = OrganizationSummarySerializer(read_only=True)
    block = LocationBlockSerializer(read_only=True)
    box_count = serializers.SerializerMethodField()
    latest_temperature = serializers.SerializerMethodField()
    latest_salinity = serializers.SerializerMethodField()
    probes = serializers.SerializerMethodField()
    probe_monitoring = serializers.SerializerMethodField()
    thermal_control = serializers.SerializerMethodField()
    current_polyp_totals = serializers.SerializerMethodField()

    def get_box_count(self, obj):
        boxes = getattr(obj, "current_state_boxes", None)
        if boxes is not None:
            return len(boxes)
        return obj.boxes.filter(
            organization_id=obj.organization_id, status=Box.Status.ACTIVE
        ).count()

    def get_current_polyp_totals(self, obj):
        boxes = getattr(obj, "current_state_boxes", None)
        if boxes is None:
            boxes = obj.boxes.filter(
                organization_id=obj.organization_id, status=Box.Status.ACTIVE
            ).prefetch_related(*current_state_prefetches())
        return current_polyp_total(boxes)

    class Meta:
        model = ThermalZone
        fields = [
            "id",
            "name",
            "zone_type",
            "organization",
            "block",
            "target_temperature_c",
            "capacity",
            "salinity_psu",
            "is_active",
            "box_count",
            "latest_temperature",
            "latest_salinity",
            "probes",
            "probe_monitoring",
            "thermal_control",
            "current_polyp_totals",
        ]

    def get_latest_temperature(self, obj):
        temperatures = getattr(obj, "latest_daily_temperatures", None)
        temperature = (
            obj.daily_temperatures.order_by("-date", "-id").first()
            if temperatures is None
            else next(iter(temperatures), None)
        )
        if not temperature:
            return None
        return {
            "date": temperature.date,
            "average_temperature_c": temperature.average_temperature_c,
            "min_temperature_c": temperature.min_temperature_c,
            "max_temperature_c": temperature.max_temperature_c,
            "measurement_count": temperature.measurement_count,
            "computed_from_probes": temperature.computed_from_probes,
        }

    def get_latest_salinity(self, obj):
        salinities = getattr(obj, "latest_salinity_measurements", None)
        salinity = (
            obj.salinity_measurements.order_by("-measured_on", "-id").first()
            if salinities is None
            else next(iter(salinities), None)
        )
        if not salinity:
            return None
        data = SalinityMeasurementSerializer(salinity, context=self.context).data
        # Preserve the numeric latest-salinity contract; history renders decimals as strings.
        data["salinity_psu"] = salinity.salinity_psu
        return data

    def get_probes(self, obj):
        return [
            {
                "id": probe.id,
                "code": probe.code,
                "probe_type": probe.probe_type,
                "location": probe.location,
                "is_active": probe.is_active,
                "is_collected": probe.is_collected,
            }
            for probe in obj.probes.all()
        ]

    def get_probe_monitoring(self, obj):
        assignments = getattr(obj, "active_probe_assignments", None)
        if assignments is None:
            return zone_probe_monitoring(obj)
        probes = [assignment.probe for assignment in assignments]
        collected = [
            probe
            for probe in probes
            if probe.is_active
            and probe.is_collected
            and probe.probe_type == Probe.ProbeType.IMINILIDE
            and probe.organization_id == obj.organization_id
        ]
        if not all(hasattr(probe, "latest_raw") for probe in collected):
            return zone_probe_monitoring(obj)
        # The summary only falls back to condensed readings when no raw reading exists.
        for tier in ("latest_raw", "latest_bucket"):
            times = (
                probe_observation_time(getattr(probe, tier)) for probe in collected
            )
            last_reading_at = max(
                (instant for instant in times if instant is not None), default=None
            )
            if last_reading_at is not None:
                break
        return probe_monitoring_status(bool(collected), last_reading_at)

    def get_thermal_control(self, obj):
        assignments = getattr(obj, "active_probe_assignments", None)
        if assignments is None:
            return zone_thermal_control(obj)
        active = [assignment.probe for assignment in assignments]
        if not all(hasattr(probe, "latest_raw") for probe in active):
            return zone_thermal_control(obj)
        return zone_thermal_control(obj, probes=active)

    def _box_codes(self, obj):
        boxes = getattr(obj, "current_state_boxes", None)
        if boxes is None:
            boxes = obj.boxes.filter(
                organization_id=obj.organization_id,
                status=Box.Status.ACTIVE,
                merged_into__isnull=True,
            ).only("global_code", "local_code", "organization_id", "merged_into_id")
        codes = set()
        for box in boxes:
            if (
                box.organization_id != obj.organization_id
                or box.merged_into_id is not None
            ):
                continue
            if box.global_code:
                codes.add(box.global_code)
            if box.local_code:
                codes.add(box.local_code)
        return sorted(codes)

    def to_representation(self, instance):
        data = super().to_representation(instance)
        if self.context.get("include_box_codes"):
            data["box_codes"] = self._box_codes(instance)
        if "thermal_monitoring_batch" in self.context:
            batch = self.context["thermal_monitoring_batch"]
            summary = batch["zones"].get(str(instance.pk)) if batch else None
            data["thermal_monitoring"] = (
                {
                    **summary,
                    "window_start": batch["start"],
                    "window_end": batch["end"],
                }
                if summary is not None
                else None
            )
        return data


THERMAL_ZONE_DUPLICATE_NAME_MESSAGE = "Une zone porte déjà ce nom dans cette structure."


class ThermalZoneCreateSerializer(serializers.ModelSerializer):
    """Write serializer used by organization admins to create a thermal zone."""

    block = LocationBlockSerializer(read_only=True)
    block_id = serializers.PrimaryKeyRelatedField(
        source="block",
        queryset=LocationBlock.objects.none(),
        required=False,
        allow_null=True,
    )
    organization = serializers.PrimaryKeyRelatedField(
        queryset=Organization.objects.filter(is_active=True)
    )

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        organization_field = self.fields["organization"]
        request = self.context.get("request")
        active_organization = (
            get_active_organization_from_request(request)
            if request is not None
            else None
        )
        block_field = self.fields["block_id"]
        block_field.queryset = (
            LocationBlock.objects.filter(organization_id=active_organization.pk)
            if active_organization is not None
            else LocationBlock.objects.none()
        )
        if self.instance is not None:
            organization_field.read_only = True
            return

        organization_field.queryset = (
            Organization.objects.filter(pk=active_organization.pk, is_active=True)
            if active_organization is not None
            else Organization.objects.none()
        )

    class Meta:
        model = ThermalZone
        fields = [
            "id",
            "organization",
            "name",
            "zone_type",
            "target_temperature_c",
            "capacity",
            "salinity_psu",
            "block",
            "block_id",
        ]
        # The generic unique-together validator would answer before validate()
        # with a non-field message; validate() reports the duplicate on "name",
        # and the view maps a concurrent duplicate to the same error.
        validators = []

    def validate_name(self, value):
        value = value.strip()
        if not value:
            raise serializers.ValidationError("Le nom de la zone est requis.")
        return value

    def validate(self, attrs):
        # Mirror the model's unique (organization, name) constraint with a clean
        # error instead of a database IntegrityError.
        organization = attrs.get(
            "organization", getattr(self.instance, "organization", None)
        )
        name = attrs.get("name", getattr(self.instance, "name", None))
        queryset = ThermalZone.objects.filter(organization=organization, name=name)
        if self.instance is not None:
            queryset = queryset.exclude(pk=self.instance.pk)
        if queryset.exists():
            raise serializers.ValidationError(
                {"name": THERMAL_ZONE_DUPLICATE_NAME_MESSAGE}
            )
        return attrs


class ThermalZoneMovementHistoryQuerySerializer(serializers.Serializer):
    direction = serializers.ChoiceField(
        choices=["arrival", "departure"],
        required=False,
    )


class ThermalZoneMovementEventSerializer(serializers.Serializer):
    # Historical sides have neither a stored period nor a known occurrence.
    location_id = serializers.IntegerField(source="id", allow_null=True)
    event_type = serializers.ChoiceField(choices=["arrival", "departure"])
    occurred_at = serializers.DateTimeField(allow_null=True)
    box_id = serializers.IntegerField()
    box_code = serializers.CharField()
    box_status = serializers.CharField()
    related_zone_id = serializers.IntegerField(allow_null=True)
    related_zone_name = serializers.CharField(allow_null=True)
    temporal_precision = serializers.CharField(required=False)
    transition_id = serializers.CharField(required=False)
    historical_interval = serializers.DictField(required=False)
    provenance = serializers.DictField(required=False)


class ManualTemperatureCreateSerializer(serializers.Serializer):
    measured_on = serializers.DateField()
    temperature_c = serializers.DecimalField(max_digits=5, decimal_places=2)


class ManualSalinityCreateSerializer(serializers.Serializer):
    measured_on = serializers.DateField()
    salinity_psu = serializers.DecimalField(max_digits=5, decimal_places=2)
    notes = serializers.CharField(allow_blank=True, required=False, default="")


class ManualSalinityUpdateSerializer(serializers.Serializer):
    salinity_psu = serializers.DecimalField(max_digits=5, decimal_places=2)
    notes = serializers.CharField(allow_blank=True, required=False)

    def validate(self, attrs):
        initial_data = getattr(self, "initial_data", {})
        if not isinstance(initial_data, dict):
            return attrs
        if "measured_on" in initial_data:
            raise serializers.ValidationError(
                {
                    "measured_on": "La date d'une mesure de salinité ne peut pas être modifiée."
                }
            )
        unexpected_fields = set(initial_data) - {"salinity_psu", "notes"}
        if unexpected_fields:
            raise serializers.ValidationError(
                {
                    field: "Ce champ ne peut pas être modifié."
                    for field in unexpected_fields
                }
            )
        return attrs


class ProbeCreateSerializer(serializers.ModelSerializer):
    """Write serializer used by org admins to register a probe in a zone.

    The owning organization is derived from the selected thermal zone in the view.
    """

    thermal_zone = serializers.PrimaryKeyRelatedField(
        queryset=ThermalZone.objects.filter(is_active=True)
    )

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        request = self.context.get("request")
        active_organization = (
            get_active_organization_from_request(request)
            if request is not None
            else None
        )
        self.fields["thermal_zone"].queryset = (
            ThermalZone.objects.filter(
                organization=active_organization,
                is_active=True,
            )
            if active_organization is not None
            else ThermalZone.objects.none()
        )

    class Meta:
        model = Probe
        fields = ["id", "thermal_zone", "code", "probe_type", "location"]

    def validate_code(self, value):
        value = value.strip()
        if not value:
            raise serializers.ValidationError("Le code de la sonde est requis.")
        return value

    def validate(self, attrs):
        zone = attrs["thermal_zone"]
        if Probe.objects.filter(
            organization_id=zone.organization_id,
            code=attrs["code"],
        ).exists():
            raise serializers.ValidationError(
                {"code": "Une sonde porte déjà ce code dans cette structure."}
            )
        return attrs


class BoxTransferCreateSerializer(serializers.ModelSerializer):
    """Write serializer to record a planned box transfer to another organization.

    The source organization is derived from the box; the transfer only logs the
    intent (status defaults to PLANNED) and does not reassign the box.
    """

    box = serializers.PrimaryKeyRelatedField(queryset=Box.objects.all())
    to_organization = serializers.PrimaryKeyRelatedField(
        queryset=Organization.objects.filter(is_active=True)
    )
    polyp_count = serializers.IntegerField(min_value=1)
    prepared_by = serializers.SerializerMethodField(read_only=True)
    parent_box_codes = serializers.SerializerMethodField(read_only=True)
    origin = serializers.SerializerMethodField(read_only=True)

    class Meta:
        model = BoxTransfer
        fields = [
            "id",
            "box",
            "to_organization",
            "transfer_date",
            "polyp_count",
            "notes",
            "prepared_by",
            "parent_box_codes",
            "origin",
        ]
        extra_kwargs = {"transfer_date": {"required": False}}

    def validate(self, attrs):
        if attrs["to_organization"] == attrs["box"].organization:
            raise serializers.ValidationError(
                {
                    "to_organization": "La structure cible doit différer de la structure actuelle."
                }
            )
        return attrs

    def get_prepared_by(self, obj):
        return readable_user_identity_label(obj.user)

    def get_parent_box_codes(self, obj):
        return list(
            obj.box.parent_lineages.order_by("parent_box__global_code").values_list(
                "parent_box__global_code", flat=True
            )
        )

    def get_origin(self, obj):
        origin = obj.box.origin or obj.box.strain.origin
        if not origin:
            return None
        return {
            "source_type": origin.source_type,
            "institution": origin.origin_institution_name,
            "description": origin.description,
        }


class UserPreferenceSerializer(serializers.ModelSerializer):
    available_languages = serializers.SerializerMethodField()

    class Meta:
        model = UserPreference
        fields = ["interface_language", "available_languages"]

    def get_available_languages(self, obj):
        return [
            {"code": UserPreference.InterfaceLanguage.FRENCH, "label": "Français"},
            {"code": UserPreference.InterfaceLanguage.ENGLISH, "label": "English"},
        ]


class UserProfileSerializer(serializers.Serializer):
    id = serializers.IntegerField()
    username = serializers.CharField()
    email = serializers.EmailField(allow_blank=True)
    first_name = serializers.CharField(allow_blank=True)
    last_name = serializers.CharField(allow_blank=True)
    interface_language = serializers.CharField()
    organizations = OrganizationSummarySerializer(many=True)
    available_languages = serializers.ListField()


class AuditLogAccessSerializer(serializers.ModelSerializer):
    user = serializers.SerializerMethodField()

    class Meta:
        model = AuditLog
        fields = ["id", "object_id", "description", "metadata", "created_at", "user"]

    def get_user(self, obj):
        return obj.user.get_username() if obj.user else None


def _prefetched_list(obj, related_name):
    cache = getattr(obj, "_prefetched_objects_cache", {})
    return cache.get(related_name)


def _box_location_payload(box, locations):
    return BoxLocationSerializer(
        [
            period
            for period in locations
            if visible_zone(period.thermal_zone, box.organization_id)
        ],
        many=True,
    ).data


def _serialize_lineage_relation(lineage, related_box):
    event = lineage.subculture_event
    zone = visible_zone(related_box.thermal_zone, related_box.organization_id)
    return {
        "id": lineage.id,
        "relationship_type": lineage.relationship_type,
        "box": {
            "id": related_box.id,
            "global_code": related_box.global_code,
            "local_code": related_box.local_code,
            "status": related_box.status,
            "species_name": related_box.strain.species.scientific_name,
            "thermal_zone_name": zone.name if zone else None,
        },
        "event": (
            {
                "id": event.id,
                "event_date": event.event_date,
                "reason": event.reason,
                "notes": event.notes,
                "user": event.user.get_username() if event.user else None,
                "user_identity": serialize_user_identity(event.user),
            }
            if event
            else None
        ),
    }
