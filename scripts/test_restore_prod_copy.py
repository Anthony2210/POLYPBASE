"""Offline tests for scripts/restore-prod-copy.ps1: parse plus fail-closed
refusals that must happen before any destructive statement.

These tests never touch a database: the marker file checks run before any
client tool is required, so they work on a runner without PostgreSQL.
"""

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "restore-prod-copy.ps1"
POWERSHELL = shutil.which("pwsh") or shutil.which("powershell")

ANSI = re.compile(r"\x1b\[[0-9;]*m")


def clean(output):
    """Strip ANSI codes and pwsh error-display wrap markers, then collapse
    whitespace, so assertions are stable across runners."""
    text = ANSI.sub("", output).replace("|", " ")
    return re.sub(r"\s+", " ", text)


FAKE_ENV = (
    "POSTGRES_HOST=127.0.0.1\n"
    "POSTGRES_PORT=59999\n"
    "POSTGRES_USER=probe\n"
    "POSTGRES_PASSWORD=probe\n"
    "DJANGO_DEBUG=1\n"
)


def run_script(args, env_overrides):
    env = dict(os.environ)
    env.update(env_overrides)
    return subprocess.run(
        [
            POWERSHELL,
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(SCRIPT),
            *args,
        ],
        capture_output=True,
        text=True,
        timeout=120,
        env=env,
    )


@unittest.skipUnless(POWERSHELL, "needs PowerShell")
class RestoreProdCopyScriptTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="restore-prod-copy-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.env_file = self.tmp / ".env"
        self.env_file.write_text(FAKE_ENV, encoding="utf-8")
        self.dump = self.tmp / "nightly-fake.dump"
        self.dump.write_bytes(b"PGDMP fake, not a real backup")
        self.marker_file = self.tmp / "marker"
        self.base_env = {
            "RESTORE_PROD_COPY_ENV_FILE": str(self.env_file),
            "PRODCOPY_SERVER_MARKER_FILE": str(self.marker_file),
        }

    def test_script_parses_without_errors(self):
        result = subprocess.run(
            [
                POWERSHELL,
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "$t=$null;$e=$null;"
                "$null=[System.Management.Automation.Language.Parser]::ParseFile("
                f"'{SCRIPT}',[ref]$t,[ref]$e);"
                "if($e){$e|ForEach-Object{$_.Message};exit 1}",
            ],
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_dumppath_required_without_init_switch(self):
        result = run_script([], self.base_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("DumpPath is required", clean(result.stderr + result.stdout))

    def test_refuses_before_any_destructive_step_when_marker_missing(self):
        result = run_script(["-DumpPath", str(self.dump)], self.base_env)
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no local prod-copy server marker", output)
        # The confirmation prompt and dropdb are never reached.
        self.assertNotIn("Type the database name", output)

    def test_refuses_an_invalid_marker_file(self):
        self.marker_file.write_text("not-a-marker\n", encoding="utf-8")
        result = run_script(["-DumpPath", str(self.dump)], self.base_env)
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not a valid prod-copy server marker", output)
        # The marker file content is never echoed back.
        self.assertNotIn("not-a-marker\n", output)
        self.assertNotIn("Type the database name", output)

    def test_refuses_a_non_local_host_before_anything_else(self):
        self.env_file.write_text(
            FAKE_ENV.replace("POSTGRES_HOST=127.0.0.1", "POSTGRES_HOST=10.0.0.5"),
            encoding="utf-8",
        )
        result = run_script(["-DumpPath", str(self.dump)], self.base_env)
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not local", output)
        self.assertNotIn("Type the database name", output)


if __name__ == "__main__":
    unittest.main()
