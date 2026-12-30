from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import models

from .expressions import AuditBoxId


class Alert(models.Model):
    class AlertType(models.TextChoices):
        BIOLOGICAL = "biological", "Biological"
        TEMPERATURE = "temperature", "Temperature"
        SALINITY = "salinity", "Salinity"
        SUBCULTURE = "subculture", "Subculture"
        OTHER = "other", "Other"

    class Level(models.TextChoices):
        INFO = "info", "Information"
        WARNING = "warning", "Warning"
        CRITICAL = "critical", "Critical"

    organization = models.ForeignKey(
        "organizations.Organization", on_delete=models.CASCADE, related_name="alerts"
    )
    box = models.ForeignKey(
        "cultures.Box",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="alerts",
    )
    thermal_zone = models.ForeignKey(
        "cultures.ThermalZone",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="alerts",
    )
    alert_type = models.CharField(max_length=40, choices=AlertType.choices)
    level = models.CharField(
        max_length=20, choices=Level.choices, default=Level.WARNING
    )
    message = models.CharField(max_length=250)
    created_at = models.DateTimeField(auto_now_add=True)
    resolved_at = models.DateTimeField(null=True, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_alerts",
    )
    resolved_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="resolved_alerts",
    )

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["organization", "alert_type", "created_at"]),
        ]

    @property
    def is_active(self):
        return self.resolved_at is None

    def __str__(self):
        return self.message


class AuditLog(models.Model):
    RECONSTRUCTED_MOVEMENT_IMPORT = "reconstructed_movement_import"

    class Action(models.TextChoices):
        CREATION = "creation", "Creation"
        UPDATE = "update", "Update"
        ARCHIVE = "archive", "Archive"
        DELETION = "deletion", "Deletion"
        ENTRY = "entry", "Entry"
        SUBCULTURE = "subculture", "Subculture"
        TRANSFER = "transfer", "Transfer"
        IMPORT = "import", "Import"
        EXPORT = "export", "Export"
        SCAN = "scan", "Scan"
        VIEW = "view", "View"
        LOGIN = "login", "Login"

    organization = models.ForeignKey(
        "organizations.Organization",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="audit_logs",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    action = models.CharField(max_length=40, choices=Action.choices)
    object_type = models.CharField(max_length=80, blank=True)
    object_id = models.CharField(max_length=120, blank=True)
    description = models.TextField(blank=True)
    metadata = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    edited_at = models.DateTimeField(null=True, blank=True)
    edited_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="edited_audit_logs",
    )
    original_values = models.JSONField(default=dict, blank=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["organization", "created_at"]),
            models.Index(fields=["action", "created_at"]),
            models.Index(
                "organization",
                "object_type",
                AuditBoxId("metadata"),
                name="audit_box_numeric_idx",
            ),
            models.Index(
                fields=["organization", "object_type", "object_id"],
                name="audit_box_code_idx",
            ),
        ]

    def __str__(self):
        return f"{self.get_action_display()} - {self.created_at:%Y-%m-%d %H:%M}"


# Fields derived from the immutable audit row; only the maintenance rebuild may
# rewrite them. Author names can only be filled when empty; location snapshots
# stay unchanged.
PROJECTION_REBUILD_FIELDS = frozenset(
    {
        "action_code",
        "group_code",
        "facts",
        "detail_facts",
        "comparison",
        "search_text",
        "box_id",
        "legacy_import",
        "admin_visible",
        "personal_visible",
        "is_correction",
        "hides_recorded_measurement",
    }
)


class AuditJournalProjectionQuerySet(models.QuerySet):
    def replace_derived_fields(self, **fields):
        """Rewrite derived fields; reserved for ``project_audit_journal --rebuild``."""
        if not fields or not set(fields) <= PROJECTION_REBUILD_FIELDS:
            raise ValidationError("Only derived projection fields can be rebuilt.")
        return super().update(**fields)

    def fill_missing_author_name(self, author_name):
        """Backfill a resolved author name without replacing a stored snapshot."""
        if not isinstance(author_name, str) or not author_name:
            raise ValidationError("A non-empty author name is required.")
        queryset = self.filter(author_name="")
        return models.QuerySet.update(queryset, author_name=author_name)

    def update(self, **kwargs):
        if (
            kwargs
            and set(kwargs) <= {"box"}
            and all(value is None for value in kwargs.values())
        ):
            return super().update(**kwargs)
        raise ValidationError("Audit journal projections are append-only.")

    def delete(self):
        raise ValidationError("Audit journal projections are append-only.")


class AuditJournalProjection(models.Model):
    """Immutable, privacy-filtered classification for one audit row."""

    audit = models.OneToOneField(
        AuditLog,
        on_delete=models.PROTECT,
        related_name="journal_projection",
    )
    action_code = models.CharField(max_length=100)
    group_code = models.CharField(max_length=40)
    author_name = models.CharField(max_length=300, blank=True, db_index=True)
    is_correction = models.BooleanField(default=False)
    hides_recorded_measurement = models.BooleanField(default=False)
    admin_visible = models.BooleanField(default=True)
    personal_visible = models.BooleanField(default=True)
    legacy_import = models.BooleanField(default=False)
    facts = models.JSONField(default=dict, blank=True)
    detail_facts = models.JSONField(default=dict, blank=True)
    comparison = models.JSONField(default=dict, blank=True)
    search_text = models.TextField(blank=True)
    box = models.ForeignKey(
        "cultures.Box",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="audit_journal_projections",
    )
    location_name = models.CharField(max_length=120, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    objects = AuditJournalProjectionQuerySet.as_manager()

    class Meta:
        indexes = [
            models.Index(fields=["group_code", "action_code"]),
            models.Index(fields=["is_correction", "hides_recorded_measurement"]),
            models.Index(fields=["admin_visible", "personal_visible"]),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("Audit journal projections are append-only.")
        return super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError("Audit journal projections are append-only.")

    def __str__(self):
        return f"Projection for audit row {self.audit_id}"
