"""History checks of ``check_data_health``: movements, measurements, references, audits, taxonomy.

Split from ``test_data_health`` to keep each test module reviewable. Same fake
data approach: one clean and one failing case per check.
"""

from datetime import date, timedelta
from unittest import skipUnless

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, TransactionTestCase

from apps.accounts.management.commands.anonymize_prod_copy import Command as Anonymizer
from apps.audit.models import AuditLog
from apps.cultures.data_health import run_data_health
from apps.cultures.historical_location_transitions import project_historical_transitions
from apps.cultures.models import (
    Box,
    BoxLocation,
    BoxMovement,
    ReconstructedBoxMovement,
    ThermalZone,
)
from apps.cultures.reconstructed_movement_edits import (
    apply_reconstructed_movement_removal,
    apply_reconstructed_movement_undo,
    plan_reconstructed_movement_removal,
    plan_reconstructed_movement_undo,
)
from apps.cultures.reconstructed_movement_test_fixtures import ImportFixtures
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureReading,
)
from apps.taxonomy.models import (
    GlobalStrainIdentity,
    LocalStrainIdentity,
    OrganizationSpeciesCode,
    Strain,
)

from .data_health_history import KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS
from .test_data_health import (
    DataHealthFixtures,
    DataHealthTestCase,
    SchemaSurgeryMixin,
    T0,
)


class DataHealthHistoryCheckTests(DataHealthTestCase):
    def test_weekly_movement_candidates(self):
        code, report = self.run_json()
        self.assert_clean(report, "weekly_movement_candidates")
        ordinary = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.ORDINARY,
        )
        unclassified = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=2),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "weekly_movement_candidates")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"][0]["box_id"], self.box.pk)
        self.assertEqual(
            set(result["examples"][0]["movement_ids"]), {ordinary.pk, unclassified.pk}
        )

    def test_unclassified_movements(self):
        code, report = self.run_json()
        self.assert_clean(report, "unclassified_movements")
        movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        code, report = self.run_json()
        result = self.check(report, "unclassified_movements")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [movement.pk])

    def test_movement_foreign_period_link(self):
        code, report = self.run_json()
        self.assert_clean(report, "movement_foreign_period_link")
        other_box = self._make_box("AAA-BBB-1.002")
        other_location = BoxLocation.objects.create(
            box=other_box, thermal_zone=self.zone, starts_at=T0
        )
        movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone,
            moved_at=T0,
            kind=BoxMovement.Kind.INITIAL_LOCATION,
            destination_location=other_location,
        )
        code, report = self.run_json()
        result = self.check(report, "movement_foreign_period_link")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [movement.pk])

    def test_movement_period_mismatch(self):
        code, report = self.run_json()
        self.assert_clean(report, "movement_period_mismatch")
        movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=3),
            kind=BoxMovement.Kind.INITIAL_LOCATION,
        )
        code, report = self.run_json()
        result = self.check(report, "movement_period_mismatch")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [movement.pk])

    def test_measurement_null_vs_zero(self):
        code, report = self.run_json()
        self.assert_clean(report, "measurement_null_vs_zero")
        BiologicalMeasurement.objects.bulk_create(
            [
                BiologicalMeasurement(
                    box=self.box,
                    measured_on=date(2026, 12, 2),
                    polyp_count=1,
                    strobila_count=None,
                    origin=BiologicalMeasurement.Origin.DIRECT_ENTRY,
                    observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
                    week_start=BiologicalMeasurement.week_start_for(date(2026, 12, 2)),
                )
            ]
        )
        code, report = self.run_json()
        result = self.check(report, "measurement_null_vs_zero")
        self.assertEqual(result["count"], 1)
        self.assertEqual(len(result["examples"]), 1)

    def test_measurement_week_duplicates_ignores_box_creation_bonus(self):
        # A Box-creation bonus and a regular record share one ISO week. The
        # partial unique constraint excludes origin=box_creation, so this is
        # not a weekly duplicate (the bonus never occupies the weekly slot).
        code, report = self.run_json()
        self.assert_clean(report, "measurement_week_duplicates")
        self._make_measurement(
            self.box,
            date(2026, 11, 25),
            polyp_count=4,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            strobila_count=None,
        )
        code, report = self.run_json()
        self.assert_clean(report, "measurement_week_duplicates")

    def test_foreign_zone_reference(self):
        code, report = self.run_json()
        self.assert_clean(report, "foreign_zone_reference")
        box = self._make_box("AAA-BBB-1.002", thermal_zone=self.foreign_zone)
        location = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.foreign_zone, starts_at=T0
        )
        code, report = self.run_json()
        result = self.check(report, "foreign_zone_reference")
        self.assertEqual(result["count"], 2)
        relations = {e["relation"] for e in result["examples"]}
        self.assertEqual(relations, {"Box.thermal_zone", "BoxLocation.thermal_zone"})
        self.assertIn(
            box.pk,
            [
                e["id"]
                for e in result["examples"]
                if e["relation"] == "Box.thermal_zone"
            ],
        )
        self.assertIn(
            location.pk,
            [
                e["id"]
                for e in result["examples"]
                if e["relation"] == "BoxLocation.thermal_zone"
            ],
        )

    def test_foreign_strain_reference(self):
        code, report = self.run_json()
        self.assert_clean(report, "foreign_strain_reference")
        box = self._make_box("AAA-BBB-1.002", strain=self.foreign_strain)
        code, report = self.run_json()
        result = self.check(report, "foreign_strain_reference")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [box.pk])

    def test_measurement_foreign_reference(self):
        code, report = self.run_json()
        self.assert_clean(report, "measurement_foreign_reference")
        foreign_box = self._make_box(
            "CCC-DDD-1.001", organization=self.other_org, strain=self.foreign_strain
        )
        user = get_user_model().objects.create_user(
            username="outsider", email="outsider@example.com"
        )
        foreign_measurement = self._make_measurement(foreign_box, date(2026, 11, 25))
        BiologicalMeasurement.objects.bulk_create(
            [
                BiologicalMeasurement(
                    box=self.box,
                    measured_on=date(2026, 12, 2),
                    polyp_count=1,
                    environment_source_box=foreign_box,
                    week_start=BiologicalMeasurement.week_start_for(date(2026, 12, 2)),
                ),
                BiologicalMeasurement(
                    box=self.box,
                    measured_on=date(2026, 12, 9),
                    polyp_count=1,
                    duplicate_of=foreign_measurement,
                    week_start=BiologicalMeasurement.week_start_for(date(2026, 12, 9)),
                ),
                BiologicalMeasurement(
                    box=self.box,
                    measured_on=date(2026, 12, 16),
                    polyp_count=1,
                    original_observer=user,
                    observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
                    week_start=BiologicalMeasurement.week_start_for(date(2026, 12, 16)),
                ),
            ]
        )
        code, report = self.run_json()
        result = self.check(report, "measurement_foreign_reference")
        self.assertEqual(result["count"], 3)
        self.assertEqual(len(result["examples"]), 3)

    def test_movement_without_audit(self):
        code, report = self.run_json()
        self.assert_clean(report, "movement_without_audit")
        movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.INITIAL_LOCATION,
        )
        code, report = self.run_json()
        result = self.check(report, "movement_without_audit")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [movement.pk])

    def test_audit_dangling_movement_reference(self):
        code, report = self.run_json()
        self.assert_clean(report, "audit_dangling_movement_reference")
        audit = AuditLog.objects.create(
            organization=self.org,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            metadata={"movement_id": 999999},
        )
        code, report = self.run_json()
        result = self.check(report, "audit_dangling_movement_reference")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [audit.pk])

    def _movement_audit(
        self, movement_id, *, action=AuditLog.Action.UPDATE, metadata=None, **kwargs
    ):
        audit_metadata = {"movement_id": movement_id}
        audit_metadata.update(metadata or {})
        return AuditLog.objects.create(
            organization=self.org,
            action=action,
            object_type="box",
            object_id=self.box.global_code,
            metadata=audit_metadata,
            **kwargs,
        )

    def test_intentional_movement_removal_is_not_a_dangling_audit(self):
        movement_audit = self._movement_audit(987654)
        removal = self._movement_audit(
            987654,
            action=AuditLog.Action.DELETION,
            metadata={
                "event": "box_movement_removed",
                "box_id": self.box.pk,
                "removed_period_ids": [987650, 987651],
            },
        )
        code, report = self.run_json()
        self.assert_clean(report, "audit_dangling_movement_reference")
        self.assertNotIn(
            movement_audit.pk,
            self.check(report, "audit_dangling_movement_reference")["examples"],
        )
        self.assertNotIn(
            removal.pk,
            self.check(report, "audit_dangling_movement_reference")["examples"],
        )

    def test_known_deleted_test_movement_audits_are_a_warning(self):
        self.assertEqual(len(KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS), 74)
        known = [
            self._movement_audit(999999, pk=pk)
            for pk in sorted(KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS)[:2]
        ]
        code, report = self.run_json()
        self.assertEqual(code, 0)
        self.assert_clean(report, "audit_dangling_movement_reference")
        result = self.check(report, "legacy_audit_dangling_movement_reference")
        self.assertEqual(result["severity"], "warning")
        self.assertEqual(result["count"], 2)
        self.assertEqual(result["examples"], [audit.pk for audit in known])

    def test_known_audit_id_referencing_a_persisted_movement_is_clean(self):
        movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        self._movement_audit(movement.pk, pk=min(KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS))
        code, report = self.run_json()
        self.assert_clean(report, "legacy_audit_dangling_movement_reference")
        self.assert_clean(report, "audit_dangling_movement_reference")

    def test_new_orphan_still_fails_next_to_known_ones(self):
        self._movement_audit(999999, pk=min(KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS))
        new = self._movement_audit(999998)
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "audit_dangling_movement_reference")
        self.assertEqual(result["severity"], "error")
        self.assertEqual(result["examples"], [new.pk])
        self.assertEqual(
            self.check(report, "legacy_audit_dangling_movement_reference")["count"], 1
        )

    def test_deleting_a_surviving_legacy_movement_fails(self):
        movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        audit = self._movement_audit(movement.pk)
        code, report = self.run_json()
        self.assert_clean(report, "audit_dangling_movement_reference")
        movement.delete()
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "audit_dangling_movement_reference")
        self.assertEqual(result["examples"], [audit.pk])
        self.assert_clean(report, "legacy_audit_dangling_movement_reference")

    def test_audit_dangling_location_reference(self):
        code, report = self.run_json()
        self.assert_clean(report, "audit_dangling_location_reference")
        audit = AuditLog.objects.create(
            organization=self.org,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            metadata={
                "closed_location_ids": [999999],
                "legacy_closed_location_ids": [888888, "not-a-number"],
            },
        )
        # A legacy non-array value must be skipped, never crash the command.
        AuditLog.objects.create(
            organization=self.org,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            metadata={"closed_location_ids": "not-an-array"},
        )
        code, report = self.run_json()
        result = self.check(report, "audit_dangling_location_reference")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [audit.pk])
        self.assertEqual(result["skipped_non_integer_values"], 1)

    def test_intentionally_removed_period_is_not_a_dangling_audit(self):
        self._movement_audit(987654, metadata={"closed_location_ids": [987650]})
        self._movement_audit(
            987654,
            action=AuditLog.Action.DELETION,
            metadata={
                "event": "box_movement_removed",
                "removed_period_ids": [987650],
            },
        )
        _, report = self.run_json()
        self.assert_clean(report, "audit_dangling_location_reference")

    def test_global_identity_multiple_species(self):
        code, report = self.run_json()
        self.assert_clean(report, "global_identity_multiple_species")
        identity = GlobalStrainIdentity.objects.create()
        self.strain.global_identity = identity
        self.strain.save()
        other = Strain.objects.create(
            species=self.species_b,
            organization=self.other_org,
            code="CCC-DDD-2",
            global_identity=identity,
        )
        code, report = self.run_json()
        result = self.check(report, "global_identity_multiple_species")
        self.assertEqual(result["count"], 2)
        self.assertEqual(
            {e["id"] for e in result["examples"]}, {self.strain.pk, other.pk}
        )

    def test_local_identity_assignment_mismatch(self):
        code, report = self.run_json()
        self.assert_clean(report, "local_identity_assignment_mismatch")
        foreign_assignment = OrganizationSpeciesCode.objects.create(
            organization=self.other_org, species=self.species, code="ZZZ"
        )
        LocalStrainIdentity.objects.create(
            strain=self.strain, species_code_assignment=foreign_assignment
        )
        code, report = self.run_json()
        result = self.check(report, "local_identity_assignment_mismatch")
        self.assertEqual(result["count"], 1)
        self.assertEqual(len(result["examples"]), 1)


class DataHealthHistorySchemaTests(
    SchemaSurgeryMixin, DataHealthFixtures, TransactionTestCase
):
    """CHECK-constraint failing case; runs on SQLite (PRAGMA) and PostgreSQL."""

    def setUp(self):
        self._build_baseline()

    def test_movement_week_key_mismatch(self):
        code, report = self.run_json()
        self.assert_clean(report, "movement_week_key_mismatch")
        movement = None
        self._drop_constraint(
            BoxMovement,
            "box_movement_week_matches_moved_at",
            fakes=lambda: [movement.pk],
        )
        movement = BoxMovement.objects.bulk_create(
            [
                BoxMovement(
                    box=self.box,
                    to_thermal_zone=self.zone_b,
                    moved_at=T0 + timedelta(days=1),
                    kind=BoxMovement.Kind.ORDINARY,
                    iso_week_start=date(2026, 1, 5),
                )
            ]
        )[0]
        code, report = self.run_json()
        result = self.check(report, "movement_week_key_mismatch")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [movement.pk])


@skipUnless(
    connection.vendor == "postgresql",
    "unique-constraint surgery uses the PostgreSQL schema editor and runs in "
    "the PostgreSQL CI job",
)
class DataHealthUniqueConstraintPostgresTests(
    SchemaSurgeryMixin, DataHealthFixtures, TransactionTestCase
):
    """Unique-constraint failing cases: PostgreSQL CI job only."""

    def setUp(self):
        self._build_baseline()

    def test_measurement_week_duplicates(self):
        code, report = self.run_json()
        self.assert_clean(report, "measurement_week_duplicates")
        duplicate = None
        self._drop_constraint(
            BiologicalMeasurement,
            "unique_biological_measurement_per_box_week",
            fakes=lambda: [duplicate.pk],
        )
        duplicate = self._make_measurement(self.box, date(2026, 11, 26), polyp_count=5)
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "measurement_week_duplicates")
        self.assertEqual(result["count"], 2)
        self.assertEqual(
            {e["id"] for e in result["examples"]},
            set(
                BiologicalMeasurement.objects.filter(box=self.box).values_list(
                    "pk", flat=True
                )
            ),
        )
        self.assertEqual(result["examples"][0]["box_id"], self.box.pk)

    def test_strain_species_code_duplicate(self):
        code, report = self.run_json()
        self.assert_clean(report, "strain_species_code_duplicate")
        duplicate = None
        self._drop_constraint(
            Strain, "unique_strain_per_species", fakes=lambda: [duplicate.pk]
        )
        duplicate = Strain.objects.create(
            species=self.species, organization=self.other_org, code="AAA-BBB-1"
        )
        code, report = self.run_json()
        result = self.check(report, "strain_species_code_duplicate")
        self.assertEqual(result["count"], 2)
        self.assertEqual(
            {e["id"] for e in result["examples"]}, {self.strain.pk, duplicate.pk}
        )
        self.assertEqual({e["code"] for e in result["examples"]}, {"AAA-BBB-1"})

    def test_owned_strain_global_duplicate(self):
        code, report = self.run_json()
        self.assert_clean(report, "owned_strain_global_duplicate")
        fakes = []
        self._drop_constraint(
            Strain, "unique_owned_strain_per_global_identity", fakes=lambda: fakes
        )
        identity = GlobalStrainIdentity.objects.create()
        fakes.append(
            Strain.objects.create(
                species=self.species,
                organization=self.org,
                code="AAA-BBB-2",
                global_identity=identity,
            ).pk
        )
        fakes.append(
            Strain.objects.create(
                species=self.species_b,
                organization=self.org,
                code="AAA-EEE-1",
                global_identity=identity,
            ).pk
        )
        code, report = self.run_json()
        result = self.check(report, "owned_strain_global_duplicate")
        self.assertEqual(result["count"], 2)
        self.assertEqual({e["id"] for e in result["examples"]}, set(fakes))


class ReconstructedMovementDriftDataHealthTests(ImportFixtures, TestCase):
    def _drift(self, *, organization_id=None):
        report = run_data_health(organization_id=organization_id, example_limit=10)
        return next(
            row
            for row in report["checks"]
            if row["name"] == "reconstructed_movement_source_drift"
        )

    def test_removing_only_historical_zone_period_does_not_hide_source_changes(self):
        edited = self.box
        untouched = self.make_box(2)
        self.observe_pair(edited)
        self.observe_pair(untouched)
        BoxLocation.objects.filter(thermal_zone=self.zone10).delete()
        _, destination_id = self.period_pair(edited)
        Box.objects.filter(pk=edited.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        self.apply(self.command())
        row = ReconstructedBoxMovement.objects.get(box=edited)
        self.assertEqual(row.destination_location_id, destination_id)
        self.assertEqual(self._drift(organization_id=self.org.pk)["count"], 0)

        scope = {
            "organization_id": self.org.pk,
            "box_id": edited.pk,
            "actor": self.admin,
        }
        remove = {**scope, "transition_id": row.source_key}
        preview = plan_reconstructed_movement_removal(**remove)
        removal = apply_reconstructed_movement_removal(
            **remove, expected_fingerprint=preview["fingerprint"]
        )
        self.assertFalse(BoxLocation.objects.filter(thermal_zone=self.zone10).exists())
        drift = self._drift(organization_id=self.org.pk)
        self.assertEqual(drift["count"], 0, drift["examples"])
        live = project_historical_transitions(organization_id=self.org.pk)
        self.assertEqual(
            {row["box_id"]: row["to_thermal_zone"] for row in live},
            {edited.pk: None, untouched.pk: None},
        )

        # A new competing historical zone must still change both boxes' mappings.
        competing_zone = self.mapping_zone(10, number=200)
        drift = self._drift(organization_id=self.org.pk)
        self.assertEqual(
            [(item["box_id"], item["difference"]) for item in drift["examples"]],
            [(edited.pk, "changed"), (untouched.pk, "changed")],
        )
        BoxLocation.objects.filter(thermal_zone=competing_zone).delete()

        for box in (edited, untouched):
            with self.subTest(box_id=box.pk):
                readings = HistoricalTemperatureReading._base_manager.filter(
                    biological_measurement__box=box, iso_week=8
                )
                original_status = readings.get().association_status
                readings.update(association_status="pending_review")
                drift = self._drift(organization_id=self.org.pk)
                readings.update(association_status=original_status)
                self.assertEqual(
                    [
                        (item["box_id"], item["difference"])
                        for item in drift["examples"]
                    ],
                    [(box.pk, "changed")],
                )

        undo = {**scope, "receipt_id": removal["receipt_id"]}
        preview = plan_reconstructed_movement_undo(**undo)
        apply_reconstructed_movement_undo(
            **undo, expected_fingerprint=preview["fingerprint"]
        )
        self.assertEqual(self._drift(organization_id=self.org.pk)["count"], 0)

        # An undone receipt must not hide an unrelated loss of that same period.
        BoxLocation.objects.get(pk=destination_id).delete()
        drift = self._drift(organization_id=self.org.pk)
        self.assertEqual(
            [(item["box_id"], item["difference"]) for item in drift["examples"]],
            [(edited.pk, "changed"), (untouched.pk, "changed")],
        )

    def test_reports_changed_removed_and_added_transitions_without_repairing(self):
        changed_box = self.box
        self.observe_pair(changed_box)
        disappeared_box = self.make_box(2)
        self.observe_pair(disappeared_box)
        appeared_box = self.make_box(3)
        self.observe(appeared_box, 7, "15.00")
        self.observe(appeared_box, 8, "15.00")

        # Unimported institution reports no drift.
        self.assertEqual(self._drift(organization_id=self.org.pk)["count"], 0)

        self.apply(self.command())
        clean = self._drift(organization_id=self.org.pk)
        self.assertEqual(
            (clean["count"], clean["severity"], clean["ok"]), (0, "warning", True)
        )

        # Display-only updates and anonymization do not trigger false drift.
        ThermalZone.objects.filter(pk=self.zone15.pk).update(name="Renamed 15")
        Box.objects.filter(pk=changed_box.pk).update(status=Box.Status.ACTIVE)
        Anonymizer()._anonymize_reconstructed_movements()
        self.assertEqual(self._drift(organization_id=self.org.pk)["count"], 0)

        stored_before = list(ReconstructedBoxMovement.objects.order_by("pk").values())

        # Apply PostgreSQL-valid post-import source changes:
        # changed (invalidated reading), stored_only (box retired by merge),
        # and projected_only (new reading adding a transition).
        HistoricalTemperatureReading._base_manager.filter(
            biological_measurement__box=changed_box, iso_week=8
        ).update(association_status="pending_review")
        Box.objects.filter(pk=disappeared_box.pk).update(merged_into=appeared_box)
        self.observe(appeared_box, 9, "10")

        drift = self._drift(organization_id=self.org.pk)
        self.assertEqual(drift["severity"], "warning")
        self.assertFalse(drift["ok"])
        self.assertEqual(drift["count"], 3)
        by_box = {item["box_id"]: item for item in drift["examples"]}
        self.assertEqual(by_box[changed_box.pk]["difference"], "changed")
        self.assertEqual(by_box[disappeared_box.pk]["difference"], "stored_only")
        self.assertEqual(by_box[appeared_box.pk]["difference"], "projected_only")
        self.assertNotIn("id", by_box[appeared_box.pk])
        # Unrelated institution stays clean when scoped.
        self.assertEqual(self._drift(organization_id=self.other.pk)["count"], 0)
        # Check is strictly read-only: stored rows are untouched.
        self.assertEqual(
            list(ReconstructedBoxMovement.objects.order_by("pk").values()),
            stored_before,
        )
