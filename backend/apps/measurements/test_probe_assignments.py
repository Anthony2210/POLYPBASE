from datetime import timedelta

from django.db import connection
from django.db.migrations.executor import MigrationExecutor


from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.test import TestCase, TransactionTestCase
from django.utils import timezone

from apps.cultures.data_health_history import (
    check_probe_assignment_cross_institution,
    check_probe_assignment_current,
    check_probe_assignment_overlap,
)
from apps.cultures.models import ThermalZone
from apps.measurements.models import Probe, ProbeLocationAssignment
from apps.organizations.models import Organization


class ProbeLocationAssignmentTests(TestCase):
    def setUp(self):
        self.organization = Organization.objects.create(name="Assignment lab")
        self.zone = ThermalZone.objects.create(organization=self.organization, name="A")
        self.probe = Probe.objects.create(
            organization=self.organization, thermal_zone=self.zone, code="P1"
        )

    def assignment(self, **kwargs):
        now = timezone.now()
        values = dict(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now,
        )
        values.update(kwargs)
        return ProbeLocationAssignment(**values)

    def test_end_must_be_after_start(self):
        now = timezone.now()
        assignment = self.assignment(
            valid_from=now, valid_to=now - timedelta(seconds=1)
        )
        with self.assertRaises(ValidationError):
            assignment.full_clean()
        with self.assertRaises(IntegrityError), transaction.atomic():
            assignment.save()

    def test_model_validation_rejects_cross_institution_location(self):
        other = Organization.objects.create(name="Other assignment lab")
        foreign_zone = ThermalZone.objects.create(organization=other, name="Foreign")
        with self.assertRaises(ValidationError):
            self.assignment(thermal_zone=foreign_zone).full_clean()

    def test_current_pointer_matches_any_current_assignment(self):
        now = timezone.now()
        another_zone = ThermalZone.objects.create(
            organization=self.organization, name="B"
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now - timedelta(days=2),
            valid_to=now + timedelta(days=2),
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=another_zone,
            valid_from=now - timedelta(days=1),
        )
        self.assertEqual(
            check_probe_assignment_current(
                organization_id=None, example_limit=10
            ).count,
            0,
        )

    def test_health_checks_report_missing_current_assignment_and_foreign_reference(
        self,
    ):
        self.assertEqual(
            check_probe_assignment_current(
                organization_id=None, example_limit=10
            ).count,
            1,
        )
        foreign = Organization.objects.create(name="Foreign assignment lab")
        foreign_zone = ThermalZone.objects.create(organization=foreign, name="Foreign")
        ProbeLocationAssignment.objects.create(
            probe=self.probe, thermal_zone=foreign_zone, valid_from=timezone.now()
        )
        self.assertEqual(
            check_probe_assignment_cross_institution(
                organization_id=None, example_limit=10
            ).count,
            1,
        )

    def test_postgresql_exclusion_blocks_same_pair_overlap_but_allows_other_location(
        self,
    ):
        if connection.vendor != "postgresql":
            self.skipTest("PostgreSQL GiST exclusion constraint")
        now = timezone.now()
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now,
            valid_to=now + timedelta(hours=2),
        )
        with self.assertRaises(IntegrityError), transaction.atomic():
            ProbeLocationAssignment.objects.create(
                probe=self.probe,
                thermal_zone=self.zone,
                valid_from=now + timedelta(hours=1),
            )
        another_zone = ThermalZone.objects.create(
            organization=self.organization, name="B"
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=another_zone,
            valid_from=now + timedelta(hours=1),
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now + timedelta(hours=2),
        )
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT pg_get_constraintdef(c.oid), n.nspname, o.opcname
                FROM pg_constraint c
                JOIN pg_index i ON i.indexrelid = c.conindid
                CROSS JOIN LATERAL unnest(i.indclass) WITH ORDINALITY AS opclass(oid, position)
                JOIN pg_opclass o ON o.oid = opclass.oid
                JOIN pg_namespace n ON n.oid = o.opcnamespace
                WHERE c.conname = 'probe_assignment_no_pair_overlap'
                ORDER BY opclass.position
                """
            )
            rows = cursor.fetchall()
        definition = rows[0][0]
        self.assertIn("EXCLUDE USING gist", definition)
        self.assertIn("&&", definition)
        id_operator_classes = [
            (schema, name)
            for _definition, schema, name in rows
            if name == "gist_int8_ops"
        ]
        self.assertEqual(
            id_operator_classes,
            [
                ("polypbase_extensions", "gist_int8_ops"),
                ("polypbase_extensions", "gist_int8_ops"),
            ],
        )

    def test_health_check_accepts_adjacent_and_open_ended_intervals(self):
        start = timezone.now() - timedelta(days=2)
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=start,
            valid_to=start + timedelta(days=1),
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=start + timedelta(days=1),
        )
        self.assertEqual(
            check_probe_assignment_overlap(
                organization_id=None, example_limit=10
            ).count,
            0,
        )

    def create_overlapping_assignments(self):
        now = timezone.now()
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now - timedelta(days=2),
            valid_to=now + timedelta(days=2),
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now - timedelta(days=1),
            valid_to=now + timedelta(days=1),
        )

    def test_health_check_reports_overlapping_same_pair(self):
        if connection.vendor == "postgresql":
            with self.assertRaises(IntegrityError), transaction.atomic():
                self.create_overlapping_assignments()
            return
        self.create_overlapping_assignments()
        self.assertEqual(
            check_probe_assignment_overlap(
                organization_id=None, example_limit=10
            ).count,
            2,
        )


class ProbeLocationAssignmentMigrationTests(TransactionTestCase):
    reset_sequences = True

    def test_assignment_bucket_index_is_added_and_reversed(self):
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        before = [("measurements", "0022_probe_location_assignment_backfill")]
        after = [
            (
                "measurements",
                "0023_remove_probetemperaturebucket_unique_temperature_bucket_per_probe_period_and_more",
            )
        ]
        executor.migrate(before)
        executor = MigrationExecutor(connection)
        executor.migrate(after)
        bucket_table = "measurements_probetemperaturebucket"
        with connection.cursor() as cursor:
            indexes = connection.introspection.get_constraints(cursor, bucket_table)
        self.assertIn("probe_bucket_assignment_idx", indexes)

        MigrationExecutor(connection).migrate(before)
        with connection.cursor() as cursor:
            indexes = connection.introspection.get_constraints(cursor, bucket_table)
            columns = {
                column.name
                for column in connection.introspection.get_table_description(
                    cursor, bucket_table
                )
            }
        self.assertNotIn("probe_bucket_assignment_idx", indexes)
        self.assertNotIn("location_assignment_id", columns)

    def test_backfill_evidence_and_reversible_schema(self):
        previous = [("measurements", "0020_bonus_record_week_slot")]
        target = [("measurements", "0022_probe_location_assignment_backfill")]
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate(previous)
            old_apps = executor.loader.project_state(previous).apps
            OrganizationModel = old_apps.get_model("organizations", "Organization")
            ZoneModel = old_apps.get_model("cultures", "ThermalZone")
            ProbeModel = old_apps.get_model("measurements", "Probe")
            ReadingModel = old_apps.get_model("measurements", "TemperatureMeasurement")
            BucketModel = old_apps.get_model("measurements", "ProbeTemperatureBucket")
            organization = OrganizationModel.objects.create(
                name="Assignment migration lab"
            )
            zone = ZoneModel.objects.create(
                organization_id=organization.pk, name="Migration zone"
            )
            origin = timezone.now() - timedelta(days=30)
            probes = {
                code: ProbeModel.objects.create(
                    organization_id=organization.pk,
                    thermal_zone_id=zone.pk,
                    code=code,
                    is_active=(code != "inactive"),
                )
                for code in ("raw", "bucket", "both", "none", "inactive")
            }
            ReadingModel.objects.create(
                probe_id=probes["raw"].pk,
                measured_at=origin + timedelta(days=2),
                temperature_c=20,
                source="test",
            )
            BucketModel.objects.create(
                probe_id=probes["bucket"].pk,
                period_start=origin + timedelta(days=3),
                period_minutes=15,
                last_measured_at=origin + timedelta(days=3),
                min_temperature_c=19,
                average_temperature_c=20,
                max_temperature_c=21,
                measurement_count=2,
                temperature_sum_c=40,
            )
            ReadingModel.objects.create(
                probe_id=probes["both"].pk,
                measured_at=origin + timedelta(days=4),
                temperature_c=20,
                source="test",
            )
            BucketModel.objects.create(
                probe_id=probes["both"].pk,
                period_start=origin + timedelta(days=1),
                period_minutes=15,
                last_measured_at=origin + timedelta(days=1),
                min_temperature_c=19,
                average_temperature_c=20,
                max_temperature_c=21,
                measurement_count=2,
                temperature_sum_c=40,
            )
            executor = MigrationExecutor(connection)
            executor.migrate(target)
            apps = executor.loader.project_state(target).apps
            Assignment = apps.get_model("measurements", "ProbeLocationAssignment")
            starts = dict(Assignment.objects.values_list("probe__code", "valid_from"))
            self.assertEqual(starts["raw"], origin + timedelta(days=2))
            self.assertEqual(starts["bucket"], origin + timedelta(days=3))
            self.assertEqual(starts["both"], origin + timedelta(days=1))
            self.assertGreaterEqual(starts["none"], origin + timedelta(days=30))
            self.assertTrue(Assignment.objects.get(probe__code="inactive").inferred)

            executor = MigrationExecutor(connection)
            executor.migrate(previous)
            self.assertNotIn(
                "measurements_probelocationassignment",
                connection.introspection.table_names(),
            )
        finally:
            MigrationExecutor(connection).migrate(latest)
