"""Unit tests for the shared reconstructed-movement reader."""

from unittest.mock import patch

from django.test import TestCase

from apps.measurements.models import HistoricalTemperatureReading

from . import historical_location_transitions as projection
from .models import (
    BoxLocation,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
    ThermalZone,
)
from .reconstructed_movement_reader import (
    has_reconstructed_movement_import,
    read_reconstructed_movements,
    read_reconstructed_movements_by_box,
)
from .reconstructed_movement_test_fixtures import ImportFixtures, paris


class ReconstructedMovementReaderTests(ImportFixtures, TestCase):
    def test_receipt_is_the_only_switch_and_never_mixes_sources(self):
        self.observe_pair(self.box)
        projected = read_reconstructed_movements(organization_id=self.org.pk)
        self.assertEqual(len(projected), 1)
        self.assertFalse(has_reconstructed_movement_import(organization_id=self.org.pk))

        # A stored row without an import receipt is ignored: the receipt is the switch.
        ReconstructedBoxMovement.from_projection(self.org.pk, projected[0]).save()
        with patch.object(
            projection,
            "project_historical_transitions",
            wraps=projection.project_historical_transitions,
        ) as spy:
            self.assertEqual(
                read_reconstructed_movements(organization_id=self.org.pk), projected
            )
            self.assertEqual(spy.call_count, 1)

        # Clean up the unreceipted row, then run the real import.
        ReconstructedBoxMovement.objects.all().delete()
        self.apply(self.command())
        self.assertTrue(has_reconstructed_movement_import(organization_id=self.org.pk))

        with patch.object(
            projection,
            "project_historical_transitions",
            side_effect=AssertionError("projection must not run once imported"),
        ):
            stored = read_reconstructed_movements(organization_id=self.org.pk)
        self.assertEqual(stored, projected)

    def test_empty_import_receipt_switches_off_live_projection(self):
        self.apply(self.command())
        # Adding source readings after an empty import must not trigger projection.
        self.observe_pair(self.box)
        with patch.object(
            projection,
            "project_historical_transitions",
            side_effect=AssertionError("projection must not run once imported"),
        ):
            self.assertEqual(
                read_reconstructed_movements(organization_id=self.org.pk), []
            )

    def test_all_four_statuses_zero_celsius_and_post_import_immutability(self):
        self.observe_pair(self.box)
        self.period_pair(self.box)
        unpaired = self.make_box(2)
        self.observe_pair(unpaired)
        represented = self.make_box(3)
        self.observe_pair(represented)
        self.movement(represented)
        zero_zone = self.mapping_zone(0, number=150)
        zero_box = self.make_box(4)
        self.observe_pair(zero_box, "0")
        env_only = self.make_box(5)
        self.observe_pair(env_only, "7")
        review_box = self.make_box(6)
        self.observe_pair(review_box)
        self.period_pair(review_box)
        BoxLocation.objects.create(
            box=review_box,
            thermal_zone=self.zone15,
            starts_at=paris(18),
            ends_at=paris(20),
        )
        legacy_box = self.make_box(7)
        self.observe_pair(legacy_box)
        legacy_origin, legacy_destination = self.period_pair(legacy_box)
        HistoricalBoxMovement.objects.create(
            box=legacy_box,
            iso_year=2026,
            iso_week=7,
            from_thermal_zone=self.zone15,
            to_thermal_zone=self.zone10,
            origin_location_id=legacy_origin,
            destination_location_id=legacy_destination,
            candidate_key="a" * 64,
            plan_fingerprint="b" * 64,
        )
        empty_box = self.make_box(8)

        before = read_reconstructed_movements(organization_id=self.org.pk)
        self.assertEqual(
            {row["status"] for row in before},
            {"established", "already_represented", "environment_only", "review"},
        )
        zero_row = next(row for row in before if row["box_id"] == zero_box.pk)
        self.assertEqual(zero_row["to_environment_c"], "0")
        self.assertEqual(zero_row["to_thermal_zone"]["id"], zero_zone.pk)
        self.assertEqual(
            read_reconstructed_movements(
                organization_id=self.org.pk, box_ids=[empty_box.pk]
            ),
            [],
        )

        self.apply(self.command())
        self.assertEqual(
            read_reconstructed_movements(organization_id=self.org.pk), before
        )
        # Mutate source readings after import: stored rows remain the truth.
        HistoricalTemperatureReading._base_manager.filter(
            biological_measurement__box=unpaired
        ).update(temperature_c="15.00", association_status="pending_review")
        self.assertEqual(
            read_reconstructed_movements(organization_id=self.org.pk), before
        )

    def test_batch_reader_scopes_each_institution_and_uses_fixed_queries(self):
        self.observe_pair(self.box)
        other_box = self.make_box(1, strain=self.make_strain(self.other, number=2))
        self.observe_pair(other_box)
        merged = self.make_box(9)
        self.observe_pair(merged)
        merged.merged_into = self.box
        merged.save(update_fields=["merged_into"])

        before = read_reconstructed_movements_by_box(
            organization_ids=[self.org.pk, self.other.pk],
            boxes=[self.box, other_box, merged],
        )
        self.assertEqual(set(before), {self.box.pk})

        self.apply(self.command())
        self.assertFalse(
            ReconstructedMovementImport.objects.filter(organization=self.other).exists()
        )
        with self.assertNumQueries(2):
            after = read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk, self.other.pk],
                boxes=[self.box, other_box, merged],
            )
        self.assertEqual(after, before)

        # Scaling to more boxes keeps the exact same 2-query budget.
        more = [self.make_box(number) for number in range(10, 20)]
        with self.assertNumQueries(2):
            scaled = read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk, self.other.pk],
                boxes=[self.box, other_box, *more],
            )
        self.assertEqual(scaled, before)

        # A corrupted cross-institution zone pointer on a stored row is never disclosed.
        foreign_zone = ThermalZone.objects.create(
            organization=self.other, name="Synthetic secret zone"
        )
        ReconstructedBoxMovement.objects.filter(box=self.box).update(
            to_thermal_zone=foreign_zone
        )
        self.assertEqual(read_reconstructed_movements(organization_id=self.org.pk), [])
        self.assertEqual(
            read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk], boxes=[self.box]
            ),
            {},
        )
        # An empty box list issues zero queries.
        with self.assertNumQueries(0):
            self.assertEqual(
                read_reconstructed_movements(organization_id=self.org.pk, box_ids=[]),
                [],
            )
            self.assertEqual(
                read_reconstructed_movements_by_box(
                    organization_ids=[self.org.pk], boxes=[]
                ),
                {},
            )
