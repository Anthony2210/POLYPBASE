"""Tests for the read-only ``check_data_health`` command and its checks.

One test per check covers the clean case and the failing case with fake data,
plus the command contract: exit codes, JSON output, per-institution scope,
example limits, and a no-write assertion that records every SQL statement the
command issues.
"""

import json
import re
from datetime import date, datetime, timedelta
from io import StringIO

from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.db.models import CharField
from django.test import TestCase
from django.utils import timezone

from apps.audit.models import AuditLog
from apps.cultures.models import (
    Box,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    ThermalZone,
)
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

T0 = timezone.make_aware(datetime(2026, 11, 23, 8, 0))  # a Monday, Europe/Paris week

WRITE_STATEMENT = re.compile(
    r"(?is)^\s*(insert|update|delete|create|alter|drop|replace|vacuum|attach|detach)\b"
)


class SchemaSurgeryMixin:
    """Drop a constraint for one test and restore it afterwards.

    Requires TransactionTestCase: the SQLite schema editor refuses to run
    inside the atomic block of a TestCase.
    """

    def _drop_constraint(self, model, name, fakes=()):
        constraint = next(c for c in model._meta.constraints if c.name == name)

        def restore_sql():
            pks = fakes() if callable(fakes) else fakes
            if pks:
                model.objects.filter(pk__in=pks).delete()

        if connection.vendor == "postgresql":
            with connection.schema_editor() as editor:
                editor.remove_constraint(model, constraint)

            def restore():
                restore_sql()
                with connection.schema_editor() as editor:
                    editor.add_constraint(model, constraint)

            self.addCleanup(restore)
            return
        # SQLite: a conditional UniqueConstraint is a named index and can be
        # dropped directly; a CHECK needs the connection pragma; an inline
        # (non-conditional) UNIQUE lives in the table DDL, so the table is
        # rebuilt once with the constraint filtered out of the model meta.
        from django.db.models import UniqueConstraint

        if isinstance(constraint, UniqueConstraint):
            with connection.cursor() as cursor:
                named = cursor.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", [name]
                ).fetchone()
            if named:
                with connection.schema_editor() as editor:
                    editor.execute(f'DROP INDEX "{name}"')

                def restore():
                    restore_sql()
                    with connection.schema_editor() as editor:
                        editor.add_constraint(model, constraint)

                self.addCleanup(restore)
                return
        elif not isinstance(constraint, UniqueConstraint):
            with connection.cursor() as cursor:
                cursor.execute("PRAGMA ignore_check_constraints=ON")

            def restore():
                with connection.cursor() as cursor:
                    cursor.execute("PRAGMA ignore_check_constraints=OFF")

            self.addCleanup(restore)
            return
        with connection.cursor() as cursor:
            triggers = cursor.execute(
                "SELECT name, sql FROM sqlite_master WHERE type='trigger'"
            ).fetchall()
            for trigger_name, trigger_sql in triggers:
                if model._meta.db_table in (trigger_sql or ""):
                    cursor.execute(f'DROP TRIGGER IF EXISTS "{trigger_name}"')
        original = model._meta.constraints
        model._meta.constraints = [c for c in original if c.name != name]
        try:
            with connection.schema_editor() as editor:
                editor._remake_table(model)
        finally:
            model._meta.constraints = original

        def restore():
            restore_sql()
            with connection.schema_editor() as editor:
                editor.add_constraint(model, constraint)

        self.addCleanup(restore)

    def _drop_field_unique(self, model, field_name, fakes=()):
        """Temporarily drop a field-level unique so fake duplicates can be inserted."""
        table = model._meta.db_table

        def restore_sql(fakes=fakes):
            pks = fakes() if callable(fakes) else fakes
            if pks:
                model.objects.filter(pk__in=pks).delete()

        if connection.vendor == "postgresql":
            with connection.cursor() as cursor:
                constraints = connection.introspection.get_constraints(cursor, table)
            name = next(
                n
                for n, c in constraints.items()
                if c["unique"] and c["columns"] == [field_name]
            )
            with connection.schema_editor() as editor:
                editor.execute(f'ALTER TABLE {table} DROP CONSTRAINT "{name}"')

            def restore():
                restore_sql()
                with connection.schema_editor() as editor:
                    editor.execute(
                        f'ALTER TABLE {table} ADD CONSTRAINT "{name}" UNIQUE ("{field_name}")'
                    )

            self.addCleanup(restore)
            return
        # SQLite keeps a field-level UNIQUE as an inline autoindex; rebuild the
        # table without it, after dropping the triggers that reference it.
        with connection.cursor() as cursor:
            triggers = cursor.execute(
                "SELECT name, sql FROM sqlite_master WHERE type='trigger'"
            ).fetchall()
            for trigger_name, trigger_sql in triggers:
                if table in (trigger_sql or ""):
                    cursor.execute(f'DROP TRIGGER IF EXISTS "{trigger_name}"')
        old = model._meta.get_field(field_name)
        new = CharField(max_length=old.max_length)
        new.set_attributes_from_name(field_name)
        new.model = model
        with connection.schema_editor() as editor:
            editor.alter_field(model, old, new, strict=True)

        def restore():
            restore_sql()
            with connection.schema_editor() as editor:
                editor.alter_field(model, new, old, strict=True)

        self.addCleanup(restore)


class DataHealthFixtures:
    """Shared baseline: one healthy institution with a fully consistent box."""

    def _build_baseline(self):
        self.org = Organization.objects.create(name="Health lab")
        self.other_org = Organization.objects.create(name="Other lab")
        self.zone = ThermalZone.objects.create(organization=self.org, name="Zone A")
        self.zone_b = ThermalZone.objects.create(organization=self.org, name="Zone B")
        self.foreign_zone = ThermalZone.objects.create(
            organization=self.other_org, name="Foreign zone"
        )
        self.species = Species.objects.create(scientific_name="Species one")
        self.species_b = Species.objects.create(scientific_name="Species two")
        self.strain = Strain.objects.create(
            species=self.species, organization=self.org, code="AAA-BBB-1"
        )
        self.foreign_strain = Strain.objects.create(
            species=self.species, organization=self.other_org, code="CCC-DDD-1"
        )
        self.box = self._make_box("AAA-BBB-1.001")
        self.location = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone, starts_at=T0
        )
        self.movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone,
            moved_at=T0,
            kind=BoxMovement.Kind.INITIAL_LOCATION,
            destination_location=self.location,
        )
        AuditLog.objects.create(
            organization=self.org,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            metadata={"movement_id": self.movement.pk},
        )
        measurement = BiologicalMeasurement(
            box=self.box, measured_on=date(2026, 11, 25), polyp_count=2
        )
        measurement.save()

    def _make_box(self, code, organization=None, strain=None, **kwargs):
        kwargs.setdefault("thermal_zone", self.zone)
        return Box.objects.create(
            organization=organization or self.org,
            strain=strain or self.strain,
            global_code=code,
            box_number="001",
            **kwargs,
        )

    def _make_measurement(self, box, measured_on, **kwargs):
        kwargs.setdefault("polyp_count", 1)
        measurement = BiologicalMeasurement(box=box, measured_on=measured_on, **kwargs)
        measurement.save()
        return measurement

    def run_command(self, *args):
        out = StringIO()
        code = 0
        try:
            call_command("check_data_health", *args, stdout=out)
        except CommandError as error:
            code = error.returncode if error.returncode is not None else 1
        return code, out.getvalue()

    def run_json(self, *args):
        code, out = self.run_command("--json", *args)
        return code, json.loads(out)

    def check(self, report, name):
        return next(c for c in report["checks"] if c["name"] == name)

    def assert_clean(self, report, name):
        result = self.check(report, name)
        self.assertEqual(result["count"], 0, result)
        self.assertTrue(result["ok"])


class DataHealthTestCase(DataHealthFixtures, TestCase):
    def setUp(self):
        self._build_baseline()


class DataHealthCheckTests(DataHealthTestCase):
    def test_active_box_without_location(self):
        code, report = self.run_json()
        self.assertEqual(code, 0)
        self.assert_clean(report, "active_box_without_location")
        box = self._make_box("AAA-BBB-1.002", thermal_zone=None)
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "active_box_without_location")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [box.pk])

    def test_box_location_pointer_inconsistency(self):
        code, report = self.run_json()
        self.assert_clean(report, "box_location_pointer_inconsistency")
        pointer_only = self._make_box("AAA-BBB-1.002")  # zone set, no period
        inactive = self._make_box("AAA-BBB-1.003", status=Box.Status.INACTIVE)
        BoxLocation.objects.create(box=inactive, thermal_zone=self.zone, starts_at=T0)
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "box_location_pointer_inconsistency")
        self.assertEqual(result["count"], 2)
        issues = {tuple(sorted(e.items())) for e in result["examples"]}
        self.assertIn(
            (("id", pointer_only.pk), ("issue", "pointer_without_open_period")), issues
        )
        self.assertIn(
            (("id", inactive.pk), ("issue", "inactive_with_location")), issues
        )

    def test_multiple_open_periods(self):
        code, report = self.run_json()
        self.assert_clean(report, "multiple_open_periods")
        BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone_b, starts_at=T0 + timedelta(hours=1)
        )
        code, report = self.run_json()
        result = self.check(report, "multiple_open_periods")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [self.box.pk])

    def test_overlapping_location_periods(self):
        code, report = self.run_json()
        self.assert_clean(report, "overlapping_location_periods")
        box = self._make_box("AAA-BBB-1.002")
        first = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone,
            starts_at=T0,
            ends_at=T0 + timedelta(hours=2),
        )
        second = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone_b,
            starts_at=T0 + timedelta(hours=1),
            ends_at=T0 + timedelta(hours=3),
        )
        code, report = self.run_json()
        result = self.check(report, "overlapping_location_periods")
        self.assertEqual(result["count"], 2)
        self.assertEqual(set(result["examples"]), {first.pk, second.pk})

    def test_non_positive_location_period(self):
        code, report = self.run_json()
        self.assert_clean(report, "non_positive_location_period")
        location = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=T0,
            ends_at=T0 - timedelta(hours=1),
        )
        code, report = self.run_json()
        result = self.check(report, "non_positive_location_period")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["examples"], [location.pk])

    def test_lineage_cycle(self):
        code, report = self.run_json()
        self.assert_clean(report, "lineage_cycle")
        other_box = self._make_box("AAA-BBB-1.002")
        BoxLineage.objects.create(parent_box=self.box, child_box=other_box)
        BoxLineage.objects.create(parent_box=other_box, child_box=self.box)
        code, report = self.run_json()
        result = self.check(report, "lineage_cycle")
        self.assertEqual(result["count"], 2)
        ids = {e["id"] for e in result["examples"]}
        self.assertEqual(ids, {self.box.pk, other_box.pk})

    def test_merge_cycle(self):
        code, report = self.run_json()
        self.assert_clean(report, "merge_cycle")
        first = self._make_box(
            "AAA-BBB-1.002", status=Box.Status.INACTIVE, thermal_zone=None
        )
        second = self._make_box(
            "AAA-BBB-1.003", status=Box.Status.INACTIVE, thermal_zone=None
        )
        Box.objects.filter(pk=first.pk).update(merged_into=second.pk)
        Box.objects.filter(pk=second.pk).update(merged_into=first.pk)
        code, report = self.run_json()
        result = self.check(report, "merge_cycle")
        self.assertEqual(result["count"], 2)
        self.assertEqual(set(result["examples"]), {first.pk, second.pk})
