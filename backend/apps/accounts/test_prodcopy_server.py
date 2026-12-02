"""Offline tests for the prod-copy local server proof and marker file.

No database and no real PostgreSQL server: the local proof is fed synthetic
server facts, a temporary data directory with a synthetic postmaster.pid,
and a fake process table. The real process lookup is exercised against this
test process only. The PostgreSQL behavior (init and check against a server
that genuinely fails the proof) lives in test_anonymize_prod_copy_postgres.
"""

import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
from unittest import mock, skipUnless

from django.core.management.base import CommandError
from django.test import SimpleTestCase

from apps.accounts import prodcopy_server
from apps.accounts.prodcopy_server import (
    MARKER_COMMENT_PREFIX,
    load_local_marker,
    local_process,
    marker_file_path,
    prove_local_server,
)

POSTMASTER_PID = 4242
BACKEND_PID = 4343
PORT = 5432
STARTED = 1_767_000_000


class ProveLocalServerTests(SimpleTestCase):
    def setUp(self):
        self.data_directory = Path(tempfile.mkdtemp(prefix="prodcopy-pgdata-"))
        self.addCleanup(shutil.rmtree, self.data_directory, True)
        self.write_lock_file()
        self.processes = {
            POSTMASTER_PID: (1, "postgres.exe"),
            BACKEND_PID: (POSTMASTER_PID, "postgres.exe"),
        }

    def write_lock_file(
        self, *, pid=POSTMASTER_PID, directory=None, started=STARTED, port=PORT
    ):
        (self.data_directory / "postmaster.pid").write_text(
            f"{pid}\n{directory or self.data_directory}\n{started}\n{port}\n"
            "/tmp\nlocalhost\n  5432001         0\nready   \n",
            encoding="utf-8",
        )

    def facts(self, **overrides):
        facts = {
            "client_loopback": True,
            "data_directory": str(self.data_directory),
            "port": PORT,
            "backend_pid": BACKEND_PID,
            "started": STARTED + 1,
            "system_identifier": "7412345678901234567",
        }
        facts.update(overrides)
        return facts

    def prove(self, facts=None):
        prove_local_server(facts or self.facts(), process_lookup=self.processes.get)

    def assert_not_local(self, reason, facts=None):
        with self.assertRaises(CommandError) as raised:
            self.prove(facts)
        message = str(raised.exception)
        self.assertIn("not proven to run on this machine", message)
        self.assertIn(reason, message)

    def test_accepts_a_local_server_whose_backend_is_a_child_of_its_postmaster(self):
        self.prove()

    def test_refuses_a_connection_from_a_non_loopback_client(self):
        self.assert_not_local("non-loopback client", self.facts(client_loopback=False))

    def test_refuses_a_data_directory_absent_from_this_machine(self):
        self.assert_not_local(
            "does not exist on this machine",
            self.facts(data_directory=str(self.data_directory / "remote")),
        )

    def test_refuses_a_relative_data_directory(self):
        self.assert_not_local(
            "does not exist on this machine", self.facts(data_directory="pgdata")
        )

    def test_refuses_an_unreadable_postmaster_pid(self):
        (self.data_directory / "postmaster.pid").unlink()
        self.assert_not_local("cannot be read")

    def test_refuses_a_malformed_postmaster_pid(self):
        (self.data_directory / "postmaster.pid").write_text("x\n", encoding="utf-8")
        self.assert_not_local("malformed")

    def test_refuses_a_lock_file_of_another_data_directory(self):
        self.write_lock_file(directory=self.data_directory / "other")
        self.assert_not_local("another data directory")

    def test_refuses_a_lock_file_of_another_port(self):
        self.write_lock_file(port=PORT + 1)
        self.assert_not_local("another port")

    def test_refuses_a_lock_file_of_another_server_start(self):
        self.write_lock_file(started=STARTED - 3600)
        self.assert_not_local("another server start")

    def test_refuses_when_the_postmaster_is_not_running(self):
        del self.processes[POSTMASTER_PID]
        self.assert_not_local("is not running")

    def test_refuses_a_postmaster_pid_reused_by_another_program(self):
        self.processes[POSTMASTER_PID] = (1, "notepad.exe")
        self.assert_not_local("is not running")

    def test_refuses_a_backend_that_is_not_a_child_of_the_local_postmaster(self):
        # A tunnel reports the remote backend pid: locally it is absent, or
        # an unrelated process.
        self.processes[BACKEND_PID] = (999, "postgres.exe")
        self.assert_not_local("not a child of that local postmaster")
        del self.processes[BACKEND_PID]
        self.assert_not_local("not a child of that local postmaster")
        self.processes[BACKEND_PID] = (POSTMASTER_PID, "ssh.exe")
        self.assert_not_local("not a child of that local postmaster")


class LocalProcessTests(SimpleTestCase):
    def test_reads_this_process_and_its_parent_without_elevated_rights(self):
        parent, name = local_process(os.getpid())
        self.assertEqual(parent, os.getppid())
        self.assertIn("python", name.lower())

    def test_returns_none_for_a_missing_process(self):
        self.assertIsNone(local_process(2**31 - 2))


class MarkerFileTests(SimpleTestCase):
    def setUp(self):
        self.home = Path(tempfile.mkdtemp(prefix="prodcopy-home-"))
        self.addCleanup(shutil.rmtree, self.home, True)
        patcher = mock.patch.dict(
            os.environ, {"HOME": str(self.home), "USERPROFILE": str(self.home)}
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        self.path = self.home / ".polypbase" / "prodcopy-server-marker"

    def write_marker(self, text):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(text, encoding="utf-8")
        if os.name == "posix":
            os.chmod(self.path, 0o600)

    def test_marker_path_is_fixed_and_ignores_any_override(self):
        other = self.home / "elsewhere"
        with mock.patch.dict(os.environ, {"PRODCOPY_SERVER_MARKER_FILE": str(other)}):
            self.assertEqual(marker_file_path(), self.path)

    def test_an_override_file_never_authorizes_a_run(self):
        override = self.home / "override-marker"
        override.write_text(
            MARKER_COMMENT_PREFIX + "a" * 64 + "\nsystem_identifier=1\n",
            encoding="utf-8",
        )
        with mock.patch.dict(
            os.environ, {"PRODCOPY_SERVER_MARKER_FILE": str(override)}
        ):
            with self.assertRaises(CommandError) as raised:
                load_local_marker()
        self.assertIn("missing or unreadable", str(raised.exception))

    def test_reads_a_valid_marker_and_system_identifier(self):
        marker = MARKER_COMMENT_PREFIX + secrets.token_hex(32)
        self.write_marker(f"{marker}\nsystem_identifier=7412345678901234567\n")
        self.assertEqual(load_local_marker(), (marker, "7412345678901234567"))

    def test_refuses_a_marker_without_system_identifier_and_never_echoes_it(self):
        marker = MARKER_COMMENT_PREFIX + secrets.token_hex(32)
        self.write_marker(marker + "\n")
        with self.assertRaises(CommandError) as raised:
            load_local_marker()
        self.assertIn("not a valid prod-copy server marker", str(raised.exception))
        self.assertNotIn(marker, str(raised.exception))

    @skipUnless(os.name == "posix", "POSIX permission bits.")
    def test_refuses_a_marker_readable_by_other_accounts(self):
        marker = MARKER_COMMENT_PREFIX + secrets.token_hex(32)
        self.write_marker(f"{marker}\nsystem_identifier=1\n")
        os.chmod(self.path, 0o644)
        with self.assertRaises(CommandError) as raised:
            load_local_marker()
        self.assertIn("readable by other accounts", str(raised.exception))

    @skipUnless(sys.platform == "win32", "Windows ACL restriction.")
    def test_restricts_the_marker_file_with_icacls(self):
        self.write_marker("x")
        prodcopy_server._restrict_to_current_account(self.path)
        self.assertEqual(self.path.read_text(encoding="utf-8"), "x")
