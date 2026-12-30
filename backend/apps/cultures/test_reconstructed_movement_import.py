import json
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.management import CommandError
from django.db import DatabaseError, connection
from django.test import TestCase
from django.urls import reverse

from apps.accounts.management.commands.anonymize_prod_copy import Command as Anonymizer
from apps.accounts.models import OrganizationMembership
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)

from . import reconstructed_movement_import as importer
from .data_health_history import (
    check_reconstructed_movement_period_snapshot,
    check_reconstructed_movement_references,
)
from .historical_location_transitions import project_historical_transitions
from .location_deletion import REASON_HISTORY, thermal_zone_usage_reasons
from .models import (
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
    ThermalZone,
)

from .reconstructed_movement_test_fixtures import ImportFixtures, paris


class ReconstructedMovementImportTests(ImportFixtures, TestCase):
    def source_state(self):
        return [
            list(model.objects.order_by("pk").values())
            for model in (
                Box,
                BoxLocation,
                BoxMovement,
                HistoricalBoxMovement,
                BiologicalMeasurement,
                HistoricalTemperatureReading,
                HistoricalTemperatureEvidence,
                ThermalZone,
            )
        ]

    def test_plan_and_import_store_every_status_and_exact_projection_with_no_source_changes(
        self,
    ):
        self.observe_pair(self.box)
        period_ids = self.period_pair(self.box)
        unpaired = self.make_box(2)
        self.observe_pair(unpaired)
        represented = self.make_box(3)
        self.observe_pair(represented)
        self.movement(represented)
        unresolved = self.make_box(4)
        self.observe_pair(unresolved, "0")
        ambiguous = self.make_box(5)
        self.observe_pair(ambiguous)
        self.period_pair(ambiguous)
        BoxLocation.objects.create(
            box=ambiguous,
            thermal_zone=self.zone15,
            starts_at=paris(18),
            ends_at=paris(20),
        )
        legacy_box = self.make_box(6)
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
        foreign = self.make_box(7, strain=self.make_strain(self.other, number=2))
        self.observe_pair(foreign)
        before = self.source_state()
        live = project_historical_transitions(organization_id=self.org.pk)
        plan = self.command()
        self.assertEqual(self.command(), plan)
        self.assertEqual(
            {key: value for key, value in plan.items() if key != "fingerprint"},
            {
                "policy": importer.POLICY,
                "boxes": 8,
                "boxes_without_transitions": 2,
                "transitions": 6,
                "statuses": {
                    "established": 2,
                    "already_represented": 2,
                    "environment_only": 1,
                    "review": 1,
                },
                "blockers": {
                    "location_mapping_unavailable": 1,
                    "location_period_conflict": 1,
                },
                "proven_period_pairs": 1,
            },
        )
        self.assertNotIn("Synthetic", json.dumps(plan))
        self.assertEqual(self.source_state(), before)
        self.assertFalse(ReconstructedBoxMovement.objects.exists())
        self.assertFalse(ReconstructedMovementImport.objects.exists())
        self.assertFalse(self.import_audits().exists())

        with self.assertNumQueries(18):
            self.assertEqual(self.apply(plan), {**plan, "result": "applied"})
        rows = list(ReconstructedBoxMovement.objects.order_by("box_id"))
        self.assertEqual([row.to_projection() for row in rows], live)
        self.assertEqual([row.revision for row in rows], [1] * 6)
        self.assertEqual([row.organization_id for row in rows], [self.org.pk] * 6)
        self.assertEqual(
            (rows[0].origin_location_id, rows[0].destination_location_id), period_ids
        )
        for row in rows[1:]:
            self.assertEqual(
                (row.origin_location_id, row.destination_location_id), (None, None)
            )
        self.assertEqual(rows[3].to_environment_c, "0")
        self.assertIsNone(rows[3].from_thermal_zone_id)
        self.assertEqual(self.source_state(), before)
        receipt = ReconstructedMovementImport.objects.get()
        audit = self.import_audits().get()
        self.assertEqual(
            (receipt.organization_id, receipt.actor_id), (self.org.pk, self.admin.pk)
        )
        self.assertEqual(receipt.fingerprint, plan["fingerprint"])
        self.assertIsNotNone(receipt.imported_at)
        self.assertEqual(audit.user_id, receipt.actor_id)
        self.assertEqual(audit.object_id, str(receipt.pk))
        self.assertEqual(audit.metadata["counts"], receipt.counts)
        self.assertEqual(
            audit.metadata["catalogue_action"]["code"],
            "reconstructed_movements_imported",
        )

    @skipUnless(
        connection.vendor == "sqlite",
        "Malformed synthetic source fixtures bypass SQLite model guards",
    )
    def test_every_projected_blocker_is_counted_and_stored(self):
        zone12 = self.mapping_zone(12, number=201)
        self.mapping_zone(12, number=202)
        self.observe_pair(self.box, "12")
        expected = {self.box.pk: {"location_mapping_ambiguous"}}

        def case(number, *blockers, destination="10", **options):
            box = self.make_box(number)
            expected[box.pk] = set(blockers)
            return box, self.observe_pair(box, destination, **options)

        case(2, "source_box_identity_unavailable", evidence=False)
        case(3, "source_box_identity_mismatch", source_box="IMF-LAB-1.099")
        case(4, "source_not_validated", source_file="synthetic-unverified.xlsx")
        case(5, "observation_source_value_conflict", source_value="20")
        case(6, "observation_week_inconsistent", source_iso_week=6)
        _, (pending, _) = case(7, "observation_association_not_confirmed")
        HistoricalTemperatureReading._base_manager.filter(pk=pending.pk).update(
            association_status="pending_review"
        )
        _, (foreign, _) = case(8, "observation_environment_from_other_box")
        BiologicalMeasurement.objects.filter(
            pk=foreign.biological_measurement_id
        ).update(environment_source_box=self.box)

        box = self.make_box(9)
        first = self.observe(box, 7, "15")
        skipped = self.observe(box, 8, "10", evidence=False)
        self.observe(box, 9, "10")
        HistoricalTemperatureReading._base_manager.filter(pk=skipped.pk).update(
            temperature_c="invalid"
        )
        expected[box.pk] = {
            "observation_temperature_invalid",
            "source_box_identity_unavailable",
        }
        duplicate_box = self.make_box(10)
        self.observe_pair(duplicate_box)
        duplicate_measurement = BiologicalMeasurement.objects.create(
            box=duplicate_box,
            measured_on=first.biological_measurement.measured_on,
            polyp_count=0,
            ephyrae_count=0,
            duplicate_of=first.biological_measurement,
        )
        HistoricalTemperatureReading._base_manager.bulk_create(
            [
                HistoricalTemperatureReading(
                    biological_measurement=duplicate_measurement,
                    iso_year=2026,
                    iso_week=7,
                    temperature_c="13",
                ),
            ]
        )
        expected[duplicate_box.pk] = {
            "observation_measurement_not_canonical",
            "source_box_identity_unavailable",
            "observations_conflict_in_week",
            "location_mapping_unavailable",
        }
        box, _ = case(11, "multiple_recorded_candidates")
        self.movement(box, day=10)
        self.movement(box, day=17)
        box, _ = case(12, "conflicting_recorded_movement")
        self.movement(box, origin=zone12)
        box, _ = case(13, "location_period_conflict")
        BoxLocation.objects.create(
            box=box, thermal_zone=self.zone15, starts_at=paris(1)
        )
        box, _ = case(
            14,
            "recorded_location_data_not_comparable",
            "location_mapping_unavailable",
            destination="0",
        )
        self.movement(box)

        plan = self.command()
        self.apply(plan)
        actual = {box_id: set() for box_id in expected}
        counts = {}
        for row in ReconstructedBoxMovement.objects.all():
            actual[row.box_id].update(row.blockers)
            for blocker in row.blockers:
                counts[blocker] = counts.get(blocker, 0) + 1
        self.assertEqual(actual, expected)
        self.assertEqual(plan["blockers"], counts)
        self.assertEqual(set(counts), set().union(*expected.values()))

    def test_actor_fingerprint_and_institution_are_required_and_validated(self):
        self.observe_pair(self.box)
        plan = self.command()
        with self.assertRaisesMessage(CommandError, "--apply requires"):
            self.command(apply=True)
        with self.assertRaisesMessage(CommandError, "only used with --apply"):
            self.command(actor=self.admin.pk)
        with self.assertRaisesMessage(CommandError, "64-character fingerprint"):
            self.command(apply=True, actor=self.admin.pk, fingerprint="wrong")
        outsider = get_user_model().objects.create_user(
            username="synthetic_outsider", email="synthetic_outsider@example.invalid"
        )
        OrganizationMembership.objects.create(
            organization=self.other, user=outsider, role="admin"
        )
        with self.assertRaisesMessage(CommandError, "active Admin of this institution"):
            self.command(apply=True, actor=outsider.pk, fingerprint=plan["fingerprint"])
        with self.assertRaisesMessage(CommandError, "no reconstruction policy"):
            self.command(institution=self.other.pk)
        with self.assertRaisesMessage(CommandError, "no reconstruction policy"):
            self.command(
                institution=self.other.pk,
                apply=True,
                actor=outsider.pk,
                fingerprint=plan["fingerprint"],
            )
        self.assertFalse(ReconstructedMovementImport.objects.exists())
        self.assertFalse(ReconstructedBoxMovement.objects.exists())
        self.assertFalse(self.import_audits().exists())

    def test_stale_plan_refuses_replay_does_not_rebuild_and_new_plan_cannot_replace(
        self,
    ):
        self.observe_pair(self.box)
        stale = self.command()
        # A new representation changes the plan even though the number of transitions is unchanged.
        self.movement(self.box)
        with self.assertRaisesMessage(CommandError, "plan is stale"):
            self.apply(stale)
        self.assertFalse(ReconstructedBoxMovement.objects.exists())
        self.assertFalse(ReconstructedMovementImport.objects.exists())
        self.assertFalse(self.import_audits().exists())

        accepted = self.command()
        self.apply(accepted)
        before = list(ReconstructedBoxMovement.objects.values())
        self.make_box(8)
        different = self.command()
        with patch.object(
            importer,
            "_build_plan",
            side_effect=AssertionError("do not rebuild on replay"),
        ):
            self.assertEqual(
                self.apply(accepted), {**accepted, "result": "already_imported"}
            )
            with self.assertRaisesMessage(
                CommandError, "already imported a different plan"
            ):
                self.apply(different)
        self.assertEqual(list(ReconstructedBoxMovement.objects.values()), before)
        self.assertEqual(ReconstructedMovementImport.objects.count(), 1)
        self.assertEqual(self.import_audits().count(), 1)

    def test_empty_plan_still_creates_the_institution_marker_once(self):
        plan = self.command()
        self.assertEqual(plan["transitions"], 0)
        self.assertEqual(plan["boxes_without_transitions"], plan["boxes"])
        self.assertEqual(self.apply(plan)["result"], "applied")
        self.assertEqual(self.apply(plan)["result"], "already_imported")
        self.assertFalse(ReconstructedBoxMovement.objects.exists())
        self.assertEqual(ReconstructedMovementImport.objects.count(), 1)
        self.assertEqual(self.import_audits().count(), 1)

    def test_error_after_all_writes_rolls_back_movements_receipt_and_audit(self):
        self.observe_pair(self.box)
        plan, before = self.command(), self.source_state()
        write = importer.write_reconstructed_movement_import

        def failing_writer(*args, **kwargs):
            write(*args, **kwargs)
            self.assertEqual(ReconstructedBoxMovement.objects.count(), 1)
            self.assertEqual(ReconstructedMovementImport.objects.count(), 1)
            self.assertEqual(self.import_audits().count(), 1)
            raise DatabaseError("synthetic confidential detail")

        with patch.object(
            importer, "write_reconstructed_movement_import", side_effect=failing_writer
        ):
            with self.assertRaisesMessage(
                CommandError, "no import changes were committed"
            ) as error:
                self.apply(plan)
        self.assertNotIn("confidential", str(error.exception))
        self.assertFalse(ReconstructedBoxMovement.objects.exists())
        self.assertFalse(ReconstructedMovementImport.objects.exists())
        self.assertFalse(self.import_audits().exists())
        self.assertEqual(self.source_state(), before)

    def test_plan_query_budget_is_fixed_across_box_counts(self):
        self.observe_pair(self.box)
        with self.assertNumQueries(11):
            self.assertEqual(self.command()["transitions"], 1)
        for number in range(2, 20):
            self.observe_pair(self.make_box(number))
        with self.assertNumQueries(11):
            plan = self.command()
            self.assertEqual(plan["transitions"], 19)
        with self.assertNumQueries(18):
            self.assertEqual(self.apply(plan)["result"], "applied")

    def test_existing_history_overview_and_journal_responses_are_identical(self):
        self.observe_pair(self.box)
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.ACTIVE)
        self.client.force_login(self.admin)
        routes = [
            ("api_box_history", [self.box.pk]),
            ("api_box_detail", [self.box.pk]),
            ("api_thermal_zone_history", [self.zone15.pk]),
            ("api_thermal_zone_history_summary", [self.zone15.pk]),
            ("api_overview_active_boxes", []),
            ("api_account_audit_log", []),
            ("api_profile_actions", []),
            ("api_account_audit_journal", []),
            ("api_profile_journal", []),
        ]

        def responses():
            results = {}
            for name, args in routes:
                response = self.client.get(
                    reverse(name, args=args), HTTP_X_ORGANIZATION_ID=str(self.org.pk)
                )
                self.assertEqual(response.status_code, 200, name)
                results[name] = response.json()
            return results

        before = responses()
        self.apply(self.command())
        self.assertEqual(responses(), before)

    def test_period_snapshot_does_not_block_or_follow_existing_period_deletions(self):
        self.observe_pair(self.box)
        origin, destination = self.period_pair(self.box)
        self.apply(self.command())
        checks = {"organization_id": self.org.pk, "example_limit": 3}
        self.assertEqual(
            check_reconstructed_movement_period_snapshot(**checks).count, 0
        )
        BoxLocation.objects.filter(pk=destination).delete()
        row = ReconstructedBoxMovement.objects.get()
        self.assertEqual(
            (row.origin_location_id, row.destination_location_id), (origin, destination)
        )
        self.assertEqual(check_reconstructed_movement_references(**checks).count, 0)
        warning = check_reconstructed_movement_period_snapshot(**checks)
        self.assertTrue(warning.warning)
        self.assertEqual(warning.examples, (row.pk,))

    def test_health_location_guard_and_anonymizer_use_stored_rows(self):
        self.observe_pair(self.box, source_box="Synthetic private sheet label")
        self.apply(self.command())
        self.assertEqual(
            check_reconstructed_movement_references(
                organization_id=self.org.pk, example_limit=3
            ).count,
            0,
        )
        # The stored reference protects the location even if the original mapping period is no longer present.
        BoxLocation.objects.filter(thermal_zone=self.zone15).delete()
        self.assertIn(REASON_HISTORY, thermal_zone_usage_reasons(self.zone15))
        row = ReconstructedBoxMovement.objects.get()
        before = self.source_state()
        self.assertIn(
            "Synthetic private sheet label", row.evidence["source_box_labels"]
        )
        anonymizer = Anonymizer()
        self.assertEqual(anonymizer._anonymize_reconstructed_movements(), 1)
        self.assertEqual(anonymizer._anonymize_reconstructed_movements(), 0)
        row.refresh_from_db()
        self.assertEqual(row.evidence["source_box_labels"], [])
        self.assertEqual(row.evidence["origin_observation"]["sources"], [])
        self.assertEqual(row.evidence["destination_observation"]["sources"], [])
        self.assertEqual(self.source_state(), before)
        self.assertEqual(row.from_environment_c, "15.00")
        foreign_zone = ThermalZone.objects.create(
            organization=self.other, name="Synthetic foreign"
        )
        ReconstructedBoxMovement.objects.filter(pk=row.pk).update(
            from_thermal_zone=foreign_zone
        )
        bad = check_reconstructed_movement_references(
            organization_id=self.org.pk, example_limit=3
        )
        self.assertEqual(bad.examples, (row.pk,))
        self.assertEqual(
            check_reconstructed_movement_references(
                organization_id=self.other.pk, example_limit=3
            ).count,
            0,
        )
