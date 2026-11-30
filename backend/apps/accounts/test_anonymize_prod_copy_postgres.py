"""PostgreSQL coverage for the anonymize_prod_copy protected-group pass.

These tests run in the backend PostgreSQL CI job, against a disposable
database whose name genuinely ends with ``_prodcopy`` and whose migrations
installed every integrity trigger, so the command guards pass without
overriding the database settings; only DEBUG is turned on for the process.
The CI test connection is the database owner, like the local restore owner
who runs the command. No real data is involved anywhere: every value is
fake. On SQLite this module is skipped; that vendor has no per-table
trigger switch and the protected groups stay intact, which
test_anonymize_prod_copy.py pins down.
"""

from io import StringIO
from unittest import skipUnless

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.test import TestCase, override_settings
from django.utils import timezone

from apps.accounts.management.commands.anonymize_prod_copy import PROTECTED_TABLES
from apps.cultures.history_revision_models import BoxHistoryRevision, BoxHistoryStream
from apps.cultures.models import Box, SubcultureEvent, ThermalZone
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureImportReceipt,
    MeasurementImportReceipt,
)
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

RECEIPT_BYTES = b"date,notes\n2026-01-05,Marine saw 12 polyps\n"


def user_triggers(*, disabled=False):
    """List the user triggers of the protected tables from the catalog."""
    names = []
    with connection.cursor() as cursor:
        for table in PROTECTED_TABLES:
            query = (
                "SELECT tgname FROM pg_trigger"
                " WHERE tgrelid = %s::regclass AND NOT tgisinternal"
            )
            if disabled:
                query += " AND tgenabled = 'D'"
            cursor.execute(query, [table])
            names.extend(row[0] for row in cursor.fetchall())
    return sorted(names)


@skipUnless(connection.vendor == "postgresql", "PostgreSQL-only trigger suspension.")
@override_settings(DEBUG=True)
class AnonymizeProdCopyPostgresTests(TestCase):
    def setUp(self):
        self.now = timezone.now()
        self._create_fake_production_data()

    def _create_fake_production_data(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="mlabbe",
            first_name="Marine",
            last_name="Labbé",
            email="marine@example.org",
            password="secret",
        )
        self.organization = Organization.objects.create(
            name="Aquarium de Paris",
            contact_email="contact@aquarium.example",
            notes="Responsable: Marine Labbé",
        )
        self.species = Species.objects.create(scientific_name="Aurelia auritia")
        self.strain = Strain.objects.create(
            species=self.species, organization=self.organization, code="AUR-1"
        )
        self.zone = ThermalZone.objects.create(
            organization=self.organization, name="Armoire froide 1"
        )
        self.box = Box.objects.create(
            organization=self.organization,
            global_code="AUR-2026-001",
            box_number="1",
            strain=self.strain,
            thermal_zone=self.zone,
            notes="Marine checked this box",
        )
        self.subculture = SubcultureEvent.objects.create(
            parent_box=self.box,
            user=self.user,
            event_date=self.now.date(),
            reason="Marine decided to split the culture",
            notes="Marine performed the split",
            author_name="Marine Labbé",
            occurred_at=self.now,
            parent_state_sequence=1,
            parent_polyp_count_before=10,
            allocated_polyp_count=None,
            parent_polyp_count_after=None,
            parent_state_snapshot={"state": "v1"},
        )
        self.measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=self.now.date(),
            polyp_count=7,
            notes="Marine saw a healthy culture",
            user=self.user,
        )
        self.stream = BoxHistoryStream.objects.create(
            organization=self.organization,
            box=self.box,
            original_box_id=self.box.pk,
        )
        self.revision = BoxHistoryRevision.objects.create(
            stream=self.stream,
            sequence=1,
            author=self.user,
            reason="Historical correction",
            source_fingerprint="a" * 64,
            request_fingerprint="b" * 64,
        )
        self.receipt = MeasurementImportReceipt.objects.create(
            organization=self.organization,
            actor_id=self.user.pk,
            source_sha256="e" * 64,
            source_bytes=RECEIPT_BYTES,
            preparation_fingerprint="1" * 64,
            plan_fingerprint="2" * 64,
            preparation={"schema": "v1", "rows": [{"notes": "Marine saw 12 polyps"}]},
            accepted_plan={"plan": True},
            result={"summary": {"create_candidates": 1}, "rows": []},
        )
        self.temperature_receipt = HistoricalTemperatureImportReceipt.objects.create(
            organization=self.organization,
            actor_id=self.user.pk,
            plan_fingerprint="f" * 64,
            snapshot_sha256="3" * 64,
            accepted_plan={"weeks": 1},
            source_archive=b"PK\x03\x04fake-workbook",
            results={"rows": 1},
        )

    def _anonymize(self):
        call_command("anonymize_prod_copy")

    def test_anonymizes_protected_groups_and_reenables_triggers(self):
        triggers_before = user_triggers()
        self.assertIn("protect_subculture_event", triggers_before)
        self.assertIn("history_revision_update", triggers_before)
        self.assertIn("measurement_import_receipt_immutable", triggers_before)
        self.assertIn("historical_receipt_immutable", triggers_before)

        output = StringIO()
        call_command("anonymize_prod_copy", stdout=output)
        text = output.getvalue()

        # Every protected user trigger is back and enabled before the commit.
        self.assertEqual(user_triggers(disabled=True), [])
        self.assertEqual(user_triggers(), triggers_before)
        self.assertRegex(text, r"protected triggers verified enabled: [1-9]")
        lines = text.strip().splitlines()
        self.assertEqual(lines[-1], "Production copy anonymized.")
        for line in lines[:-1]:
            self.assertRegex(line, r"^[a-zA-Z0-9 ]+: \d+$")
        for personal in ("Marine", "Labbé", "marine@example.org"):
            self.assertNotIn(personal, text)

        # The personal fields of the protected groups are faked or blanked.
        self.subculture.refresh_from_db()
        self.assertEqual(self.subculture.reason, "")
        self.assertEqual(self.subculture.notes, "")
        self.assertEqual(self.subculture.author_name, f"user-{self.user.pk}")
        self.revision.refresh_from_db()
        self.assertEqual(self.revision.author_label, f"user-{self.user.pk}")
        self.receipt.refresh_from_db()
        self.assertEqual(bytes(self.receipt.source_bytes), b"")
        self.assertEqual(self.receipt.preparation, {})
        self.assertEqual(self.receipt.accepted_plan, {})
        self.assertEqual(self.receipt.result, {})
        self.temperature_receipt.refresh_from_db()
        self.assertEqual(bytes(self.temperature_receipt.source_archive), b"")
        self.assertEqual(self.temperature_receipt.accepted_plan, {})
        self.assertEqual(self.temperature_receipt.results, {})
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, f"user-{self.user.pk}")

    def test_keeps_scientific_data_and_ids_on_postgresql(self):
        counts_before = {
            "boxes": Box.objects.count(),
            "measurements": BiologicalMeasurement.objects.count(),
            "subcultures": SubcultureEvent._base_manager.count(),
            "revisions": BoxHistoryRevision._base_manager.count(),
            "receipts": MeasurementImportReceipt._base_manager.count(),
            "temperature_receipts": HistoricalTemperatureImportReceipt._base_manager.count(),
        }
        self._anonymize()

        self.box.refresh_from_db()
        self.assertEqual(self.box.global_code, "AUR-2026-001")
        self.assertEqual(self.box.strain_id, self.strain.pk)
        self.assertEqual(self.box.notes, "")
        self.measurement.refresh_from_db()
        self.assertEqual(self.measurement.box_id, self.box.pk)
        self.assertEqual(self.measurement.polyp_count, 7)
        self.subculture.refresh_from_db()
        self.assertEqual(self.subculture.parent_box_id, self.box.pk)
        self.assertEqual(self.subculture.parent_polyp_count_before, 10)
        self.assertEqual(self.subculture.parent_state_snapshot, {"state": "v1"})
        self.assertEqual(self.subculture.occurred_at, self.now)
        self.revision.refresh_from_db()
        self.assertEqual(self.revision.sequence, 1)
        self.assertEqual(self.revision.author_id, self.user.pk)
        self.assertEqual(self.revision.author_identifier, self.user.pk)
        self.assertEqual(self.revision.reason, "Historical correction")
        self.assertEqual(self.revision.source_fingerprint, "a" * 64)
        self.assertEqual(self.revision.request_fingerprint, "b" * 64)
        self.receipt.refresh_from_db()
        self.assertEqual(self.receipt.actor_id, self.user.pk)
        self.assertEqual(self.receipt.source_sha256, "e" * 64)
        self.assertEqual(self.receipt.plan_fingerprint, "2" * 64)
        self.temperature_receipt.refresh_from_db()
        self.assertEqual(self.temperature_receipt.plan_fingerprint, "f" * 64)
        self.assertEqual(self.temperature_receipt.snapshot_sha256, "3" * 64)
        self.assertEqual(Box.objects.count(), counts_before["boxes"])
        self.assertEqual(
            BiologicalMeasurement.objects.count(), counts_before["measurements"]
        )
        self.assertEqual(
            SubcultureEvent._base_manager.count(), counts_before["subcultures"]
        )
        self.assertEqual(
            BoxHistoryRevision._base_manager.count(), counts_before["revisions"]
        )
        self.assertEqual(
            MeasurementImportReceipt._base_manager.count(), counts_before["receipts"]
        )
        self.assertEqual(
            HistoricalTemperatureImportReceipt._base_manager.count(),
            counts_before["temperature_receipts"],
        )

    def test_refuses_a_non_prodcopy_database(self):
        database = {"default": {**settings.DATABASES["default"], "NAME": "polypbase"}}
        with override_settings(DATABASES=database):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("must end with '_prodcopy'", str(raised.exception))

        # A refused run touches neither data nor triggers.
        self.assertEqual(user_triggers(disabled=True), [])
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.subculture.refresh_from_db()
        self.assertEqual(self.subculture.reason, "Marine decided to split the culture")
        self.revision.refresh_from_db()
        self.assertEqual(self.revision.author_label, "Marine Labbé")
        self.receipt.refresh_from_db()
        self.assertEqual(bytes(self.receipt.source_bytes), RECEIPT_BYTES)

    def test_is_idempotent_on_postgresql(self):
        self._anonymize()
        first = self._protected_state()
        self._anonymize()
        self.assertEqual(self._protected_state(), first)
        self.assertEqual(user_triggers(disabled=True), [])

    def _protected_state(self):
        user_model = get_user_model()
        return (
            list(
                user_model.objects.order_by("pk").values_list(
                    "pk", "username", "first_name", "last_name", "email"
                )
            ),
            list(
                SubcultureEvent._base_manager.order_by("pk").values_list(
                    "pk", "reason", "notes", "author_name", "occurred_at"
                )
            ),
            list(
                BoxHistoryRevision._base_manager.order_by("pk").values_list(
                    "pk", "author_id", "author_identifier", "author_label"
                )
            ),
            [
                (pk, bytes(payload), preparation, plan, result)
                for pk, payload, preparation, plan, result in (
                    MeasurementImportReceipt._base_manager.order_by("pk").values_list(
                        "pk", "source_bytes", "preparation", "accepted_plan", "result"
                    )
                )
            ],
            [
                (pk, bytes(archive), plan, results)
                for pk, archive, plan, results in (
                    HistoricalTemperatureImportReceipt._base_manager.order_by(
                        "pk"
                    ).values_list("pk", "source_archive", "accepted_plan", "results")
                )
            ],
        )
