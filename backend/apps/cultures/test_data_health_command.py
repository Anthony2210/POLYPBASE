"""Command contract tests for ``check_data_health``.

Exit codes, JSON shape and privacy, per-institution scope, example limits,
the no-write assertion, and the failing cases that need a temporarily dropped
database constraint. Split from ``test_data_health`` to keep each test module
reviewable.
"""

import json
from datetime import timedelta
from unittest import skipUnless
from unittest.mock import patch

from django.db import connection
from django.db.utils import DatabaseError
from django.test import TransactionTestCase

from apps.audit.models import AuditLog
from apps.cultures.data_health import run_data_health
from apps.cultures.read_only_snapshot import read_only_snapshot
from apps.cultures.models import Box, BoxLocation, BoxMovement
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization

from .test_data_health import (
    DataHealthFixtures,
    DataHealthTestCase,
    SchemaSurgeryMixin,
    T0,
    WRITE_STATEMENT,
)


class DataHealthCommandTests(DataHealthTestCase):
    def test_clean_run_exits_zero_and_reports_active_boxes_without_global_id(self):
        code, out = self.run_command()
        self.assertEqual(code, 0)
        self.assertIn("check_data_health: OK", out)
        self.assertIn("active_boxes_without_global_id: count=1", out)
        self.assertNotIn("FAIL ", out)
        self.assertIn("scope=all institutions", out)

    def test_failing_run_exits_one_and_reports_only_failing_checks(self):
        BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        code, out = self.run_command()
        self.assertEqual(code, 1)
        # No location period matches the movement: an error check fails. The
        # unclassified (legacy) part is a warning line, not a failure.
        self.assertIn("FAIL movement_period_mismatch: count=1", out)
        self.assertIn("WARN unclassified_movements: count=1", out)
        self.assertIn("failing of", out)
        self.assertNotIn("FAIL unclassified_movements", out)
        self.assertNotIn("FAIL active_box_without_location", out)

    def test_json_output_shape_and_privacy(self):
        BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        code, report = self.run_json()
        self.assertEqual(code, 1)
        self.assertEqual(report["schema_version"], 1)
        self.assertTrue(report["read_only"])
        self.assertEqual(report["scope"], {"organization_id": None})
        self.assertEqual(report["summary"]["status"], "FAILURES")
        for severity, key in (("error", "failing"), ("warning", "warnings")):
            self.assertEqual(
                report["summary"][key],
                len(
                    [
                        c
                        for c in report["checks"]
                        if not c["ok"] and c["severity"] == severity
                    ]
                ),
            )
        self.assertGreater(report["summary"]["warnings"], 0)
        self.assertNotIn("breakdown", report)
        base_keys = {"name", "severity", "ok", "count", "examples"}
        extras = {
            "skipped_non_integer_values",
            "min_missing_weeks",
            "active_boxes_without_global_id",
        }
        for entry in report["checks"]:
            self.assertLessEqual(set(entry), base_keys | extras, entry)
            self.assertLessEqual(base_keys, set(entry), entry)
            self.assertIn(entry["severity"], {"error", "warning"})
        self.assertEqual(
            self.check(report, "unlinked_box_identity")[
                "active_boxes_without_global_id"
            ],
            1,
        )
        failing = self.check(report, "unclassified_movements")
        self.assertEqual(failing["count"], 1)
        self.assertEqual(len(failing["examples"]), 1)
        self.assertIsInstance(failing["examples"][0], int)
        # No names or free text: the institution name must not appear.
        code, out = self.run_command("--json")
        self.assertNotIn("Health lab", out)
        self.assertNotIn("Zone A", out)

    def test_internal_error_exits_two(self):
        with patch(
            "apps.cultures.management.commands.check_data_health.run_data_health",
            side_effect=RuntimeError("boom"),
        ):
            code, out = self.run_command()
        self.assertEqual(code, 2)
        with patch(
            "apps.cultures.management.commands.check_data_health.run_data_health",
            side_effect=RuntimeError("boom"),
        ):
            code, out = self.run_command("--json")
        self.assertEqual(code, 2)
        self.assertEqual(json.loads(out)["status"], "ERROR")

    def test_unknown_organization_exits_two(self):
        code, _ = self.run_command("--organization-id", "999999")
        self.assertEqual(code, 2)

    def test_examples_option_bounds_the_example_list(self):
        for day in (1, 2, 3):
            BoxMovement.objects.create(
                box=self.box,
                to_thermal_zone=self.zone_b,
                moved_at=T0 + timedelta(days=day),
                kind=BoxMovement.Kind.UNCLASSIFIED,
            )
        code, report = self.run_json("--examples", "2")
        self.assertEqual(code, 1)
        self.assertEqual(self.check(report, "unclassified_movements")["count"], 3)
        self.assertEqual(
            len(self.check(report, "unclassified_movements")["examples"]), 2
        )

    def test_scope_per_organization(self):
        foreign_box = self._make_box(
            "CCC-DDD-1.001", organization=self.other_org, strain=self.foreign_strain
        )
        BoxMovement.objects.create(
            box=foreign_box,
            to_thermal_zone=self.foreign_zone,
            moved_at=T0,
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        code, report = self.run_json()
        self.assertEqual(code, 1)
        self.assertEqual(self.check(report, "unclassified_movements")["count"], 1)
        # Scoped to the healthy institution: clean, exit 0.
        code, report = self.run_json("--organization-id", str(self.org.pk))
        self.assertEqual(code, 0)
        self.assertEqual(report["scope"], {"organization_id": self.org.pk})
        self.assertEqual(self.check(report, "unclassified_movements")["count"], 0)
        # Scoped to the other institution: the failure is reported there.
        code, report = self.run_json("--organization-id", str(self.other_org.pk))
        self.assertEqual(code, 1)
        self.assertEqual(self.check(report, "unclassified_movements")["count"], 1)

    def test_command_writes_nothing(self):
        BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=1),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        models = (Box, BoxLocation, BoxMovement, BiologicalMeasurement, AuditLog)
        counts_before = {model: model.objects.count() for model in models}
        writes = []

        def recorder(execute, sql, params, many, context):
            if WRITE_STATEMENT.match(sql):
                writes.append(sql)
            return execute(sql, params, many, context)

        with connection.execute_wrapper(recorder):
            code, out = self.run_command("--json")
        self.assertEqual(code, 1)
        self.assertEqual(writes, [])
        self.assertEqual(
            {model: model.objects.count() for model in models}, counts_before
        )
        self.assertTrue(json.loads(out)["read_only"])


@skipUnless(
    connection.vendor == "postgresql",
    "constraint surgery uses the PostgreSQL schema editor and runs in the "
    "PostgreSQL CI job",
)
class DataHealthSchemaTests(
    SchemaSurgeryMixin, DataHealthFixtures, TransactionTestCase
):
    """Failing cases that need a temporarily dropped database constraint.

    These checks are defense in depth for databases where the constraint is
    missing (pre-migration schemas, partial restores), so the fake violation is
    created after dropping the constraint; the constraint is restored in a
    cleanup so later tests keep the real schema. The surgery uses the schema
    editor, so the class runs only in the PostgreSQL CI job.
    """

    def setUp(self):
        self._build_baseline()

    def test_box_global_code_duplicate(self):
        code, report = self.run_json()
        self.assert_clean(report, "box_global_code_duplicate")
        # The same Local ID in another institution is valid and never reported.
        other_box = self._make_box(
            "AAA-BBB-1.001",
            organization=self.other_org,
            strain=self.foreign_strain,
            thermal_zone=self.foreign_zone,
        )
        for args in (
            (),
            ("--organization-id", str(self.org.pk)),
            ("--organization-id", str(self.other_org.pk)),
        ):
            _, report = self.run_json(*args)
            self.assert_clean(report, "box_global_code_duplicate")

        # A duplicate inside the same institution is reported.
        duplicate = None
        self._drop_constraint(
            Box,
            "unique_box_global_code_per_organization",
            fakes=lambda: [duplicate.pk] if duplicate is not None else [],
        )
        duplicate = self._make_box("AAA-BBB-1.001")
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "box_global_code_duplicate")
        self.assertEqual(result["count"], 2)
        self.assertEqual(
            {e["id"] for e in result["examples"]}, {self.box.pk, duplicate.pk}
        )
        self.assertNotIn(other_box.pk, {e["id"] for e in result["examples"]})
        self.assertEqual(
            {e["global_code"] for e in result["examples"]}, {"AAA-BBB-1.001"}
        )
        code, report = self.run_json("--organization-id", str(self.org.pk))
        scoped = self.check(report, "box_global_code_duplicate")
        self.assertEqual(scoped["count"], 2)
        self.assertEqual(
            {e["id"] for e in scoped["examples"]}, {self.box.pk, duplicate.pk}
        )
        _, other_report = self.run_json("--organization-id", str(self.other_org.pk))
        self.assert_clean(other_report, "box_global_code_duplicate")


@skipUnless(
    connection.vendor == "postgresql",
    "the READ ONLY transaction is a PostgreSQL feature",
)
class ReadOnlySnapshotPostgresTests(TransactionTestCase):
    """Prove the read-only snapshot is really enforced on PostgreSQL."""

    def test_write_inside_the_read_only_snapshot_fails(self):
        with read_only_snapshot() as database_read_only:
            self.assertTrue(database_read_only)
            with self.assertRaises(DatabaseError):
                Organization.objects.create(name="must not be written")

    def test_run_data_health_reports_the_read_only_transaction(self):
        report = run_data_health()
        self.assertTrue(report["read_only"])
        self.assertTrue(report["database_read_only_transaction"])
