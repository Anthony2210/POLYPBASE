import re
from io import StringIO

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.test import TestCase

from apps.accounts.models import OrganizationMembership
from apps.cultures.models import Box, ThermalZone
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import AuditJournalProjection, AuditLog

WRITE_STATEMENT = re.compile(
    r"\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|REPLACE)\b", re.I
)
PRIVATE_VALUES = (
    "contact@example.invalid",
    "@",
    "Private legacy wording",
    "Coverage Member",
    "COV-AAA-1.001",
    "GONE-AAA-1.001",
    "Coverage note",
    "Coverage cabinet",
    "Foreign coverage",
)


class AuditJournalCoverageCommandTests(TestCase):
    def setUp(self):
        self.organization = Organization.objects.create(name="Coverage Institution")
        self.other_organization = Organization.objects.create(
            name="Foreign coverage institution"
        )
        self.member = get_user_model().objects.create_user(
            username="coverage-member",
            email="coverage-member@example.invalid",
            first_name="Coverage",
            last_name="Member",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=self.member,
            organization=self.organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        species = Species.objects.create(scientific_name="Aurelia coverage")
        strain = Strain.objects.create(
            organization=self.organization, species=species, code="COV-AAA-1"
        )
        zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Coverage cabinet",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        self.box = Box.objects.create(
            organization=self.organization,
            strain=strain,
            global_code="COV-AAA-1.001",
            box_number="001",
            thermal_zone=zone,
        )

    def _log(self, *, organization=None, **values):
        values.setdefault("action", AuditLog.Action.UPDATE)
        values.setdefault("object_type", "box")
        values.setdefault("object_id", self.box.global_code)
        values.setdefault("description", "")
        values.setdefault("metadata", {})
        return AuditLog.objects.create(
            organization=organization or self.organization,
            user=self.member,
            **values,
        )

    def _synthetic_history(self):
        # A catalogue row.
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Biological measurement for 2026-12-01",
            metadata={"valeurs": {"polypes": 0, "note": "Coverage note"}},
        )
        # Two unknown rows of one shape, one with a description.
        for description in ("Private legacy wording contact@example.invalid", ""):
            self._log(
                action=AuditLog.Action.ARCHIVE,
                object_type="legacy_widget",
                description=description,
                metadata={
                    "widget_state": "Coverage note",
                    "valeurs": {"polypes": 0},
                    "contact@example.invalid": "x",
                },
            )
        # A catalogue action whose box no longer resolves.
        self._log(
            action=AuditLog.Action.ENTRY,
            object_id="GONE-AAA-1.001",
            description="Biological measurement for 2026-12-02",
        )
        # An unsafe object type is never printed as is.
        self._log(
            action=AuditLog.Action.UPDATE,
            object_type="Coverage Member",
            description="Private legacy wording",
        )
        # Another institution.
        self._log(
            organization=self.other_organization,
            action=AuditLog.Action.ARCHIVE,
            object_type="foreign_widget",
            description="Foreign coverage",
        )

    def _run(self, organization):
        output = StringIO()
        call_command("audit_journal_coverage", organization=organization, stdout=output)
        return output.getvalue()

    def test_report_groups_generic_rows_without_private_values(self):
        self._synthetic_history()
        output = self._run(str(self.organization.pk))

        self.assertIn("Institutions scanned: 1", output)
        self.assertIn("Total entries: 5", output)
        self.assertIn("Catalogue sentences: 1", output)
        self.assertIn("Generic, unknown code or shape: 3", output)
        self.assertIn("Generic, missing sentence facts: 1", output)
        self.assertIn("Entries with a non-empty description: 4", output)
        self.assertIn(
            "2\taction=archive\tobject_type=legacy_widget\twith_description=1",
            output,
        )
        self.assertIn(
            "1\taction=update\tobject_type=<other>\twith_description=1", output
        )
        self.assertIn(
            "1\tcode=biological_measurement_recorded\taction=entry"
            "\tobject_type=box\tmissing=boxCode\twith_description=1",
            output,
        )
        self.assertIn("metadata keys: <other>=2, valeurs=2, widget_state=2", output)
        self.assertIn("valeurs keys: polypes=2", output)
        self.assertNotIn("foreign_widget", output)
        for value in PRIVATE_VALUES:
            with self.subTest(value=value):
                self.assertNotIn(value, output)

    def test_all_institutions_are_aggregated_without_ids(self):
        self._synthetic_history()
        output = self._run("all")
        self.assertIn("Institutions scanned: 2", output)
        self.assertIn("Total entries: 6", output)
        self.assertIn("1\taction=archive\tobject_type=foreign_widget", output)
        for value in PRIVATE_VALUES:
            with self.subTest(value=value):
                self.assertNotIn(value, output)

    def test_command_writes_nothing(self):
        self._synthetic_history()
        counts_before = (
            AuditLog.objects.count(),
            AuditJournalProjection.objects.count(),
        )
        writes = []

        def recorder(execute, sql, params, many, context):
            if WRITE_STATEMENT.match(sql):
                writes.append(sql)
            return execute(sql, params, many, context)

        with connection.execute_wrapper(recorder):
            self._run("all")
        self.assertEqual(writes, [])
        self.assertEqual(
            (AuditLog.objects.count(), AuditJournalProjection.objects.count()),
            counts_before,
        )
        self.assertEqual(counts_before[1], 0)

    def test_rejects_an_unknown_or_malformed_institution(self):
        for value in ("999999", "first"):
            with self.subTest(value=value), self.assertRaises(CommandError):
                self._run(value)
