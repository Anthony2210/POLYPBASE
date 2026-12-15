import uuid
from decimal import Decimal

from django.db import models

DEFAULT_TEMPERATURE_WATCH_THRESHOLD_C = Decimal("0.5")
DEFAULT_TEMPERATURE_OUT_THRESHOLD_C = Decimal("1.5")


class Organization(models.Model):
    portable_id = models.UUIDField(default=uuid.uuid4, unique=True, editable=False)
    name = models.CharField(max_length=150, unique=True)
    slug = models.SlugField(max_length=120, unique=True, null=True, blank=True)
    city = models.CharField(max_length=120, blank=True)
    country = models.CharField(max_length=120, blank=True)
    contact_email = models.EmailField(blank=True)
    is_active = models.BooleanField(default=True)
    notes = models.TextField(blank=True)
    # Absolute deviation of a location's 4-hour mean from its target, in °C:
    # normal up to the watch threshold (included), "watch" up to the out
    # threshold (included), out of range beyond. Only institution admins edit them.
    # COMPAT: db_default keeps inserts by the code running before deploy valid.
    temperature_watch_threshold_c = models.DecimalField(
        max_digits=3,
        decimal_places=1,
        default=DEFAULT_TEMPERATURE_WATCH_THRESHOLD_C,
        db_default=DEFAULT_TEMPERATURE_WATCH_THRESHOLD_C,
    )
    temperature_out_threshold_c = models.DecimalField(
        max_digits=3,
        decimal_places=1,
        default=DEFAULT_TEMPERATURE_OUT_THRESHOLD_C,
        db_default=DEFAULT_TEMPERATURE_OUT_THRESHOLD_C,
    )

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(temperature_watch_threshold_c__gt=0),
                name="organization_temperature_watch_threshold_positive",
            ),
            models.CheckConstraint(
                condition=models.Q(
                    temperature_out_threshold_c__gt=models.F(
                        "temperature_watch_threshold_c"
                    )
                ),
                name="organization_temperature_thresholds_ordered",
            ),
        ]

    def __str__(self):
        return self.name


class PartnerInstitution(models.Model):
    name = models.CharField(max_length=180, unique=True)
    city = models.CharField(max_length=120, blank=True)
    country = models.CharField(max_length=120, blank=True)
    contact_name = models.CharField(max_length=150, blank=True)
    contact_email = models.EmailField(blank=True)
    notes = models.TextField(blank=True)

    def __str__(self):
        return self.name


class SharingAgreement(models.Model):
    class Status(models.TextChoices):
        DRAFT = "draft", "Draft"
        ACTIVE = "active", "Active"
        PAUSED = "paused", "Paused"
        ENDED = "ended", "Ended"

    owner_organization = models.ForeignKey(
        Organization,
        on_delete=models.CASCADE,
        related_name="outgoing_sharing_agreements",
    )
    partner_organization = models.ForeignKey(
        Organization,
        on_delete=models.CASCADE,
        related_name="incoming_sharing_agreements",
    )
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.DRAFT
    )
    can_view_inventory = models.BooleanField(default=True)
    can_view_measurements = models.BooleanField(default=False)
    can_export_data = models.BooleanField(default=False)
    starts_on = models.DateField(null=True, blank=True)
    ends_on = models.DateField(null=True, blank=True)
    notes = models.TextField(blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["owner_organization", "partner_organization"],
                name="unique_sharing_agreement_between_organizations",
            ),
            models.CheckConstraint(
                condition=~models.Q(
                    owner_organization=models.F("partner_organization")
                ),
                name="sharing_agreement_uses_two_organizations",
            ),
        ]

    def __str__(self):
        return f"{self.owner_organization} -> {self.partner_organization}"
