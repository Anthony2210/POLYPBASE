"""Stored snapshots of the historical temperature movement projection."""

from datetime import date, timedelta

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
    # Admin removal marks the row without deleting it; undo clears these fields.
    is_removed = models.BooleanField(default=False, db_default=False)
    removed_at = models.DateTimeField(null=True, blank=True)
    removed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="+",
    )
    removal_reason = models.CharField(
        max_length=240, default="", db_default="", blank=True
    )
    # Preserves the imported origin zone ID if an Admin removal relinks this
    # row's origin, so data health compares the original import against source.
    imported_from_thermal_zone_id = models.PositiveBigIntegerField(
        null=True, blank=True
    )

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
            models.CheckConstraint(
                condition=Q(
                    is_removed=False,
                    removed_at__isnull=True,
                    removed_by__isnull=True,
                    removal_reason="",
                )
                | Q(
                    is_removed=True,
                    removed_at__isnull=False,
                    removed_by__isnull=False,
                ),
                name="recon_move_removed_state_valid",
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

    def imported_bounds(self):
        """Return (starts_on, ends_before) from the immutable source readings."""
        origin_week = date.fromisoformat(
            self.evidence["origin_observation"]["week_start"]
        )
        destination_week = date.fromisoformat(
            self.evidence["destination_observation"]["week_start"]
        )
        return origin_week, destination_week + timedelta(days=7)

    def imported_from_zone_id(self):
        """Return the origin zone ID captured at import time."""
        if self.imported_from_thermal_zone_id is not None:
            return self.imported_from_thermal_zone_id
        return self.from_thermal_zone_id

    def imported_period_pair(self):
        """Return the (origin_location_id, destination_location_id) captured at import."""
        pair = self.evidence.get("representation") or {}
        if pair.get("kind") != "location_periods":
            return None, None
        return pair.get("origin_location_id"), pair.get("destination_location_id")

    def has_active_admin_edit(self):
        """True when current stored fields differ from the imported snapshot."""
        return (
            self.is_removed
            or (self.starts_on, self.ends_before) != self.imported_bounds()
            or self.from_thermal_zone_id != self.imported_from_zone_id()
            or (self.origin_location_id, self.destination_location_id)
            != self.imported_period_pair()
        )

    def _effective_representation(self):
        representation = self.evidence.get("representation")
        if (
            isinstance(representation, dict)
            and representation.get("kind") == "location_periods"
            and self.origin_location_id is not None
            and self.destination_location_id is not None
        ):
            return {
                **representation,
                "origin_location_id": self.origin_location_id,
                "destination_location_id": self.destination_location_id,
            }
        return representation

    def to_projection(self):
        """Return the current effective projection fields, with no live source reads."""
        gap_weeks = (self.ends_before - self.starts_on).days // 7 - 1
        interval = {
            **self.evidence["interval"],
            "starts_on": self.starts_on.isoformat(),
            "ends_before": self.ends_before.isoformat(),
        }
        if "observation_week_gap" in interval:
            interval["observation_week_gap"] = gap_weeks
        return {
            **self.evidence,
            "id": self.source_key,
            "box_id": self.box_id,
            "status": self.status,
            "blockers": self.blockers,
            "from_environment_c": self.from_environment_c,
            "to_environment_c": self.to_environment_c,
            "representation": self._effective_representation(),
            "interval": interval,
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

    def imported_projection(self):
        """Return the unmodified import baseline for source-drift comparison."""
        imported_start, imported_end = self.imported_bounds()
        imported_from_id = self.imported_from_zone_id()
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
                "starts_on": imported_start.isoformat(),
                "ends_before": imported_end.isoformat(),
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
                {**self.evidence["from_thermal_zone"], "id": imported_from_id}
                if imported_from_id is not None
                else None
            ),
            "to_thermal_zone": (
                {**self.evidence["to_thermal_zone"], "id": self.to_thermal_zone_id}
                if self.to_thermal_zone_id is not None
                else None
            ),
        }
