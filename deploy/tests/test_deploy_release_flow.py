"""Run deploy_release.sh end to end against a local Git fixture and fake tools.

No VM, SSH, database, package registry or real backup broker is involved: uv,
npm, Python, sudo, flock and df are shell fakes that only record their calls.
"""

import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import unittest


DEPLOY_DIR = Path(__file__).resolve().parents[1]
EXECUTOR = DEPLOY_DIR / "scripts" / "deploy_release.sh"
APPLIED_MIGRATION = "backend/apps/demo/migrations/0001_initial.py"

FAKE_PYTHON = r"""#!/usr/bin/env bash
role=live
[[ "$0" == */source/.venv/bin/python ]] && role=staged
printf 'python role=%s args=%s\n' "$role" "$*" >> "$FAKE_CALLS"
if [[ -n "${FAKE_FAIL_ARGS:-}" && "$*" == "$FAKE_FAIL_ARGS" ]]; then
    echo "fake failure: $*" >&2
    exit 1
fi
if [[ "$*" == "backend/manage.py migrate --check --noinput" ]]; then
    # Pending means a migration file in this tree that the fake database lacks.
    for migration in backend/apps/*/migrations/0*.py; do
        grep -qxF "$migration" "$FAKE_APPLIED" || { echo "unapplied: $migration"; exit 1; }
    done
fi
[[ "$*" == "backend/manage.py migrate --plan" ]] && echo "Planned operations:"
exit 0
"""

FAKE_UV = r"""#!/usr/bin/env bash
role=live
[[ "$PWD" == */source ]] && role=staged
printf 'uv role=%s args=%s\n' "$role" "$*" >> "$FAKE_CALLS"
if [[ "$1" == sync ]]; then
    mkdir -p .venv/bin
    cp "$FAKE_PYTHON_SOURCE" .venv/bin/python
    chmod 755 .venv/bin/python
fi
"""

FAKE_NPM = r"""#!/usr/bin/env bash
[[ "$1" == --prefix ]] || { echo "unexpected npm call" >&2; exit 2; }
prefix="$2"; shift 2
role=live
[[ "$prefix" == */source/frontend ]] && role=staged
printf 'npm role=%s args=%s\n' "$role" "$*" >> "$FAKE_CALLS"
if [[ "$1" == ci ]]; then
    mkdir -p "$prefix/node_modules/.bin"
    cp "$FAKE_VITE_SOURCE" "$prefix/node_modules/.bin/vite"
    chmod 755 "$prefix/node_modules/.bin/vite"
fi
if [[ -n "${FAKE_FAIL_ARGS:-}" && "$*" == "$FAKE_FAIL_ARGS" ]]; then
    exit 1
fi
"""

FAKE_VITE = r"""#!/usr/bin/env bash
printf 'vite args=%s\n' "$*" >> "$FAKE_CALLS"
out=""
while (( $# )); do [[ "$1" == --outDir ]] && out="$2"; shift; done
mkdir -p "$out"
printf 'new build\n' > "$out/index.html"
"""

FAKE_SUDO = r"""#!/usr/bin/env bash
printf 'sudo args=%s\n' "$*" >> "$FAKE_CALLS"
commit="${!#}"
printf 'BACKUP_OK /var/lib/polypbase/deployment-backups/pre-%s-20261130T120000Z.dump\n' "${commit:0:8}"
"""

FAKE_FLOCK = "#!/usr/bin/env bash\nexit 0\n"
# Simulates a replacement between open and lock: the owner briefly reopens the
# (otherwise read-only) lock directory, which the web account could not do.
FAKE_SWAPPING_FLOCK = r"""#!/usr/bin/env bash
dir="${FAKE_LOCK%/*}"
chmod u+w "$dir"
: > "$FAKE_LOCK.new"
mv -f "$FAKE_LOCK.new" "$FAKE_LOCK"
chmod 555 "$dir"
exit 0
"""
FAKE_DF = (
    "#!/usr/bin/env bash\n"
    'printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n"\n'
    'printf "fake 99999999 1 9999999 1%% /\\n"\n'
)


def write_executable(path, content):
    path.write_bytes(content.encode("utf-8"))
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


# The lock directory must be non-writable for the deploy account; Git Bash on
# Windows cannot model that, so this flow runs on POSIX (CI) only.
@unittest.skipUnless(os.name == "posix", "a read-only lock directory needs POSIX")
class DeployReleaseFlowTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bash = shutil.which("bash")
        cls.git = shutil.which("git")
        if not cls.bash or not cls.git:
            raise unittest.SkipTest("Bash and Git are required")
        cls.user = cls.run_bash_command("id -un").strip()

    @classmethod
    def run_bash_command(cls, command):
        return subprocess.run(
            [cls.bash, "--noprofile", "--norc", "-c", command],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        ).stdout

    def bash_path(self, path):
        # Git Bash on Windows needs /c/... paths; GNU tar reads C:/... as a host.
        if os.name == "nt":
            return self.run_bash_command(f"cygpath -u '{path.as_posix()}'").strip()
        return str(path)

    def git_in(self, directory, *args):
        return subprocess.run(
            [
                self.git,
                "-C",
                str(directory),
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "core.autocrlf=false",
                *args,
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        ).stdout.strip()

    def commit_files(self, work, files, message):
        for name, content in files.items():
            path = work / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")
        self.git_in(work, "add", "--all")
        self.git_in(work, "commit", "--quiet", "-m", message)
        return self.git_in(work, "rev-parse", "HEAD")

    def build_fixture(self, root, next_files, current_files=None):
        """Create origin, a live checkout at the current commit, and push the next one."""
        origin = root / "origin.git"
        work = root / "work"
        app = root / "app"
        subprocess.run(
            [
                self.git,
                "init",
                "--quiet",
                "--bare",
                "--initial-branch=main",
                str(origin),
            ],
            check=True,
            timeout=30,
        )
        subprocess.run(
            [self.git, "clone", "--quiet", str(origin), str(work)],
            check=True,
            timeout=30,
            capture_output=True,
        )
        self.git_in(work, "checkout", "--quiet", "-B", "main")
        current = self.commit_files(
            work,
            {
                ".gitignore": ".venv/\nbackend/.env\nfrontend/dist/\nfrontend/node_modules/\n",
                "pyproject.toml": "[project]\nname = 'fixture'\n",
                "uv.lock": "version = 1\n",
                "backend/manage.py": "# fixture\n",
                APPLIED_MIGRATION: "# fixture\n",
                "frontend/package.json": "{}\n",
                "frontend/package-lock.json": "{}\n",
                **(current_files or {}),
            },
            "current release",
        )
        self.git_in(work, "push", "--quiet", "origin", "main")
        subprocess.run(
            [self.git, "clone", "--quiet", "--branch", "main", str(origin), str(app)],
            check=True,
            timeout=30,
            capture_output=True,
        )
        target = self.commit_files(work, next_files, "next release")
        self.git_in(work, "push", "--quiet", "origin", "main")

        (app / ".venv" / "bin").mkdir(parents=True)
        write_executable(app / ".venv" / "bin" / "python", FAKE_PYTHON)
        (app / "frontend" / "dist").mkdir(parents=True)
        (app / "frontend" / "dist" / "index.html").write_text(
            "old build\n", encoding="utf-8"
        )
        (app / "backend" / ".env").write_text("FIXTURE=1\n", encoding="utf-8")
        return app, current, target

    def run_release(
        self,
        next_files,
        fail_args="",
        current_files=None,
        ignored_live_files=None,
        lock_case="ok",
    ):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        app, current, target = self.build_fixture(root, next_files, current_files)
        # Ignored through the local exclude file, so the clean-worktree
        # preflight passes and only the build input guard can see them.
        for name, content in (ignored_live_files or {}).items():
            exclude = app / ".git" / "info" / "exclude"
            with exclude.open("a", encoding="utf-8") as handle:
                handle.write(name + "\n")
            (app / name).write_text(content, encoding="utf-8")

        bin_dir = root / "bin"
        bin_dir.mkdir()
        for name, content in (
            ("uv", FAKE_UV),
            ("npm", FAKE_NPM),
            ("sudo", FAKE_SUDO),
            ("flock", FAKE_SWAPPING_FLOCK if lock_case == "swap" else FAKE_FLOCK),
            ("df", FAKE_DF),
        ):
            write_executable(bin_dir / name, content)
        # Root creates the lock in a directory the deploy account cannot write.
        lock_dir = root / "lock"
        lock_dir.mkdir()
        lock = lock_dir / "deploy.lock"
        if lock_case != "missing":
            lock.write_bytes(b"")
        if lock_case != "writable":
            lock_dir.chmod(0o555)
            self.addCleanup(lock_dir.chmod, 0o755)
        write_executable(root / "fake-python", FAKE_PYTHON)
        write_executable(root / "fake-vite", FAKE_VITE)
        applied = root / "applied.txt"
        applied.write_text(APPLIED_MIGRATION + "\n", encoding="utf-8")
        calls = root / "calls.txt"
        calls.write_text("", encoding="utf-8")

        # Only the absolute broker path differs; the fake sudo is found on PATH.
        script = root / "deploy_release.sh"
        script.write_bytes(EXECUTOR.read_bytes().replace(b"/usr/bin/sudo", b"sudo"))
        deployments = root / "deployments"
        result = subprocess.run(
            [self.bash, "--noprofile", "--norc", self.bash_path(script), target],
            env={
                **os.environ,
                "PATH": str(bin_dir) + os.pathsep + os.environ.get("PATH", ""),
                "POLYPBASE_APP_DIR": self.bash_path(app),
                "POLYPBASE_DEPLOY_DIR": self.bash_path(deployments),
                "POLYPBASE_DEPLOY_LOCK": self.bash_path(lock),
                "FAKE_LOCK": self.bash_path(lock),
                "POLYPBASE_SERVICE_USER": self.user,
                "FAKE_CALLS": self.bash_path(calls),
                "FAKE_APPLIED": self.bash_path(applied),
                "FAKE_PYTHON_SOURCE": self.bash_path(root / "fake-python"),
                "FAKE_VITE_SOURCE": self.bash_path(root / "fake-vite"),
                "FAKE_FAIL_ARGS": fail_args,
            },
            capture_output=True,
            text=True,
            timeout=120,
        )
        releases = list((deployments / "releases").iterdir())
        self.assertEqual(len(releases), 0 if lock_case != "ok" else 1)
        return {
            "result": result,
            "output": result.stdout + result.stderr,
            "app": app,
            "current": current,
            "target": target,
            "release": releases[0] if releases else None,
            "calls": calls.read_text(encoding="utf-8").splitlines(),
        }

    def assert_live_unchanged(self, run):
        app = run["app"]
        self.assertNotEqual(run["result"].returncode, 0, run["output"])
        self.assertEqual(self.git_in(app, "rev-parse", "HEAD"), run["current"])
        self.assertEqual(self.git_in(app, "status", "--porcelain"), "")
        self.assertEqual(
            (app / "frontend" / "dist" / "index.html").read_text(encoding="utf-8"),
            "old build\n",
        )
        self.assertFalse((app / "frontend" / "node_modules").exists())
        self.assertIn("live=unchanged", run["output"])
        # No backup, live dependency sync, static collection or manifest.
        self.assertFalse(
            [call for call in run["calls"] if call.startswith("sudo ")], run["calls"]
        )
        self.assertFalse(
            [call for call in run["calls"] if "role=live" in call], run["calls"]
        )
        self.assertFalse((run["release"] / "release.env").exists())
        self.assertNotIn("DEPLOY_PREPARED", run["output"])
        self.assertFalse((run["release"] / "source").exists())

    def test_pending_migration_leaves_live_release_untouched(self):
        # Reproduces 28/11: the target adds a migration the database lacks.
        run = self.run_release({"backend/apps/demo/migrations/0002_new.py": "# new\n"})
        self.assert_live_unchanged(run)
        self.assertIn("step=database migration readiness", run["output"])
        self.assertIn(
            "pending migrations require the separately authorized dedicated migrator",
            run["output"],
        )
        self.assertIn("nothing live was changed", run["output"])
        self.assertIn(
            "python role=staged args=backend/manage.py migrate --check --noinput",
            run["calls"],
        )
        self.assertTrue((run["release"] / "migrate-plan.txt").is_file())

    def test_failed_staged_check_leaves_live_release_untouched(self):
        for fail_args in ("backend/manage.py check --deploy", "run typecheck"):
            with self.subTest(fail_args=fail_args):
                run = self.run_release(
                    {"backend/apps/demo/views.py": "# change\n"}, fail_args
                )
                self.assert_live_unchanged(run)
                self.assertNotIn(
                    "python role=staged args=backend/manage.py migrate --check --noinput",
                    run["calls"],
                )

    def test_ignored_frontend_env_file_stops_before_staging(self):
        for name in ("frontend/.env", "frontend/.env.production"):
            with self.subTest(name=name):
                run = self.run_release(
                    {"backend/apps/demo/views.py": "# change\n"},
                    ignored_live_files={name: "VITE_FIXTURE=1\n"},
                )
                self.assert_live_unchanged(run)
                self.assertIn("step=build input preflight", run["output"])
                self.assertIn(
                    f"untracked or ignored {name} is not a supported build input",
                    run["output"],
                )
                self.assertIn("staged frontend build would differ", run["output"])
                self.assertEqual(run["calls"], [])

    def test_tracked_frontend_env_file_is_a_supported_build_input(self):
        run = self.run_release(
            {"backend/apps/demo/views.py": "# change\n"},
            current_files={"frontend/.env.example": "VITE_FIXTURE=\n"},
        )
        self.assertEqual(run["result"].returncode, 0, run["output"])
        self.assertEqual(self.git_in(run["app"], "rev-parse", "HEAD"), run["target"])

    def test_no_pending_migration_checks_staged_code_then_backs_up_then_updates(self):
        run = self.run_release({"backend/apps/demo/views.py": "# change\n"})
        app = run["app"]
        self.assertEqual(run["result"].returncode, 0, run["output"])
        self.assertEqual(self.git_in(app, "rev-parse", "HEAD"), run["target"])
        self.assertEqual(
            (app / "frontend" / "dist" / "index.html").read_text(encoding="utf-8"),
            "new build\n",
        )
        self.assertIn(f"DEPLOY_PREPARED commit={run['target']}", run["output"])
        self.assertTrue((run["release"] / "release.env").is_file())
        self.assertFalse((run["release"] / "source").exists())

        calls = run["calls"]
        check = calls.index(
            "python role=staged args=backend/manage.py migrate --check --noinput"
        )
        backup = next(i for i, call in enumerate(calls) if call.startswith("sudo "))
        live_sync = calls.index("uv role=live args=sync --frozen")
        collect = calls.index(
            "python role=live args=backend/manage.py collectstatic --noinput"
        )
        self.assertLess(calls.index("uv role=staged args=sync --frozen"), check)
        self.assertLess(check, backup)
        self.assertLess(backup, live_sync)
        self.assertLess(live_sync, collect)
        # The runtime account never applies migrations, staged or live.
        self.assertFalse(
            [
                call
                for call in calls
                if "migrate --noinput" in call and "--check" not in call
            ]
        )


    def assert_refused_before_anything(self, run, message):
        app = run["app"]
        self.assertNotEqual(run["result"].returncode, 0, run["output"])
        self.assertIn("DEPLOY_ERROR step=initialization live=unchanged", run["output"])
        self.assertIn(message, run["output"])
        self.assertEqual(self.git_in(app, "rev-parse", "HEAD"), run["current"])
        self.assertEqual(run["calls"], [])
        self.assertNotIn("DEPLOY_START", run["output"])

    def test_missing_lock_refused_with_install_hint(self):
        run = self.run_release(
            {"backend/apps/demo/views.py": "# change\n"}, lock_case="missing"
        )
        self.assert_refused_before_anything(run, "is missing; root must create it")

    def test_lock_directory_writable_by_the_deploy_account_refused(self):
        run = self.run_release(
            {"backend/apps/demo/views.py": "# change\n"}, lock_case="writable"
        )
        self.assert_refused_before_anything(run, f"is writable by {self.user}")

    def test_lock_replaced_while_locking_refused(self):
        run = self.run_release(
            {"backend/apps/demo/views.py": "# change\n"}, lock_case="swap"
        )
        self.assert_refused_before_anything(run, "was replaced while locking")


class ShellcheckTests(unittest.TestCase):
    def test_release_script_passes_shellcheck(self):
        shellcheck = shutil.which("shellcheck")
        if not shellcheck:
            self.skipTest("shellcheck is unavailable")
        result = subprocess.run(
            [shellcheck, str(EXECUTOR)], capture_output=True, text=True, timeout=60
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
