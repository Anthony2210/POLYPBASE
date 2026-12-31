"""PostgreSQL coverage for the anonymize_prod_copy protected-group pass.

These tests run in the backend PostgreSQL CI job, against a disposable
database whose name genuinely ends with ``_prodcopy`` and whose migrations
installed every integrity trigger, so the command guards pass without
overriding the database settings; only DEBUG is turned on for the process.
The CI test connection is a superuser, like the local restore owner who
runs the command. The disposable CI server is a service container, so it
genuinely fails the local server proof: the tests that pin that refusal run
the real proof, and the other tests stub only that proof (its success path
is covered offline in test_prodcopy_server.py) and install the marker the
same way the one-time setup does: a random comment on the cluster's admin
database plus a marker file holding it and the cluster's system identifier,
at a temporary path patched in place of the fixed one. No real data is
involved anywhere: every value is fake. On SQLite this module is skipped; that vendor
has no per-table trigger switch and the protected groups stay intact, which
test_anonymize_prod_copy.py pins down.
"""

import os
from io import StringIO
import secrets
import shutil
import tempfile
from pathlib import Path
from unittest import mock, skipUnless

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.test import TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from apps.accounts import prodcopy_server
from apps.accounts.management.commands.anonymize_prod_copy import (
    ANONYMIZED_REASON,
    PROTECTED_TABLES,
    Command,
)
from apps.accounts.prodcopy_server import MARKER_COMMENT_PREFIX
from apps.cultures.history_revision_models import BoxHistoryRevision, BoxHistoryStream
from apps.cultures.models import Box, SubcultureEvent, ThermalZone
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureImportReceipt,
    MeasurementImportReceipt,
)
from apps.audit.models import AuditLog
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

RECEIPT_BYTES = b"date,notes\n2026-01-05,Marine saw 12 polyps\n"


def server_comment():
    """The comment on the cluster's admin database, where the marker lives."""
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d"
            " WHERE d.datname = 'postgres'"
        )
        return cursor.fetchone()[0]


def patch_marker_path(test_case):
    """Point the fixed marker path at a fresh temporary location."""
    directory = Path(tempfile.mkdtemp(prefix="prodcopy-marker-"))
    test_case.addCleanup(shutil.rmtree, directory, True)
    marker_file = directory / ".polypbase" / "prodcopy-server-marker"
    patcher = mock.patch.object(
        prodcopy_server, "marker_file_path", return_value=marker_file
    )
    patcher.start()
    test_case.addCleanup(patcher.stop)
    return marker_file


def stub_local_proof(test_case):
    """Stub only the local proof: the CI server is a service container."""
    patcher = mock.patch.object(prodcopy_server, "prove_local_server")
    patcher.start()
    test_case.addCleanup(patcher.stop)


def install_marker(test_case, *, real_local_proof=False):
    """Install the server marker exactly like the one-time local setup.

    Sets the marker comment on the cluster's admin database (transactional
    DDL, rolled back with the test, or reset in tearDown) and writes the
    marker and the cluster's system identifier to the patched marker path,
    owner-only.
    """
    marker = MARKER_COMMENT_PREFIX + secrets.token_hex(32)
    with connection.cursor() as cursor:
        # Dollar-quoted literal: the marker is a fixed prefix plus hex, so
        # inlining is safe, and COMMENT ... IS does not take a bound parameter.
        cursor.execute(f"COMMENT ON DATABASE postgres IS $m${marker}$m$")
        cursor.execute("SELECT system_identifier FROM pg_control_system()")
        identifier = cursor.fetchone()[0]
    assert server_comment() == marker, "marker comment not visible"
    marker_file = patch_marker_path(test_case)
    marker_file.parent.mkdir()
    marker_file.write_text(
        f"{marker}\nsystem_identifier={identifier}\n", encoding="utf-8"
    )
    os.chmod(marker_file, 0o600)
    if not real_local_proof:
        stub_local_proof(test_case)
    return marker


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
        self.marker = install_marker(self)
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
            reason="Marine corrected the history",
            operations=[
                {
                    "type": "adjust_event_kind",
                    "target": {"key": "movement:1"},
                    "kind": "movement",
                }
            ],
            justifications=[
                {"operation_index": 0, "reason": "Marine remembered the move"}
            ],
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
        self.assertEqual(self.revision.reason, ANONYMIZED_REASON)
        self.assertEqual(
            self.revision.justifications,
            [{"operation_index": 0, "reason": ANONYMIZED_REASON}],
        )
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
        self.assertEqual(
            self.revision.operations,
            [
                {
                    "type": "adjust_event_kind",
                    "target": {"key": "movement:1"},
                    "kind": "movement",
                }
            ],
        )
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

    def test_refuses_when_the_marker_file_is_missing(self):
        prodcopy_server.marker_file_path().unlink()
        with self.assertRaises(CommandError) as raised:
            self._anonymize()
        self.assertIn("fails closed", str(raised.exception))
        self.assertNotIn(self.marker, str(raised.exception))
        # The refusal happens before any write: data and triggers untouched.
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.subculture.refresh_from_db()
        self.assertEqual(self.subculture.reason, "Marine decided to split the culture")
        self.assertEqual(user_triggers(disabled=True), [])

    def test_refuses_on_a_marker_mismatch(self):
        other = MARKER_COMMENT_PREFIX + secrets.token_hex(32)
        marker_file = prodcopy_server.marker_file_path()
        identifier_line = marker_file.read_text(encoding="utf-8").split()[1]
        marker_file.write_text(f"{other}\n{identifier_line}\n", encoding="utf-8")
        with self.assertRaises(CommandError) as raised:
            self._anonymize()
        self.assertIn("does not match", str(raised.exception))
        self.assertNotIn(self.marker, str(raised.exception))
        self.assertNotIn(other, str(raised.exception))
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.assertEqual(user_triggers(disabled=True), [])

    def test_refuses_when_the_server_carries_no_marker(self):
        with connection.cursor() as cursor:
            cursor.execute("COMMENT ON DATABASE postgres IS NULL")
        with self.assertRaises(CommandError) as raised:
            self._anonymize()
        self.assertIn("no prod-copy marker", str(raised.exception))
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.assertEqual(user_triggers(disabled=True), [])

    def test_refuses_a_marker_file_of_another_cluster(self):
        # Same marker, another system identifier: the file was made for
        # another cluster.
        prodcopy_server.marker_file_path().write_text(
            f"{self.marker}\nsystem_identifier=1\n", encoding="utf-8"
        )
        with self.assertRaises(CommandError) as raised:
            self._anonymize()
        self.assertIn("does not match", str(raised.exception))
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")

    def test_retained_fake_shaped_values_are_caught_and_rolled_back(self):
        # Values shaped like the fakes, but not the exact value generated for
        # that field and row, are retentions: a skipped culture step leaves
        # "Prod" and a "!" string in notes, and a lost account audit remap
        # leaves a fake username of no current user.
        self.box.notes = "Prod"
        self.box.save(update_fields=["notes"])
        self.measurement.notes = "!Prod"
        self.measurement.save()
        audit = AuditLog.objects.create(
            organization=self.organization,
            user=self.user,
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id="mlabbe",
        )
        anonymize_users = Command._anonymize_users

        def lose_audit_remap(command):
            count = anonymize_users(command)
            AuditLog.objects.filter(pk=audit.pk).update(object_id="user-999999")
            return count

        with (
            mock.patch.object(Command, "_anonymize_cultures", lambda self: []),
            mock.patch.object(Command, "_anonymize_users", lose_audit_remap),
        ):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("post-anonymization check", str(raised.exception))
        self.assertNotIn("Prod", str(raised.exception))
        # Data and trigger state rolled back together.
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Prod")
        self.measurement.refresh_from_db()
        self.assertEqual(self.measurement.notes, "!Prod")
        audit.refresh_from_db()
        self.assertEqual(audit.object_id, "mlabbe")
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.subculture.refresh_from_db()
        self.assertEqual(self.subculture.reason, "Marine decided to split the culture")
        self.revision.refresh_from_db()
        self.assertEqual(self.revision.author_label, "Marine Labbé")
        self.receipt.refresh_from_db()
        self.assertEqual(bytes(self.receipt.source_bytes), RECEIPT_BYTES)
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
                    "pk",
                    "author_id",
                    "author_identifier",
                    "author_label",
                    "reason",
                    "justifications",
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


@skipUnless(connection.vendor == "postgresql", "PostgreSQL-only server identity check.")
@override_settings(DEBUG=True)
class AnonymizeProdCopyProdSignsTests(TransactionTestCase):
    """A "polypbase" database owned by a box1902_* role is a production sign.

    TransactionTestCase (autocommit) because CREATE DATABASE cannot run inside
    the TestCase transaction; the CI runner recreates the disposable test
    database from its template after this test, and tearDown drops the probe
    database, role and marker comment.
    """

    def setUp(self):
        self.marker = install_marker(self)
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="mlabbe",
            first_name="Marine",
            last_name="Labbé",
            email="marine@example.org",
            password="secret",
        )
        with connection.cursor() as cursor:
            cursor.execute("CREATE ROLE box1902_probe NOLOGIN")
            cursor.execute("CREATE DATABASE polypbase OWNER box1902_probe")

    def tearDown(self):
        with connection.cursor() as cursor:
            cursor.execute("DROP DATABASE IF EXISTS polypbase")
            cursor.execute("DROP ROLE IF EXISTS box1902_probe")
            cursor.execute("COMMENT ON DATABASE postgres IS NULL")

    def test_refuses_a_server_hosting_a_box1902_owned_database(self):
        with self.assertRaises(CommandError) as raised:
            call_command("anonymize_prod_copy")
        self.assertIn("box1902_*", str(raised.exception))
        self.assertNotIn(self.marker, str(raised.exception))
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.assertEqual(user_triggers(disabled=True), [])


@skipUnless(connection.vendor == "postgresql", "PostgreSQL-only server identity check.")
@override_settings(DEBUG=True)
class ProdCopyServerCommandPostgresTests(TestCase):
    """The prodcopy_server init and check actions on a real server.

    The disposable CI server is a service container: it genuinely fails the
    local proof, which the refusal tests below rely on (no stub). Every
    COMMENT runs inside the test transaction and is rolled back.
    """

    def setUp(self):
        self.comment_before = server_comment()

    def test_init_is_refused_on_a_server_that_fails_the_local_proof(self):
        marker_file = patch_marker_path(self)
        with self.assertRaises(CommandError) as raised:
            call_command("prodcopy_server", "init", stdout=StringIO())
        self.assertIn("not proven to run on this machine", str(raised.exception))
        self.assertFalse(marker_file.exists())
        self.assertEqual(server_comment(), self.comment_before)

    def test_a_matching_marker_cannot_authorize_a_server_that_fails_the_proof(self):
        marker = install_marker(self, real_local_proof=True)
        for action in (
            lambda: call_command("prodcopy_server", "check", stdout=StringIO()),
            lambda: call_command("anonymize_prod_copy", stdout=StringIO()),
        ):
            with self.assertRaises(CommandError) as raised:
                action()
            self.assertIn("not proven to run on this machine", str(raised.exception))
            self.assertNotIn(marker, str(raised.exception))

    def test_an_override_marker_file_cannot_authorize_the_server(self):
        # A valid, matching marker file at the former override path is
        # ignored: only the fixed path counts, and it is absent.
        marker = install_marker(self)
        fixed = prodcopy_server.marker_file_path()
        override = fixed.parent / "override-marker"
        override.write_text(fixed.read_text(encoding="utf-8"), encoding="utf-8")
        fixed.unlink()
        with mock.patch.dict(
            os.environ, {"PRODCOPY_SERVER_MARKER_FILE": str(override)}
        ):
            with self.assertRaises(CommandError) as raised:
                call_command("prodcopy_server", "check", stdout=StringIO())
        self.assertIn("missing or unreadable", str(raised.exception))
        self.assertNotIn(marker, str(raised.exception))

    def test_init_marks_a_proven_local_server_and_check_then_passes(self):
        stub_local_proof(self)
        marker_file = patch_marker_path(self)
        output = StringIO()
        call_command("prodcopy_server", "init", stdout=output)
        marker, identifier_line = marker_file.read_text(encoding="utf-8").split()
        self.assertRegex(marker, rf"^{MARKER_COMMENT_PREFIX}[0-9a-f]{{64}}$")
        self.assertRegex(identifier_line, r"^system_identifier=\d+$")
        self.assertEqual(server_comment(), marker)
        self.assertNotIn(marker, output.getvalue())
        if os.name == "posix":
            self.assertEqual(marker_file.stat().st_mode & 0o777, 0o600)
        call_command("prodcopy_server", "check", stdout=StringIO())
        # A second init never rotates silently.
        with self.assertRaises(CommandError) as raised:
            call_command("prodcopy_server", "init", stdout=StringIO())
        self.assertIn("already exists", str(raised.exception))
        self.assertEqual(server_comment(), marker)

    def test_init_deletes_the_marker_file_on_any_failure_after_creating_it(self):
        failures = {
            "writing the marker file": "_write_marker_file",
            "restricting the marker file": "_restrict_to_current_account",
            "setting the server marker comment": "_set_server_comment",
        }
        stub_local_proof(self)
        marker_file = patch_marker_path(self)
        for step, helper in failures.items():
            with self.subTest(step=step):
                with mock.patch.object(
                    prodcopy_server, helper, side_effect=OSError("denied")
                ):
                    with self.assertRaises(CommandError) as raised:
                        call_command("prodcopy_server", "init", stdout=StringIO())
                self.assertIn(step, str(raised.exception))
                self.assertIn("marker file was deleted", str(raised.exception))
                self.assertFalse(marker_file.exists())
                self.assertEqual(server_comment(), self.comment_before)

    def test_init_deletes_the_marker_file_when_interrupted(self):
        stub_local_proof(self)
        marker_file = patch_marker_path(self)
        with mock.patch.object(
            prodcopy_server, "_set_server_comment", side_effect=KeyboardInterrupt
        ):
            with self.assertRaises(KeyboardInterrupt):
                call_command("prodcopy_server", "init", stdout=StringIO())
        self.assertFalse(marker_file.exists())
        self.assertEqual(server_comment(), self.comment_before)
