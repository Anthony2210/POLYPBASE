from django.contrib import admin

from .models import (
    Box,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    BoxTransfer,
    BoxTransferImport,
    IdentificationTag,
    SubcultureEvent,
    SubcultureAllocation,
    ThermalZone,
)


@admin.register(ThermalZone)
class ThermalZoneAdmin(admin.ModelAdmin):
    list_display = (
        "name",
        "organization",
        "zone_type",
        "target_temperature_c",
        "is_active",
    )
    list_filter = ("organization", "zone_type", "is_active")
    search_fields = ("name", "organization__name")


@admin.register(Box)
class BoxAdmin(admin.ModelAdmin):
    list_display = (
        "global_code",
        "local_code",
        "box_number",
        "strain",
        "thermal_zone",
        "status",
        "entered_on",
    )
    list_filter = ("status", "organization", "thermal_zone")
    search_fields = (
        "global_code",
        "local_code",
        "box_number",
        "strain__code",
        "strain__species__scientific_name",
    )

    def has_change_permission(self, request, obj=None):
        # A merged alias and a transferred Box are read-only.
        return (
            obj is None
            or (obj.merged_into_id is None and obj.status != Box.Status.TRANSFERRED)
        ) and super().has_change_permission(request, obj)

    def has_delete_permission(self, request, obj=None):
        return (
            obj is None
            or (obj.merged_into_id is None and obj.status != Box.Status.TRANSFERRED)
        ) and super().has_delete_permission(request, obj)

    def get_readonly_fields(self, request, obj=None):
        # The current location changes only through the movement services, and
        # the planned weekday only through its audited service, on both forms:
        # an admin-saved pointer would have no location period and no movement
        # audit. Box.save() also never writes the weekday from a full save of
        # a stale instance. Status and its stop fields change only through the
        # lifecycle services, which close the location periods and write the
        # audit; an inactive box keeps no current location. Once a box exists,
        # its notes, volume and entry date change only through the audited
        # box details edit, which checks the date bounds.
        details = ("notes", "volume_liters", "entered_on") if obj is not None else ()
        return tuple(super().get_readonly_fields(request, obj)) + (
            "planned_weekday",
            "thermal_zone",
            "status",
            "stop_reason",
            "stop_reason_missing_from_history",
            "deactivated_on",
            *details,
        )


class LocationHistoryReadOnlyAdmin(admin.ModelAdmin):
    """Location history is written by services that keep periods, movements,
    the current pointer and audits consistent; the generic admin only reads it."""

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(HistoricalBoxMovement)
class HistoricalBoxMovementAdmin(LocationHistoryReadOnlyAdmin):
    list_display = ("box", "iso_year", "iso_week", "accepted_at")


@admin.register(BoxLocation)
class BoxLocationAdmin(LocationHistoryReadOnlyAdmin):
    list_display = ("box", "thermal_zone", "starts_at", "ends_at")
    list_filter = ("thermal_zone",)
    search_fields = ("box__global_code", "thermal_zone__name")


@admin.register(BoxMovement)
class BoxMovementAdmin(LocationHistoryReadOnlyAdmin):
    list_display = (
        "box",
        "kind",
        "from_thermal_zone",
        "to_thermal_zone",
        "moved_at",
        "user",
        "revision",
    )
    list_filter = ("kind", "from_thermal_zone", "to_thermal_zone")
    search_fields = ("box__global_code", "notes")


class BoxLineageInline(admin.TabularInline):
    model = BoxLineage
    fk_name = "subculture_event"
    extra = 0

    def has_add_permission(self, request, obj=None):
        return obj is None or obj.occurred_at is None

    def has_change_permission(self, request, obj=None):
        return obj is None or obj.occurred_at is None

    def has_delete_permission(self, request, obj=None):
        return obj is None or obj.occurred_at is None


@admin.register(SubcultureEvent)
class SubcultureEventAdmin(admin.ModelAdmin):
    list_display = ("parent_box", "event_date", "user", "reason")
    list_filter = ("event_date",)
    search_fields = ("parent_box__global_code", "reason", "notes")
    inlines = (BoxLineageInline,)

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return obj is None or obj.occurred_at is None

    def has_delete_permission(self, request, obj=None):
        return obj is None or obj.occurred_at is None


@admin.register(SubcultureAllocation)
class SubcultureAllocationAdmin(admin.ModelAdmin):
    list_display = ("event", "position", "child_box", "allocated_polyps")

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(BoxLineage)
class BoxLineageAdmin(admin.ModelAdmin):
    list_display = ("parent_box", "child_box", "relationship_type", "subculture_event")
    list_filter = ("relationship_type",)
    search_fields = ("parent_box__global_code", "child_box__global_code")

    def has_change_permission(self, request, obj=None):
        return (
            obj is None
            or obj.subculture_event is None
            or obj.subculture_event.occurred_at is None
        )

    def has_delete_permission(self, request, obj=None):
        return (
            obj is None
            or obj.subculture_event is None
            or obj.subculture_event.occurred_at is None
        )


@admin.register(IdentificationTag)
class IdentificationTagAdmin(admin.ModelAdmin):
    list_display = (
        "organization",
        "code",
        "tag_type",
        "box",
        "thermal_zone",
        "is_active",
    )
    list_filter = ("organization", "tag_type", "is_active")
    search_fields = ("code", "box__global_code", "thermal_zone__name")


@admin.register(BoxTransfer)
class BoxTransferAdmin(admin.ModelAdmin):
    list_display = (
        "box",
        "from_organization",
        "to_organization",
        "transfer_date",
        "status",
        "user",
    )
    list_filter = ("status", "from_organization", "to_organization")
    search_fields = ("box__global_code", "notes")


@admin.register(BoxTransferImport)
class BoxTransferImportAdmin(admin.ModelAdmin):
    list_display = (
        "source_global_code",
        "created_box",
        "destination_organization",
        "imported_by",
        "imported_at",
    )
    search_fields = (
        "source_global_code",
        "created_box__global_code",
        "source_organization_name",
    )
