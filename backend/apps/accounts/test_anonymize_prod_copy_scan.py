"""Whole-database proof that anonymize_prod_copy leaves no seeded personal value.

One synthetic person (name, email address) and one synthetic note are seeded
into every anonymized column and deleted table (prodcopy_test_fixtures), and
after the command every cell of every table in the database is searched, not
only the inventoried columns. The same tests also cover a second run, a
failure in the middle of the run and an empty database.

They run on both vendors. On SQLite the guards read an overridden
``*_prodcopy`` database setting and the trigger-protected groups stay intact
(no per-table trigger switch), so exactly those cells may still hold the
seeded values there. On PostgreSQL (the backend PostgreSQL CI job, on a
database whose name ends with ``_prodcopy``) the server marker is installed
like the one-time setup and every cell must be clean. No real data is
involved anywhere.
"""

from io import StringIO
from unittest import mock

from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import connection
from django.test import TestCase, override_settings
from django.utils import timezone

from apps.accounts.management.commands.anonymize_prod_copy import (
    PROTECTED_TABLES,
    TRIGGER_PROTECTED_COLUMNS,
    Command,
)
from apps.cultures.models import SubcultureEvent

from . import prodcopy_test_fixtures as fixtures
from .test_anonymize_prod_copy import PROD_COPY_DATABASE
from .test_anonymize_prod_copy_postgres import install_marker, user_triggers

ON_POSTGRES = connection.vendor == "postgresql"
PASSWORD_CELL = "auth_user.password"


def _sqlite_protected_cells():
    """Cells SQLite leaves intact: the trigger-protected groups only."""
    cells = {
        f"{model._meta.db_table}.{model._meta.get_field(field).column}"
        for model, field in TRIGGER_PROTECTED_COLUMNS
    }
    # Quantitative subculture events stay intact on SQLite; legacy rows of
    # the same columns are anonymized, so these cells still hold the seeded
    # values only through the quantitative row.
    for field in ("reason", "notes", "author_name"):
        cells.add(
            f"{SubcultureEvent._meta.db_table}."
            f"{SubcultureEvent._meta.get_field(field).column}"
        )
    return sorted(cells)


@override_settings(DEBUG=True)
class AnonymizeProdCopyScanTests(TestCase):
    def setUp(self):
        if ON_POSTGRES:
            install_marker(self)
        else:
            settings_override = override_settings(DATABASES=PROD_COPY_DATABASE)
            settings_override.enable()
            self.addCleanup(settings_override.disable)
        self.now = timezone.now()

    def _anonymize(self):
        output = StringIO()
        call_command("anonymize_prod_copy", stdout=output)
        return output.getvalue()

    def _expected_remaining(self):
        return [] if ON_POSTGRES else _sqlite_protected_cells()

    def test_seeded_values_are_found_nowhere_after_the_command(self):
        fixtures.seed_personal_values(self.now)
        seeded = fixtures.find_seeded_values()
        # The seed reaches the tables the audit found leaking, among others.
        for cell in (
            "auth_user.email",
            "audit_auditjournalprojection.author_name",
            "audit_auditjournalprojection.search_text",
            "taxonomy_origin.technicians",
            "cultures_boxtransferimport.source_data",
            "cultures_boxhistoryrevision.reason",
            "django_session.session_data",
        ):
            self.assertIn(cell, seeded)

        output = self._anonymize()

        self.assertEqual(fixtures.find_seeded_values(), self._expected_remaining())
        for token in fixtures.TOKENS:
            self.assertNotIn(token, output.lower())

    def test_a_second_run_changes_nothing_and_finds_nothing(self):
        fixtures.seed_personal_values(self.now)
        self._anonymize()
        # The unusable password hash is random on every run by design.
        first = fixtures.database_state(exclude={PASSWORD_CELL})

        output = self._anonymize()

        self.assertEqual(fixtures.database_state(exclude={PASSWORD_CELL}), first)
        self.assertEqual(fixtures.find_seeded_values(), self._expected_remaining())
        self.assertTrue(output.strip().endswith("Production copy anonymized."))

    def test_a_failure_in_the_middle_rolls_everything_back(self):
        fixtures.seed_personal_values(self.now)
        before = fixtures.database_state()
        seeded_before = fixtures.find_seeded_values()

        # The exports step runs after the accounts, cultures and protected
        # groups were already rewritten and the deleted tables emptied.
        def fail(command):
            raise CommandError("Synthetic failure in the middle of the run.")

        with mock.patch.object(Command, "_anonymize_exports", fail):
            with self.assertRaises(CommandError):
                self._anonymize()

        self.assertEqual(fixtures.database_state(), before)
        self.assertEqual(fixtures.find_seeded_values(), seeded_before)
        if ON_POSTGRES:
            self.assertEqual(user_triggers(disabled=True), [])
            self.assertTrue(user_triggers())

        # The next run anonymizes the copy completely.
        self._anonymize()
        self.assertEqual(fixtures.find_seeded_values(), self._expected_remaining())

    def test_an_empty_database_is_anonymized_without_error(self):
        output = self._anonymize()

        lines = output.strip().splitlines()
        self.assertEqual(lines[-1], "Production copy anonymized.")
        counts = dict(line.rsplit(": ", 1) for line in lines[:-1])
        trigger_count = counts.pop("protected triggers verified enabled", None)
        self.assertEqual(
            {label: int(n) for label, n in counts.items()},
            {label: 0 for label in counts},
        )
        if ON_POSTGRES:
            self.assertGreaterEqual(int(trigger_count), len(PROTECTED_TABLES))
        else:
            self.assertIsNone(trigger_count)
        self.assertEqual(fixtures.find_seeded_values(), [])
        self.assertEqual(self._anonymize(), output)
