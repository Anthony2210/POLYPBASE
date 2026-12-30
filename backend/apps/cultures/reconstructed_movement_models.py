"""Stored snapshots of the historical temperature movement projection."""

from datetime import date

from django.conf import settings
from django.db import models
from django.db.models import F, Q


class ReconstructedMovementImport(models.Model):
    """The receipt is the institution-wide cutover marker for future readers."""

    organization = models.OneToOneField(
        "organizations.Organization", on_delete=models.PROTECT
    )
    policy = models.CharField(max_length=100)
    fingerprint = models.CharField(max_length=64)
    counts = models.JSONField()
    actor = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.PROTECT)
    imported_at = models.DateTimeField(auto_now_add=True)


class ReconstructedBoxMovement(models.Model):
    """An observed transition, not a dated movement or a new location period."""

    class Status(models.TextChoices):
        ESTABLISHED = "established", "Established"
        ENVIRONMENT_ONLY = "environment_only", "Environment only"
        ALREADY_REPRESENTED = "already_represented", "Already represented"
        REVIEW = "review", "Review"

    organization = models.ForeignKey(
        "organizations.Organization", on_delete=models.PROTECT
    )
    box = models.ForeignKey("cultures.Box", on_delete=models.PROTECT)
    source_key = models.CharField(max_length=64, unique=True)
    starts_on = models.DateField()
    ends_before = models.DateField()
    origin_reading = models.ForeignKey(
        "measurements.HistoricalTemperatureReading",
        on_delete=models.PROTECT,
        related_name="+",
    )
    destination_reading = models.ForeignKey(
        "measurements.HistoricalTemperatureReading",
        on_delete=models.PROTECT,
        related_name="+",
    )
    # Keep the exact decimal text, including zero and noncanonical lexemes.
    from_environment_c = models.TextField()
    to_environment_c = models.TextField()
    from_thermal_zone = models.ForeignKey(
        "cultures.ThermalZone",
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="reconstructed_departures",
    )
    to_thermal_zone = models.ForeignKey(
        "cultures.ThermalZone",
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="reconstructed_arrivals",
    )
    # Period IDs are evidence at import time. Existing corrections can merge
    # periods without blocking the correction or rewriting this snapshot.
    origin_location_id = models.PositiveBigIntegerField(null=True, blank=True)
    destination_location_id = models.PositiveBigIntegerField(null=True, blank=True)
    status = models.CharField(max_length=24, choices=Status.choices)
    blockers = models.JSONField(default=list, blank=True)
    evidence = models.JSONField()
    revision = models.PositiveIntegerField(default=1)

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=Q(starts_on__lt=F("ends_before")),
                name="recon_move_interval_valid",
            ),
            models.CheckConstraint(
                condition=~Q(origin_reading=F("destination_reading")),
                name="recon_move_distinct_readings",
            ),
            models.CheckConstraint(
                condition=Q(
                    from_thermal_zone__isnull=True, to_thermal_zone__isnull=True
                )
                | (
                    Q(from_thermal_zone__isnull=False, to_thermal_zone__isnull=False)
                    & ~Q(from_thermal_zone=F("to_thermal_zone"))
                ),
                name="recon_move_distinct_zone_pair",
            ),
            models.CheckConstraint(
                condition=Q(
                    origin_location_id__isnull=True,
                    destination_location_id__isnull=True,
                )
                | (
                    Q(
                        origin_location_id__isnull=False,
                        destination_location_id__isnull=False,
                        from_thermal_zone__isnull=False,
                        to_thermal_zone__isnull=False,
                    )
                    & ~Q(origin_location_id=F("destination_location_id"))
                ),
                name="recon_move_distinct_period_pair",
            ),
            models.CheckConstraint(
                condition=Q(
                    status__in=[
                        "established",
                        "environment_only",
                        "already_represented",
                        "review",
                    ]
                ),
                name="recon_move_status_valid",
            ),
            models.CheckConstraint(
                condition=Q(revision__gte=1), name="recon_move_revision_valid"
            ),
        ]

    @classmethod
    def from_projection(cls, organization_id, transition):
        """Materialize one institution-scoped projection without reinterpreting it."""
        evidence = dict(transition)
        origin = dict(evidence.pop("origin_observation"))
        destination = dict(evidence.pop("destination_observation"))
        interval = dict(evidence.pop("interval"))
        origin_zone = dict(evidence.pop("from_thermal_zone") or {})
        destination_zone = dict(evidence.pop("to_thermal_zone") or {})
        pair = evidence.get("representation") or {}
        if pair.get("kind") != "location_periods":
            pair = {}
        row = cls(
            organization_id=organization_id,
            box_id=evidence.pop("box_id"),
            source_key=evidence.pop("id"),
            starts_on=date.fromisoformat(interval.pop("starts_on")),
            ends_before=date.fromisoformat(interval.pop("ends_before")),
            origin_reading_id=origin.pop("reading_id"),
            destination_reading_id=destination.pop("reading_id"),
            from_environment_c=evidence.pop("from_environment_c"),
            to_environment_c=evidence.pop("to_environment_c"),
            from_thermal_zone_id=origin_zone.pop("id", None),
            to_thermal_zone_id=destination_zone.pop("id", None),
            origin_location_id=pair.get("origin_location_id"),
            destination_location_id=pair.get("destination_location_id"),
            status=evidence.pop("status"),
            blockers=evidence.pop("blockers"),
        )
        origin.pop("environment_temperature_c")
        destination.pop("environment_temperature_c")
        row.evidence = {
            **evidence,
            "origin_observation": origin,
            "destination_observation": destination,
            "interval": interval,
            "from_thermal_zone": origin_zone,
            "to_thermal_zone": destination_zone,
        }
        return row

    def to_projection(self):
        """Return the preserved projection fields, with no live source reads."""
        return {
            **self.evidence,
            "id": self.source_key,
            "box_id": self.box_id,
            "status": self.status,
            "blockers": self.blockers,
            "from_environment_c": self.from_environment_c,
            "to_environment_c": self.to_environment_c,
            "interval": {
                **self.evidence["interval"],
                "starts_on": self.starts_on.isoformat(),
                "ends_before": self.ends_before.isoformat(),
            },
            "origin_observation": {
                **self.evidence["origin_observation"],
                "reading_id": self.origin_reading_id,
                "environment_temperature_c": self.from_environment_c,
            },
            "destination_observation": {
                **self.evidence["destination_observation"],
                "reading_id": self.destination_reading_id,
                "environment_temperature_c": self.to_environment_c,
            },
            "from_thermal_zone": (
                {**self.evidence["from_thermal_zone"], "id": self.from_thermal_zone_id}
                if self.from_thermal_zone_id is not None
                else None
            ),
            "to_thermal_zone": (
                {**self.evidence["to_thermal_zone"], "id": self.to_thermal_zone_id}
                if self.to_thermal_zone_id is not None
                else None
            ),
        }
