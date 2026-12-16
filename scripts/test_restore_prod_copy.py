"""Offline tests for scripts/restore-prod-copy.ps1: parse, the server proof
gate and fail-closed refusals that must happen before any destructive step.

These tests never touch a database. Fake client tools (pg_restore, dropdb,
createdb, uv) placed first on PATH log every invocation with the
POSTGRES_DB they received; the fake uv stands in for
``manage.py prodcopy_server`` and can be told to refuse like the real
command does. The server proof itself is tested in the backend suites.
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "restore-prod-copy.ps1"
POWERSHELL = shutil.which("pwsh") or shutil.which("powershell")
WINDOWS = sys.platform == "win32"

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
NOT_LOCAL = "Refusing to run: the connected server is not proven to run on this machine"
MISMATCH = "Refusing to run: the connected server's prod-copy marker does not match"

# The fake uv refuses with FAKE_UV_REFUSAL: on every call, or, when
# FAKE_UV_FAIL_AT=N is set, only on the Nth prodcopy_server call. The
# Windows fake counts with findstr only: under Git Bash, `find` can
# resolve to the POSIX find and scan the whole drive.
WINDOWS_TOOL = """@echo off
echo {name} %* POSTGRES_DB=%POSTGRES_DB%>>"%FAKE_TOOL_LOG%"
if "%1"=="--version" echo pg_restore (PostgreSQL) 18.1
if not "{name}"=="uv" exit /b 0
if defined FAKE_ANONYMIZE_FAILURE (
  echo %*| findstr /c:"manage.py anonymize_prod_copy" >nul && exit /b 1
)
if not defined FAKE_UV_REFUSAL exit /b 0
if not defined FAKE_UV_FAIL_AT goto refuse
echo %*| findstr /c:"prodcopy_server" >nul || exit /b 0
set CALLS=0
for /f %%l in ('findstr /c:"prodcopy_server" "%FAKE_TOOL_LOG%"') do set /a CALLS+=1
if "%CALLS%"=="%FAKE_UV_FAIL_AT%" goto refuse
exit /b 0
:refuse
echo CommandError: %FAKE_UV_REFUSAL% 1>&2
exit /b 1
"""
POSIX_TOOL = """#!/bin/sh
echo "{name} $* POSTGRES_DB=$POSTGRES_DB" >> "$FAKE_TOOL_LOG"
if [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) 18.1"; fi
if [ "{name}" != "uv" ]; then exit 0; fi
if [ -n "$FAKE_ANONYMIZE_FAILURE" ]; then
  case "$*" in *'manage.py anonymize_prod_copy'*) exit 1 ;; esac
fi
if [ -z "$FAKE_UV_REFUSAL" ]; then exit 0; fi
if [ -n "$FAKE_UV_FAIL_AT" ]; then
  case "$*" in *prodcopy_server*) ;; *) exit 0 ;; esac
  calls=$(grep -c prodcopy_server "$FAKE_TOOL_LOG")
  if [ "$calls" != "$FAKE_UV_FAIL_AT" ]; then exit 0; fi
fi
echo "CommandError: $FAKE_UV_REFUSAL" >&2
exit 1
"""
CHECK = "uv run --frozen python manage.py prodcopy_server check POSTGRES_DB=postgres"
CONFIRM = "polypbase_prodcopy\nn\n"
# Each re-check, numbered as the fake uv counts prodcopy_server calls, and
# the destructive step it guards. Call 1 is the check before the prompt.
GUARDED_STEPS = {
    2: "dropdb",
    3: "createdb",
    4: "pg_restore",
    5: "migrate",
    6: "anonymize_prod_copy",
    7: "prodcopy_local_accounts",
}


def step_of(call):
    """Name a logged call: the tool, or the manage.py command for uv."""
    words = call.split()
    if words[0] == "uv":
        return words[words.index("manage.py") + 1]
    if words[0] == "pg_restore" and "--version" in words:
        return "pg_restore --version"
    return words[0]


def run_script(args, env_overrides, stdin="wrong-name\n"):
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
        input=stdin,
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
        self.log = self.tmp / "tools.log"
        tools = self.tmp / "bin"
        tools.mkdir()
        for name in ("pg_restore", "dropdb", "createdb", "uv"):
            if WINDOWS:
                (tools / f"{name}.cmd").write_text(
                    WINDOWS_TOOL.format(name=name), encoding="ascii"
                )
            else:
                path = tools / name
                path.write_text(POSIX_TOOL.format(name=name), encoding="ascii")
                path.chmod(0o755)
        profile = self.tmp / "profile"
        profile.mkdir()
        self.accounts_file = profile / ".polypbase" / "prodcopy-accounts.env"
        self.accounts_file.parent.mkdir()
        self.base_env = {
            "USERPROFILE" if WINDOWS else "HOME": str(profile),
            "RESTORE_PROD_COPY_ENV_FILE": str(self.env_file),
            "FAKE_TOOL_LOG": str(self.log),
            "PATH": str(tools) + os.pathsep + os.environ.get("PATH", ""),
        }

    def calls(self):
        if not self.log.exists():
            return []
        return [
            line.strip()
            for line in self.log.read_text(
                encoding="utf-8", errors="replace"
            ).splitlines()
            if line.strip()
        ]

    def assert_nothing_destructive(self, output):
        self.assertNotIn("Type the database name", output)
        for call in self.calls():
            self.assertFalse(call.startswith(("dropdb", "createdb")), call)
            if call.startswith("pg_restore"):
                self.assertIn("--version", call)
            if call.startswith("uv"):
                self.assertIn("prodcopy_server", call)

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

    def test_has_no_marker_path_override(self):
        self.assertNotIn(
            "PRODCOPY_SERVER_MARKER_FILE", SCRIPT.read_text(encoding="utf-8")
        )

    def test_dumppath_required_without_init_switch(self):
        result = run_script([], self.base_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("DumpPath is required", clean(result.stderr + result.stdout))
        self.assertEqual(self.calls(), [])

    def test_refuses_on_a_marker_mismatch_before_any_destructive_step(self):
        result = run_script(
            ["-DumpPath", str(self.dump)],
            {**self.base_env, "FAKE_UV_REFUSAL": MISMATCH},
        )
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("does not match", output)
        self.assertIn("Refusing to run the confirmation prompt", output)
        self.assertIn("runs no further step", output)
        self.assert_nothing_destructive(output)
        self.assertIn(
            "uv run --frozen python manage.py prodcopy_server check POSTGRES_DB=postgres",
            self.calls(),
        )

    def test_refuses_a_server_that_fails_the_local_proof(self):
        result = run_script(
            ["-DumpPath", str(self.dump)],
            {**self.base_env, "FAKE_UV_REFUSAL": NOT_LOCAL},
        )
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not proven to run on this machine", output)
        self.assert_nothing_destructive(output)

    def test_runs_the_server_check_before_the_confirmation_prompt(self):
        # The check passes; the operator then types a wrong name, so nothing
        # is dropped, created or restored.
        result = run_script(["-DumpPath", str(self.dump)], self.base_env)
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Confirmation did not match", output)
        uv_calls = [call for call in self.calls() if call.startswith("uv")]
        self.assertEqual(
            uv_calls,
            [
                "uv run --frozen python manage.py prodcopy_server check POSTGRES_DB=postgres"
            ],
        )
        for call in self.calls():
            self.assertFalse(call.startswith(("dropdb", "createdb")), call)

    def test_rechecks_the_server_right_before_each_destructive_step(self):
        result = run_script(["-DumpPath", str(self.dump)], self.base_env, CONFIRM)
        output = clean(result.stderr + result.stdout)
        self.assertEqual(result.returncode, 0, output)
        calls = self.calls()
        self.assertEqual(
            [step_of(call) for call in calls],
            [
                "pg_restore --version",
                "prodcopy_server",
                "prodcopy_server",
                "dropdb",
                "prodcopy_server",
                "createdb",
                "prodcopy_server",
                "pg_restore",
                "prodcopy_server",
                "migrate",
                "prodcopy_server",
                "anonymize_prod_copy",
            ],
        )
        # Every check targets the admin database; migrate and anonymize
        # still get the copy, even though a check ran in between.
        for call in calls:
            if step_of(call) == "prodcopy_server":
                self.assertEqual(call, CHECK)
            if step_of(call) in ("migrate", "anonymize_prod_copy"):
                self.assertTrue(call.endswith("POSTGRES_DB=polypbase_prodcopy"), call)

    def test_provisions_accounts_after_anonymizing_and_keeps_superuser_offer(self):
        self.accounts_file.touch()
        result = run_script(
            ["-DumpPath", str(self.dump)], self.base_env, "polypbase_prodcopy\ny\n"
        )
        output = clean(result.stderr + result.stdout)
        self.assertEqual(result.returncode, 0, output)
        self.assertEqual(
            self.calls()[-5:],
            [
                "uv run --frozen python manage.py anonymize_prod_copy POSTGRES_DB=polypbase_prodcopy",
                CHECK,
                "uv run --frozen python manage.py prodcopy_local_accounts POSTGRES_DB=polypbase_prodcopy",
                CHECK,
                "uv run --frozen python manage.py createsuperuser POSTGRES_DB=polypbase_prodcopy",
            ],
        )

    def test_skips_role_accounts_and_explains_setup_without_profile_file(self):
        result = run_script(
            ["-DumpPath", str(self.dump)], self.base_env, "polypbase_prodcopy\ny\n"
        )
        output = clean(result.stderr + result.stdout)
        self.assertEqual(result.returncode, 0, output)
        self.assertIn("prodcopy-accounts.env", output)
        steps = [step_of(call) for call in self.calls()]
        self.assertNotIn("prodcopy_local_accounts", steps)
        self.assertEqual(steps[-1], "createsuperuser")

    def test_does_not_provision_when_anonymization_fails(self):
        self.accounts_file.touch()
        result = run_script(
            ["-DumpPath", str(self.dump)],
            {**self.base_env, "FAKE_ANONYMIZE_FAILURE": "1"},
            CONFIRM,
        )
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0, output)
        self.assertIn("anonymize_prod_copy failed", output)
        self.assertEqual(step_of(self.calls()[-1]), "anonymize_prod_copy")

    def test_a_failing_check_before_any_destructive_step_stops_everything(self):
        self.accounts_file.touch()
        for failing_call, step in GUARDED_STEPS.items():
            with self.subTest(step=step):
                if self.log.exists():
                    self.log.unlink()
                result = run_script(
                    ["-DumpPath", str(self.dump)],
                    {
                        **self.base_env,
                        "FAKE_UV_REFUSAL": NOT_LOCAL,
                        "FAKE_UV_FAIL_AT": str(failing_call),
                    },
                    CONFIRM,
                )
                output = clean(result.stderr + result.stdout)
                self.assertNotEqual(result.returncode, 0, output)
                self.assertIn(f"Refusing to run {step}:", output)
                steps = [step_of(call) for call in self.calls()]
                # The failing check is the last call: the guarded step and
                # everything after it never ran.
                self.assertEqual(steps[-1], "prodcopy_server")
                self.assertEqual(steps.count("prodcopy_server"), failing_call)
                self.assertNotIn(step, steps)
                for later in list(GUARDED_STEPS.values())[failing_call - 1 :]:
                    self.assertNotIn(later, steps)

    def test_init_runs_only_the_server_init_on_the_admin_database(self):
        result = run_script(["-InitProdCopyServer"], self.base_env)
        output = clean(result.stderr + result.stdout)
        self.assertEqual(result.returncode, 0, output)
        self.assertIn("Done.", output)
        self.assertEqual(
            self.calls(),
            [
                "uv run --frozen python manage.py prodcopy_server init POSTGRES_DB=postgres"
            ],
        )

    def test_init_is_refused_when_the_server_fails_the_local_proof(self):
        result = run_script(
            ["-InitProdCopyServer"], {**self.base_env, "FAKE_UV_REFUSAL": NOT_LOCAL}
        )
        output = clean(result.stderr + result.stdout)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("not proven to run on this machine", output)
        self.assertIn("prod-copy server init failed", output)
        self.assertIn("Refusing to run the marker setup", output)
        self.assertNotIn("Done.", output)

    def test_refuses_a_non_local_host_before_anything_else(self):
        self.env_file.write_text(
            FAKE_ENV.replace("POSTGRES_HOST=127.0.0.1", "POSTGRES_HOST=10.0.0.5"),
            encoding="utf-8",
        )
        for args in (["-DumpPath", str(self.dump)], ["-InitProdCopyServer"]):
            with self.subTest(args=args):
                result = run_script(args, self.base_env)
                output = clean(result.stderr + result.stdout)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("not local", output)
                self.assertEqual(self.calls(), [])

    def test_refuses_debug_off_before_any_server_call(self):
        self.env_file.write_text(
            FAKE_ENV.replace("DJANGO_DEBUG=1", "DJANGO_DEBUG=0"), encoding="utf-8"
        )
        result = run_script(["-InitProdCopyServer"], self.base_env)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("DJANGO_DEBUG=1", clean(result.stderr + result.stdout))
        self.assertEqual(self.calls(), [])


if __name__ == "__main__":
    unittest.main()
