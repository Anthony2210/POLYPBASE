"""Local guards of the migration broker: no sudo, VM, network or database.

Every boundary (accounts, lock, GitHub, staging, Django, backup broker) is
replaced by an in-memory fixture, except Git ancestry and flock, which run
for real on local temporary files.
"""

import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
BROKER_PATH = ROOT / "deploy/scripts/migration_broker.py"
SNIPPETS = ROOT / "deploy/migration-broker"
SPEC = importlib.util.spec_from_file_location("migration_broker", BROKER_PATH)
broker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(broker)
TARGET = "23a9f3edd37da19d2d11d4378009f339e6d14db8"
BACKUP = f"/var/lib/polypbase/deployment-backups/pre-{TARGET[:8]}-20261201T101500Z.dump"
CONFIG = {
    "repository_url": "https://github.com/owner/repo.git",
    "github_repository": "owner/repo",
    "uv": "/usr/local/bin/uv",
    "database": {"NAME": "polypbase", "HOST": "/var/run/postgresql", "PORT": "5433"},
}
PLAN = ["Planned operations:", "fixture.0002_add_note", "    Add field note to example"]


class ArgumentTests(unittest.TestCase):
    def test_accepts_only_the_two_modes_and_a_full_sha(self):
        self.assertEqual(broker.parse_arguments(["plan", TARGET]), ("plan", TARGET))
        self.assertEqual(broker.parse_arguments(["apply", TARGET]), ("apply", TARGET))

    def test_refuses_everything_else(self):
        for argv in (
            [],
            ["apply"],
            [TARGET],
            ["apply", TARGET, "extra"],
            ["migrate", TARGET],
            ["--plan", TARGET],
            ["APPLY", TARGET],
            ["apply", TARGET[:8]],
            ["apply", TARGET.upper()],
            ["apply", TARGET + "0"],
            ["apply", "g" * 40],
            ["apply", f" {TARGET}"],
            ["apply", "origin/main"],
        ):
            with self.subTest(argv=argv), self.assertRaises(broker.BrokerError):
                broker.parse_arguments(argv)

    def test_main_refuses_a_non_isolated_interpreter_before_anything(self):
        stderr = io.StringIO()
        with redirect_stdout(io.StringIO()), redirect_stderr(stderr):
            self.assertEqual(broker.main(["apply", TARGET]), 1)
        self.assertRegex(
            stderr.getvalue(), r"^MIGRATION_ERROR step=arguments schema=unchanged "
        )


class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "config.json"
        guard = patch.object(broker, "require_path")
        self.guard = guard.start()
        self.addCleanup(guard.stop)

    def load(self, config):
        self.path.write_text(json.dumps(config), encoding="utf-8")
        return broker.load_config(self.path)

    def test_valid_configuration(self):
        self.assertEqual(self.load(CONFIG), CONFIG)
        self.guard.assert_called_once_with(self.path)

    def test_refusals(self):
        def variant(**changes):
            config = json.loads(json.dumps(CONFIG))
            for key, value in changes.items():
                if key.startswith("db_"):
                    config["database"][key[3:]] = value
                else:
                    config[key] = value
            return config

        cases = {
            "password key": variant(db_PASSWORD=""),
            "TCP host needs a password": variant(db_HOST="127.0.0.1"),
            "user override": variant(db_USER="polypbase"),
            "extra key": variant(python="/srv/polypbase/app/.venv/bin/python"),
            "relative uv": variant(uv="uv"),
            "other clone URL": variant(
                repository_url="https://example.com/owner/repo.git"
            ),
            "ssh clone URL": variant(repository_url="git@github.com:owner/repo.git"),
            "bad slug": variant(github_repository="owner"),
            "bad port": variant(db_PORT="5433; x"),
        }
        for name, config in cases.items():
            with self.subTest(name), self.assertRaises(broker.BrokerError):
                self.load(config)
        self.path.write_text("{", encoding="utf-8")
        with self.assertRaises(broker.BrokerError):
            broker.load_config(self.path)


def fake_pwd_grp(users, groups):
    pwd = types.SimpleNamespace(getpwnam=lambda name: users[name])
    grp = types.SimpleNamespace(getgrgid=lambda gid: groups[gid])
    return patch.dict(sys.modules, {"pwd": pwd, "grp": grp})


class AccountTests(unittest.TestCase):
    def check(self, migrator_groups, web_groups, *, migrator_uid=1100, members=()):
        users = {
            "polypbase_migrator": types.SimpleNamespace(
                pw_name="polypbase_migrator", pw_uid=migrator_uid, pw_gid=1100
            ),
            "polypbase": types.SimpleNamespace(
                pw_name="polypbase", pw_uid=999, pw_gid=999
            ),
            "polypbase_backup": types.SimpleNamespace(
                pw_name="polypbase_backup", pw_uid=1200, pw_gid=1200
            ),
        }
        groups = {1100: types.SimpleNamespace(gr_mem=list(members))}
        lists = {"polypbase_migrator": migrator_groups, "polypbase": web_groups}
        with (
            fake_pwd_grp(users, groups),
            patch.object(
                broker.os,
                "getgrouplist",
                create=True,
                side_effect=lambda name, gid: lists[name],
            ),
        ):
            return broker.isolated_accounts()

    def test_isolated_migrator(self):
        self.assertEqual(self.check([1100], [999]), (1100, 1100))

    def test_shared_or_privileged_identity_refused(self):
        for name, kwargs in {
            "shares web group": dict(migrator_groups=[1100, 999], web_groups=[999]),
            "root group": dict(migrator_groups=[1100, 0], web_groups=[999]),
            "root uid": dict(migrator_groups=[1100], web_groups=[999], migrator_uid=0),
            "web uid": dict(migrator_groups=[1100], web_groups=[999], migrator_uid=999),
            "group has other members": dict(
                migrator_groups=[1100], web_groups=[999], members=["polypbase"]
            ),
        }.items():
            with self.subTest(name), self.assertRaises(broker.BrokerError):
                self.check(**kwargs)


class LockParentTests(unittest.TestCase):
    """The web account must not be able to replace the lock file."""

    def test_parent_writable_by_web_refused_before_opening(self):
        with ExitStack() as stack:
            guard = stack.enter_context(patch.object(broker, "require_path"))
            stack.enter_context(
                patch.object(broker, "web_account_can_write", return_value=True)
            )
            opened = stack.enter_context(patch.object(broker.os, "open"))
            with self.assertRaisesRegex(broker.BrokerError, "writable by polypbase"):
                broker.acquire_lock(broker.LOCK_FILE)
        guard.assert_called_once_with(broker.LOCK_FILE.parent, directory=True)
        opened.assert_not_called()

    def test_parent_not_root_owned_refused_before_opening(self):
        with ExitStack() as stack:
            stack.enter_context(
                patch.object(
                    broker,
                    "require_path",
                    side_effect=broker.BrokerError("unsafe trusted path"),
                )
            )
            asked = stack.enter_context(patch.object(broker, "web_account_can_write"))
            opened = stack.enter_context(patch.object(broker.os, "open"))
            with self.assertRaises(broker.BrokerError):
                broker.acquire_lock(broker.LOCK_FILE)
        asked.assert_not_called()
        opened.assert_not_called()

    def test_web_writability_is_asked_as_the_web_account(self):
        web = types.SimpleNamespace(pw_uid=999, pw_gid=999)
        result = types.SimpleNamespace(returncode=1)
        with ExitStack() as stack:
            stack.enter_context(
                patch.dict(
                    sys.modules, {"pwd": types.SimpleNamespace(getpwnam=lambda n: web)}
                )
            )
            run = stack.enter_context(
                patch.object(broker, "run_child", return_value=result)
            )
            self.assertFalse(broker.web_account_can_write(Path("/var/lib/polypbase")))
        self.assertEqual(
            run.call_args.args[0],
            ["/usr/bin/test", "-w", str(Path("/var/lib/polypbase"))],
        )
        kwargs = run.call_args.kwargs
        self.assertEqual((kwargs["user"], kwargs["group"]), (999, 999))
        self.assertEqual(kwargs["extra_groups"], [])
        self.assertEqual(kwargs["timeout"], 30)

    def test_lock_path_is_root_owned_and_outside_the_web_tree(self):
        self.assertEqual(broker.LOCK_FILE.as_posix(), "/var/lib/polypbase/deploy.lock")
        self.assertEqual(broker.LOCK_OWNER_UID, 0)


@unittest.skipUnless(os.name == "posix", "flock needs POSIX")
class LockTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.lock = Path(self.temporary.name) / "deploy.lock"
        self.lock.write_bytes(b"")
        # Real flock on a local file; only root ownership is simulated.
        for name, value in (
            ("require_path", Mock()),
            ("web_account_can_write", Mock(return_value=False)),
            ("LOCK_OWNER_UID", os.getuid()),
        ):
            mock = patch.object(broker, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def test_free_lock_is_held(self):
        descriptor = broker.acquire_lock(self.lock)
        self.addCleanup(os.close, descriptor)
        import fcntl

        # A deploy opening the same file now fails, as deploy_release.sh would.
        other = os.open(self.lock, os.O_RDONLY)
        self.addCleanup(os.close, other)
        with self.assertRaises(OSError):
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_held_lock_refuses(self):
        import fcntl

        holder = os.open(self.lock, os.O_RDONLY)
        self.addCleanup(os.close, holder)
        fcntl.flock(holder, fcntl.LOCK_EX)
        with self.assertRaisesRegex(broker.BrokerError, "already running"):
            broker.acquire_lock(self.lock)

    def test_missing_symlink_directory_or_foreign_owner_refused(self):
        with self.assertRaisesRegex(broker.BrokerError, "missing or unsafe"):
            broker.acquire_lock(self.lock.with_name("absent.lock"))
        link = self.lock.with_name("link.lock")
        link.symlink_to(self.lock)
        with self.assertRaises(broker.BrokerError):
            broker.acquire_lock(link)
        directory = self.lock.with_name("dir.lock")
        directory.mkdir()
        with self.assertRaises(broker.BrokerError):
            broker.acquire_lock(directory)
        with patch.object(broker, "LOCK_OWNER_UID", os.getuid() + 1):
            with self.assertRaisesRegex(broker.BrokerError, "owned by root"):
                broker.acquire_lock(self.lock)

    def test_inode_swapped_while_locking_refused(self):
        import fcntl

        real_flock = fcntl.flock
        replacement = self.lock.with_name("replacement.lock")
        replacement.write_bytes(b"")

        def flock_then_swap(descriptor, operation):
            real_flock(descriptor, operation)
            os.replace(replacement, self.lock)

        with patch.object(fcntl, "flock", side_effect=flock_then_swap):
            with self.assertRaisesRegex(broker.BrokerError, "replaced while locking"):
                broker.acquire_lock(self.lock)

    def test_lock_removed_while_locking_refused(self):
        import fcntl

        real_flock = fcntl.flock

        def flock_then_remove(descriptor, operation):
            real_flock(descriptor, operation)
            self.lock.unlink()

        with patch.object(fcntl, "flock", side_effect=flock_then_remove):
            with self.assertRaisesRegex(broker.BrokerError, "replaced while locking"):
                broker.acquire_lock(self.lock)


class RunAsMigratorTests(unittest.TestCase):
    def test_identity_umask_and_session_of_every_child(self):
        process = Mock()
        process.stdout = io.StringIO("first\nsecond\n")
        process.wait.return_value = 0
        with patch.object(broker.subprocess, "Popen", return_value=process) as popen:
            status, lines = broker.run_as_migrator(
                ["/bin/true"],
                cwd="/",
                env={"PATH": "/usr/bin:/bin"},
                identity=(1100, 1101),
                output=broker.Output(),
                timeout=5,
                capture=True,
            )
        self.assertEqual((status, lines), (0, ["first", "second"]))
        kwargs = popen.call_args.kwargs
        self.assertEqual(kwargs["user"], 1100)
        self.assertEqual(kwargs["group"], 1101)
        self.assertEqual(kwargs["extra_groups"], [])
        self.assertEqual(kwargs["umask"], 0o077)
        self.assertTrue(kwargs["start_new_session"])
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        process.wait.assert_called_once_with(timeout=5)

    def test_every_call_site_has_a_time_limit(self):
        calls = {}

        def fake(command, **kwargs):
            calls[" ".join(command[-2:])] = kwargs["timeout"]
            if "has_schema_privilege" in command[-1]:
                return (0, [])
            return (0, ["box1902_migrator|box1902_owner|f|f"])

        source = Path("/var/lib/polypbase/migration-broker/releases/x/source")
        with patch.object(broker, "run_as_migrator", side_effect=fake):
            broker.require_database_identity(CONFIG["database"], {}, (1, 1), None)
            broker.migration_plan(source, {}, (1, 1), None)
            broker.pending(source, {}, (1, 1), None)
            broker.require_backup_authority(CONFIG["database"], {}, (1, 1), None)
        self.assertEqual(
            sorted(calls.values()),
            sorted(
                [
                    broker.PSQL_TIMEOUT_SECONDS,
                    broker.DJANGO_READ_TIMEOUT_SECONDS,
                    broker.DJANGO_READ_TIMEOUT_SECONDS,
                    broker.PSQL_TIMEOUT_SECONDS,
                ]
            ),
        )
        self.assertEqual(broker.MIGRATE_TIMEOUT_SECONDS, 3600)
        self.assertLess(
            broker.DJANGO_READ_TIMEOUT_SECONDS, broker.MIGRATE_TIMEOUT_SECONDS
        )
        self.assertLess(broker.PSQL_TIMEOUT_SECONDS, broker.MIGRATE_TIMEOUT_SECONDS)

    @unittest.skipUnless(os.name == "posix", "process groups need POSIX")
    def test_expired_child_is_killed_and_reported(self):
        real_popen = subprocess.Popen

        def own_identity(command, **kwargs):
            for key in ("user", "group", "extra_groups"):
                kwargs.pop(key)
            return real_popen(command, **kwargs)

        marker = Path(tempfile.mkdtemp()) / "still-running"
        self.addCleanup(shutil.rmtree, marker.parent)
        child = (
            "import pathlib, sys, time; print('started', flush=True); time.sleep(5); "
            f"pathlib.Path({str(marker)!r}).write_text('alive')"
        )
        started = time.monotonic()
        with patch.object(broker.subprocess, "Popen", side_effect=own_identity):
            with self.assertRaisesRegex(
                broker.BrokerError, "exceeded 1 seconds and was killed"
            ):
                broker.run_as_migrator(
                    [sys.executable, "-c", child],
                    cwd="/",
                    env=dict(os.environ),
                    identity=(os.getuid(), os.getgid()),
                    output=broker.Output(),
                    timeout=1,
                    capture=True,
                )
        self.assertLess(time.monotonic() - started, 5)
        time.sleep(5)
        self.assertFalse(marker.exists())


class DatabaseIdentityTests(unittest.TestCase):
    def check(self, lines, status=0):
        with patch.object(
            broker, "run_as_migrator", return_value=(status, lines)
        ) as run:
            broker.require_database_identity(CONFIG["database"], {}, (1, 1), None)
        return run

    def test_login_and_owner_both_non_superuser_accepted(self):
        run = self.check(["box1902_migrator|box1902_owner|f|f"])
        sql = run.call_args.args[0][-1]
        self.assertIn("session_user", sql)
        self.assertIn("c.rolname = current_user", sql)
        self.assertIn("-w", run.call_args.args[0])

    def test_superuser_or_other_identity_refused(self):
        for lines, status in (
            (["box1902_migrator|box1902_owner|t|f"], 0),
            (["box1902_migrator|box1902_owner|f|t"], 0),
            (["box1902_migrator|box1902_owner|f"], 0),
            (["box1902_migrator|box1902_migrator|f|f"], 0),
            (["polypbase|box1902_owner|f|f"], 0),
            ([], 2),
        ):
            with self.subTest(lines=lines), self.assertRaises(broker.BrokerError):
                self.check(lines, status)


class BackupAuthorityTests(unittest.TestCase):
    """The read-only preflight that mirrors the deployment backup inventory."""

    def check(self, lines, status=0):
        with patch.object(
            broker, "run_as_migrator", return_value=(status, lines)
        ) as run:
            broker.require_backup_authority(CONFIG["database"], {}, (1, 1), None)
        return run

    def test_complete_authority_is_silent_and_reads_the_backup_role(self):
        run = self.check([])
        argv = run.call_args.args[0]
        sql = argv[-1]
        self.assertIn("has_schema_privilege", sql)
        self.assertIn(broker.BACKUP_ROLE, sql)
        self.assertIn("nspname !~ '^pg_'", sql)
        self.assertIn("-w", argv)
        self.assertEqual(run.call_args.kwargs["timeout"], broker.PSQL_TIMEOUT_SECONDS)

    def test_unreadable_schema_names_it_and_the_fix(self):
        with self.assertRaises(broker.BrokerError) as caught:
            self.check(["polypbase_extensions"])
        message = str(caught.exception)
        self.assertIn("polypbase_extensions", message)
        self.assertIn(
            f"GRANT USAGE ON SCHEMA polypbase_extensions TO {broker.BACKUP_ROLE}",
            message,
        )

    def test_several_unreadable_schemas_are_all_named(self):
        with self.assertRaises(broker.BrokerError) as caught:
            self.check(["polypbase_extensions", "later_schema"])
        message = str(caught.exception)
        self.assertIn("polypbase_extensions", message)
        self.assertIn("later_schema", message)

    def test_an_unsafe_schema_name_is_quoted_in_the_fix(self):
        with self.assertRaises(broker.BrokerError) as caught:
            self.check(["Odd Schema"])
        self.assertIn(
            'GRANT USAGE ON SCHEMA "Odd Schema" TO box1902_backup',
            str(caught.exception),
        )

    def test_quote_ident_only_leaves_plain_identifiers_bare(self):
        self.assertEqual(
            broker.quote_ident("polypbase_extensions"), "polypbase_extensions"
        )
        self.assertEqual(broker.quote_ident("Odd"), '"Odd"')
        self.assertEqual(broker.quote_ident("Odd Schema"), '"Odd Schema"')
        self.assertEqual(broker.quote_ident('a"b'), '"a""b"')
        self.assertEqual(broker.quote_ident("1st"), '"1st"')

    def test_a_preflight_that_cannot_run_is_refused(self):
        with self.assertRaisesRegex(broker.BrokerError, "preflight could not run"):
            self.check([], status=1)


class OriginMainTests(unittest.TestCase):
    """Real Git on a local fixture standing in for the root-owned mirror."""

    @classmethod
    def setUpClass(cls):
        git = shutil.which("git")
        if not git:
            raise unittest.SkipTest("Git is unavailable")
        cls.git = git

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        work = Path(self.temporary.name) / "work"
        work.mkdir()

        def run(*args):
            return subprocess.run(
                [self.git, "-C", str(work), *args],
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()

        run("init", "--quiet", "--initial-branch=main")
        run("config", "user.email", "fixture@example.invalid")
        run("config", "user.name", "Fixture")
        run("commit", "--quiet", "--allow-empty", "-m", "first")
        self.first = run("rev-parse", "HEAD")
        run("commit", "--quiet", "--allow-empty", "-m", "second")
        self.main = run("rev-parse", "HEAD")
        run("checkout", "--quiet", "-b", "side", self.first)
        run("commit", "--quiet", "--allow-empty", "-m", "side")
        self.side = run("rev-parse", "HEAD")
        run("update-ref", "refs/remotes/origin/main", self.main)
        self.mirror = work / ".git"
        env = dict(broker.SAFE_ENV)
        if os.name == "nt":
            env["SYSTEMROOT"] = os.environ.get("SYSTEMROOT", "")
        for name, value in (("GIT", self.git), ("SAFE_ENV", env)):
            mock = patch.object(broker, name, value)
            mock.start()
            self.addCleanup(mock.stop)

    def test_origin_main_head_accepted(self):
        broker.require_on_origin_main(self.mirror, self.main)

    def test_ancestor_of_origin_main_refused(self):
        with self.assertRaisesRegex(broker.BrokerError, "does not match"):
            broker.require_on_origin_main(self.mirror, self.first)

    def test_commit_not_on_origin_main_refused(self):
        with self.assertRaisesRegex(broker.BrokerError, "does not match"):
            broker.require_on_origin_main(self.mirror, self.side)

    def test_unknown_commit_refused(self):
        with self.assertRaisesRegex(broker.BrokerError, "does not match"):
            broker.require_on_origin_main(self.mirror, "e" * 40)

    def test_missing_origin_main_refused(self):
        subprocess.run(
            [
                self.git,
                f"--git-dir={self.mirror}",
                "update-ref",
                "-d",
                "refs/remotes/origin/main",
            ],
            check=True,
        )
        with self.assertRaisesRegex(broker.BrokerError, "does not match"):
            broker.require_on_origin_main(self.mirror, self.main)


class CiTests(unittest.TestCase):
    slug = "owner/repo"

    def fixture(self, run=None, jobs=None, total=None):
        run_object = {
            "id": 42,
            "head_sha": TARGET,
            "head_branch": "main",
            "event": "push",
            "path": ".github/workflows/ci.yml",
            "status": "completed",
            "conclusion": "success",
            "repository": {"full_name": self.slug},
            "head_repository": {"full_name": self.slug},
        }
        run_object.update(run or {})
        if jobs is None:
            jobs = [
                {
                    "name": name,
                    "head_sha": TARGET,
                    "status": "completed",
                    "conclusion": "success",
                }
                for name in ("Frontend checks", "Backend checks")
            ]
        responses = {
            "runs": {"workflow_runs": [run_object]},
            "jobs": {
                "total_count": len(jobs) if total is None else total,
                "jobs": jobs,
            },
        }
        self.urls = []

        def fetch(url):
            self.urls.append(url)
            if "/jobs?" in url:
                return responses["jobs"]
            return responses["runs"]

        self.responses = responses
        return fetch

    def test_verified_ci_accepted(self):
        self.assertEqual(
            broker.require_verified_ci(self.slug, TARGET, fetch=self.fixture()), 42
        )
        self.assertEqual(
            self.urls[0],
            f"https://api.github.com/repos/{self.slug}/actions/runs?head_sha={TARGET}&event=push&branch=main&per_page=100",
        )
        self.assertEqual(
            self.urls[1],
            f"https://api.github.com/repos/{self.slug}/actions/runs/42/jobs?filter=latest&per_page=100",
        )

    def test_unverified_ci_refused(self):
        job = {"head_sha": TARGET, "status": "completed", "conclusion": "success"}
        cases = {
            "failed run": dict(run={"conclusion": "failure"}),
            "incomplete run": dict(run={"status": "in_progress", "conclusion": None}),
            "wrong commit": dict(run={"head_sha": "c" * 40}),
            "wrong branch": dict(run={"head_branch": "feature"}),
            "pull request": dict(run={"event": "pull_request"}),
            "other workflow": dict(run={"path": ".github/workflows/other.yml"}),
            "fork": dict(run={"head_repository": {"full_name": "fork/repo"}}),
            "missing frontend": dict(jobs=[dict(job, name="Backend checks")]),
            "missing backend": dict(jobs=[dict(job, name="Frontend checks")]),
            "skipped job": dict(
                jobs=[
                    dict(job, name="Frontend checks"),
                    dict(job, name="Backend checks", conclusion="skipped"),
                ]
            ),
            "truncated jobs": dict(total=150),
        }
        for name, kwargs in cases.items():
            with self.subTest(name), self.assertRaises(broker.BrokerError):
                broker.require_verified_ci(
                    self.slug, TARGET, fetch=self.fixture(**kwargs)
                )

        fetch = self.fixture()
        self.responses["runs"]["workflow_runs"] *= 2
        with self.assertRaisesRegex(broker.BrokerError, "found 2"):
            broker.require_verified_ci(self.slug, TARGET, fetch=fetch)
        fetch = self.fixture()
        self.responses["runs"]["workflow_runs"] = []
        with self.assertRaisesRegex(broker.BrokerError, "found 0"):
            broker.require_verified_ci(self.slug, TARGET, fetch=fetch)

    def test_unavailable_or_malformed_api_refused(self):
        for error in (OSError("network down"), ValueError("not JSON"), KeyError("id")):
            with (
                self.subTest(error=error),
                self.assertRaisesRegex(broker.BrokerError, "unavailable or malformed"),
            ):
                broker.require_verified_ci(
                    self.slug, TARGET, fetch=Mock(side_effect=error)
                )


class UvCacheTests(unittest.TestCase):
    """The uv cache directory is part of the one-time install, checked early."""

    def check(self, side_effect):
        with patch.object(broker, "require_path", side_effect=side_effect) as guard:
            try:
                result = broker.require_uv_cache()
            except broker.BrokerError as error:
                return None, str(error), guard
        return result, None, guard

    @staticmethod
    def info(mode):
        return types.SimpleNamespace(st_mode=stat.S_IFDIR | mode, st_uid=0)

    def test_root_owned_0700_cache_accepted(self):
        result, error, guard = self.check(lambda path, **kwargs: self.info(0o700))
        self.assertIsNone(error)
        self.assertEqual(result.st_mode, stat.S_IFDIR | 0o700)
        self.assertEqual(
            [call.args[0] for call in guard.call_args_list],
            [broker.UV_CACHE.parent, broker.UV_CACHE],
        )
        for call in guard.call_args_list:
            self.assertEqual(call.kwargs, {"directory": True})

    def test_missing_cache_names_the_path_and_the_install_command(self):
        def missing(path, **kwargs):
            if path == broker.UV_CACHE:
                raise FileNotFoundError(path)
            return self.info(0o700)

        _, error, _ = self.check(missing)
        self.assertIsNotNone(error)
        self.assertIn(str(broker.UV_CACHE), error)
        self.assertIn(f"install -d -o root -g root -m 0700 {broker.UV_CACHE}", error)

    def test_missing_parent_names_the_parent_and_its_install_command(self):
        _, error, _ = self.check(FileNotFoundError(broker.UV_CACHE.parent))
        self.assertIsNotNone(error)
        self.assertIn(str(broker.UV_CACHE.parent), error)
        self.assertIn(
            f"install -d -o root -g root -m 0700 {broker.UV_CACHE.parent}", error
        )

    def test_unsafe_cache_names_the_path_and_the_fix(self):
        def unsafe(path, **kwargs):
            raise broker.BrokerError(f"unsafe trusted path {path}")

        _, error, _ = self.check(unsafe)
        self.assertIsNotNone(error)
        self.assertIn(str(broker.UV_CACHE.parent), error)
        self.assertIn("install -d -o root -g root -m 0700", error)

    def test_wrong_mode_names_the_path_and_the_chmod_fix(self):
        for mode in (0o755, 0o750, 0o777):
            with self.subTest(parent_mode=oct(mode)):
                _, error, _ = self.check(lambda path, **kwargs: self.info(mode))
                self.assertIsNotNone(error)
                self.assertIn(str(broker.UV_CACHE.parent), error)
                self.assertIn("chmod 0700", error)
                self.assertIn("chown root:root", error)
        for mode in (0o755, 0o750, 0o777):
            with self.subTest(cache_mode=oct(mode)):

                def wrong_cache(path, **kwargs):
                    return self.info(0o700 if path == broker.UV_CACHE.parent else mode)

                _, error, _ = self.check(wrong_cache)
                self.assertIsNotNone(error)
                self.assertIn(str(broker.UV_CACHE), error)
                self.assertIn("chmod 0700", error)


class StageTests(unittest.TestCase):
    """Staging exports from the root-owned mirror and installs wheels only."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.release = Path(self.temporary.name) / "release"
        self.release.mkdir()
        self.mirror = Path("/var/lib/polypbase/migration-broker/repo.git")
        self.calls = []
        self.with_env_file = False
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.guard = stack.enter_context(patch.object(broker, "require_path"))
        archive = Mock()
        archive.wait.return_value = 0

        def popen(argv, **kwargs):
            self.calls.append(("spawn", argv, kwargs))
            return archive

        def run_child(command, **kwargs):
            self.calls.append(("run", command, kwargs))
            source = self.release / "source"
            if command[0] == broker.TAR:
                (source / "backend").mkdir()
                if self.with_env_file:
                    (source / "backend/.env").write_text("fixture", encoding="utf-8")
            else:
                (source / ".venv/bin").mkdir(parents=True)
                (source / ".venv/bin/python").write_text("", encoding="utf-8")
            return types.SimpleNamespace(returncode=0)

        stack.enter_context(patch.object(broker, "spawn", side_effect=popen))
        stack.enter_context(patch.object(broker, "run_child", side_effect=run_child))

    def test_exports_from_mirror_and_installs_locked_wheels(self):
        self.guard.reset_mock()
        source = broker.stage_release(
            self.mirror, TARGET, self.release, "/usr/local/bin/uv"
        )
        self.assertEqual(source, self.release / "source")
        (_, git, _), (_, tar, _), (_, uv, uv_kwargs) = self.calls
        self.assertEqual(git[0], broker.GIT)
        self.assertIn(f"--git-dir={self.mirror}", git)
        self.assertEqual(git[-3:], ["archive", "--format=tar", TARGET])
        self.assertIn("--no-same-owner", tar)
        self.assertEqual(
            uv, ["/usr/local/bin/uv", "sync", "--frozen", "--no-build", "--no-editable"]
        )
        self.assertEqual(uv_kwargs["cwd"], source)
        self.guard.assert_any_call(broker.UV_CACHE, directory=True)
        self.assertEqual(uv_kwargs["env"]["UV_PYTHON_DOWNLOADS"], "never")
        self.assertEqual(uv_kwargs["env"]["UV_PYTHON"], broker.SYSTEM_PYTHON)
        for _, argv, kwargs in self.calls:
            for value in [
                *argv,
                str(kwargs.get("cwd", "")),
                *kwargs.get("env", {}).values(),
            ]:
                self.assertNotIn("/srv/polypbase", str(value))

    def test_env_file_in_the_staged_tree_refused_before_dependencies(self):
        self.with_env_file = True
        with self.assertRaisesRegex(broker.BrokerError, "backend/.env"):
            broker.stage_release(self.mirror, TARGET, self.release, "/usr/local/bin/uv")
        self.assertEqual([call[1][0] for call in self.calls], [broker.GIT, broker.TAR])


class BackupTests(unittest.TestCase):
    def take(self, stdout, returncode=0, waits=None, alive=False):
        backup = types.SimpleNamespace(pw_uid=1200, pw_gid=1200)
        process = Mock()
        process.stdout = io.StringIO(stdout)
        if waits is None:
            process.wait.return_value = returncode
        else:
            process.wait.side_effect = waits
        process.poll.return_value = None if alive else returncode
        with ExitStack() as stack:
            stack.enter_context(
                patch.dict(
                    sys.modules,
                    {"pwd": types.SimpleNamespace(getpwnam=lambda name: backup)},
                )
            )
            stack.enter_context(patch.object(broker, "require_path"))
            spawn = stack.enter_context(
                patch.object(broker, "spawn", return_value=process)
            )
            result = broker.take_backup(TARGET, broker.Output())
        self.assertEqual(spawn.call_args.args[0], [str(broker.BACKUP_BROKER), TARGET])
        kwargs = spawn.call_args.kwargs
        self.assertEqual(
            (kwargs["user"], kwargs["group"], kwargs["extra_groups"]), (1200, 1200, [])
        )
        self.assertEqual(kwargs["env"], broker.SAFE_ENV)
        # The backup child is protected: it is never signaled on an interrupt.
        self.assertTrue(kwargs["protected"])
        return result

    def test_backup_ok_path_returned(self):
        with redirect_stdout(io.StringIO()):
            path, interrupt = self.take(f"BACKUP_OK {BACKUP}\n")
        self.assertEqual(path, BACKUP)
        self.assertIsNone(interrupt)

    def test_interrupt_during_backup_waits_and_returns_the_path(self):
        interruption = broker.Interrupted("signal SIGINT")
        with redirect_stdout(io.StringIO()):
            path, interrupt = self.take(
                f"BACKUP_OK {BACKUP}\n", waits=[interruption, 0]
            )
        self.assertEqual(path, BACKUP)
        self.assertIs(interrupt, interruption)

    def test_backup_timeout_reports_a_possible_incomplete_dump(self):
        with redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(broker.BrokerError, "dump may be incomplete"):
                self.take(
                    "",
                    waits=[subprocess.TimeoutExpired(cmd="backup", timeout=1)],
                    alive=True,
                )

    def test_backup_failures_refused(self):
        other = BACKUP.replace(TARGET[:8], "ffffffff")
        for name, (stdout, status) in {
            "broker error": ("", 1),
            "nonzero despite line": (f"BACKUP_OK {BACKUP}\n", 1),
            "other commit": (f"BACKUP_OK {other}\n", 0),
            "other directory": (
                f"BACKUP_OK /tmp/pre-{TARGET[:8]}-20261201T101500Z.dump\n",
                0,
            ),
            "nightly": (
                "BACKUP_OK /var/lib/polypbase/deployment-backups/nightly-20261201T101500Z.dump\n",
                0,
            ),
        }.items():
            with (
                self.subTest(name),
                redirect_stdout(io.StringIO()),
                self.assertRaises(broker.BrokerError),
            ):
                self.take(stdout, status)
        # An interrupt while the backup fails still reports the backup failure.
        with (
            redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(broker.BrokerError, "BACKUP_OK"),
        ):
            self.take("", waits=[broker.Interrupted("signal SIGHUP"), 1])


class ConfirmTests(unittest.TestCase):
    def ask(self, typed):
        with (
            patch.object(broker.select, "select", return_value=([None], [], [])),
            redirect_stdout(io.StringIO()) as out,
        ):
            broker.confirm(TARGET, broker.Output(), stream=io.StringIO(typed))
        return out.getvalue()

    def test_exact_phrase_accepted_and_reminder_shown(self):
        shown = self.ask(f"apply {TARGET[:8]}\n")
        self.assertIn(f'MIGRATION_CONFIRM type exactly "apply {TARGET[:8]}"', shown)
        for criterion in (
            "deletes or rewrites existing rows",
            "drops a column or table",
            "changes PostgreSQL roles, grants or ownership",
            "not compatible with the code running between migrate and deploy",
            "holds long locks on large tables",
            "normal deploy",
        ):
            self.assertIn(criterion, shown)
        self.assertLess(shown.index("large tables"), shown.index("MIGRATION_CONFIRM"))
        self.ask(f"apply {TARGET[:8]}\r\n")

    def test_anything_else_refused(self):
        for typed in (
            "",
            "\n",
            "y\n",
            "yes\n",
            f"apply {TARGET}\n",
            f"Apply {TARGET[:8]}\n",
            f" apply {TARGET[:8]}\n",
            f"apply {TARGET[:7]}\n",
        ):
            with self.subTest(typed=typed), self.assertRaises(broker.BrokerError):
                self.ask(typed)

    def test_timeout_refused(self):
        with (
            patch.object(broker.select, "select", return_value=([], [], [])),
            redirect_stdout(io.StringIO()),
        ):
            with self.assertRaises(broker.BrokerError):
                broker.confirm(
                    TARGET, broker.Output(), stream=io.StringIO(f"apply {TARGET[:8]}\n")
                )

    def test_eof_without_any_line_refused(self):
        # A client with no usable stdin (for example plink -batch) gives the
        # broker EOF: select reports readable, readline returns "".
        stream = io.StringIO("")
        with (
            patch.object(broker.select, "select", return_value=([stream], [], [])),
            redirect_stdout(io.StringIO()),
        ):
            with self.assertRaisesRegex(
                broker.BrokerError, "confirmation did not match"
            ):
                broker.confirm(TARGET, broker.Output(), stream=stream)


class FlowFixture(unittest.TestCase):
    """run() with every boundary recorded; shared by the flow test classes."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.state_dir = Path(self.temporary.name)
        self.events = []
        self.pending = [True, False]
        self.plans = [list(PLAN), list(PLAN)]
        self.typed = f"apply {TARGET[:8]}\n"
        self.migrate_status = 0
        self.migrate_timeout = None
        stack = ExitStack()
        self.addCleanup(stack.close)

        def record(name, result=None, error=None):
            def call(*args, **kwargs):
                self.events.append(name)
                if error is not None and name in self.failures:
                    raise broker.BrokerError(self.failures[name])
                return result() if callable(result) else result

            return call

        self.failures = {}
        boundaries = {
            "require_path": None,
            "load_config": lambda: CONFIG,
            "isolated_accounts": lambda: (1100, 1100),
            "require_uv_cache": None,
            "acquire_lock": lambda: 9,
            "update_mirror": None,
            "require_on_origin_main": None,
            "require_verified_ci": lambda: 42,
            "stage_release": lambda: self.state_dir / "source",
            "require_database_identity": None,
            "migration_plan": lambda: self.plans.pop(0),
            "pending": lambda: self.pending.pop(0),
            "take_backup": lambda: (BACKUP, None),
            "require_backup_authority": None,
        }
        for name, result in boundaries.items():
            stack.enter_context(
                patch.object(broker, name, side_effect=record(name, result, error=True))
            )
        stack.enter_context(
            patch.object(
                broker.shutil,
                "disk_usage",
                return_value=types.SimpleNamespace(free=2 << 30),
            )
        )
        stack.enter_context(
            patch.object(broker.select, "select", return_value=([None], [], []))
        )
        if not hasattr(os, "O_NOFOLLOW"):
            # Windows development only; the broker runs on Linux.
            stack.enter_context(patch.object(broker.os, "O_NOFOLLOW", 0, create=True))

        def run_as_migrator(command, **kwargs):
            self.events.append("migrate " + " ".join(command[-2:]))
            self.migrate_timeout = kwargs["timeout"]
            if self.migrate_status == "timeout":
                raise broker.BrokerError("python exceeded 3600 seconds and was killed")
            return self.migrate_status, []

        stack.enter_context(
            patch.object(broker, "run_as_migrator", side_effect=run_as_migrator)
        )

    def run_broker(self, mode):
        # Release names have one-second resolution; subtests rerun within a second.
        shutil.rmtree(self.state_dir / "releases", ignore_errors=True)
        state = broker.State(mode, TARGET)
        output = broker.Output()
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            try:
                status = broker.run(
                    state,
                    output,
                    state_dir=self.state_dir,
                    stdin=io.StringIO(self.typed),
                )
            except broker.BrokerError as error:
                broker.report_failure(state, output, str(error))
                status = 1
            finally:
                if output.log is not None:
                    output.log.close()
        return status, state, stdout.getvalue(), stderr.getvalue()

    def applied(self):
        return [event for event in self.events if event.startswith("migrate ")]

    def run_broker_raw(self, mode):
        """Like run_broker, but returns the raised exception as the last item."""
        shutil.rmtree(self.state_dir / "releases", ignore_errors=True)
        state = broker.State(mode, TARGET)
        output = broker.Output()
        stdout, stderr = io.StringIO(), io.StringIO()
        error = None
        with redirect_stdout(stdout), redirect_stderr(stderr):
            try:
                broker.run(
                    state,
                    output,
                    state_dir=self.state_dir,
                    stdin=io.StringIO(self.typed),
                )
            except BaseException as caught:
                error = caught
        return state, output, stdout.getvalue(), stderr.getvalue(), error


class FlowTests(FlowFixture):
    """run() with every boundary recorded; asserts what never happens."""

    def test_apply_order(self):
        status, state, stdout, _ = self.run_broker("apply")
        self.assertEqual(status, 0)
        self.assertEqual(state.schema, "migrated")
        order = [e for e in self.events if e not in ("require_path",)]
        self.assertEqual(
            order,
            [
                "load_config",
                "isolated_accounts",
                "require_uv_cache",
                "acquire_lock",
                "update_mirror",
                "require_on_origin_main",
                "require_verified_ci",
                "stage_release",
                "require_database_identity",
                "migration_plan",
                "pending",
                "take_backup",
                "migration_plan",
                "migrate migrate --noinput",
                "pending",
                "require_backup_authority",
            ],
        )
        self.assertIn(f"MIGRATION_OK commit={TARGET} backup={BACKUP}", stdout)
        log = (state.release / "migration.log").read_text(encoding="utf-8")
        self.assertIn("MIGRATION_OK", log)
        self.assertEqual(
            (state.release / "migrate-plan.txt").read_text(encoding="utf-8"),
            "\n".join(PLAN) + "\n",
        )

    def test_plan_mode_changes_nothing(self):
        status, state, stdout, _ = self.run_broker("plan")
        self.assertEqual(status, 0)
        self.assertIn(f"MIGRATION_PLAN_OK commit={TARGET}", stdout)
        self.assertNotIn("take_backup", self.events)
        self.assertEqual(self.applied(), [])
        self.assertNotIn("MIGRATION_CONFIRM", stdout)
        self.assertEqual(state.schema, "unchanged")

    def test_nothing_pending_stops_before_confirmation_and_backup(self):
        self.pending = [False]
        self.plans = [["Planned operations:", "  No planned migration operations."]]
        status, _, stdout, _ = self.run_broker("apply")
        self.assertEqual(status, 0)
        self.assertIn(f"MIGRATION_NOTHING_PENDING commit={TARGET}", stdout)
        self.assertNotIn("take_backup", self.events)
        self.assertEqual(self.applied(), [])

    def test_confirmation_mismatch_means_no_backup_and_no_migration(self):
        for typed in ("yes\n", ""):
            with self.subTest(typed=typed):
                self.events.clear()
                self.pending, self.plans = [True, False], [list(PLAN), list(PLAN)]
                self.typed = typed
                status, state, _, stderr = self.run_broker("apply")
                self.assertEqual(status, 1)
                self.assertIn(
                    "MIGRATION_ERROR step=confirmation schema=unchanged", stderr
                )
                self.assertNotIn("take_backup", self.events)
                self.assertEqual(self.applied(), [])

    def test_backup_failure_means_no_migration(self):
        self.failures["take_backup"] = (
            "the backup broker did not return the expected BACKUP_OK path"
        )
        status, state, _, stderr = self.run_broker("apply")
        self.assertEqual(status, 1)
        self.assertIn("MIGRATION_ERROR step=backup schema=unchanged", stderr)
        self.assertEqual(self.applied(), [])
        self.assertNotIn("restore", stderr)

    def test_refusals_before_staging(self):
        for boundary, step in (
            ("require_uv_cache", "uv cache"),
            ("acquire_lock", "lock"),
            ("require_on_origin_main", "origin/main"),
            ("require_verified_ci", "GitHub CI"),
        ):
            with self.subTest(boundary):
                self.events.clear()
                self.failures = {boundary: "fixture refusal"}
                status, _, _, stderr = self.run_broker("apply")
                self.assertEqual(status, 1)
                self.assertIn(
                    f"MIGRATION_ERROR step={step} schema=unchanged message=fixture refusal",
                    stderr,
                )
                for later in ("stage_release", "migration_plan", "take_backup"):
                    self.assertNotIn(later, self.events)
                self.assertEqual(self.applied(), [])

    def test_lock_held_stops_before_any_fetch(self):
        self.failures = {
            "acquire_lock": "another deployment or migration is already running"
        }
        self.run_broker("apply")
        self.assertEqual(self.events[-1], "acquire_lock")
        self.assertNotIn("update_mirror", self.events)

    def test_check_and_plan_disagreeing_refused(self):
        for pending, plan in (
            ([True], ["Planned operations:", "  No planned migration operations."]),
            ([False], list(PLAN)),
        ):
            with self.subTest(pending=pending):
                self.events.clear()
                self.pending, self.plans = list(pending), [plan]
                status, _, _, stderr = self.run_broker("apply")
                self.assertEqual(status, 1)
                self.assertIn("MIGRATION_ERROR step=plan schema=unchanged", stderr)
                self.assertNotIn("take_backup", self.events)
                self.assertEqual(self.applied(), [])

    def test_plan_changed_after_backup_means_no_migration(self):
        self.plans = [list(PLAN), PLAN + ["fixture.0003_other"]]
        status, _, _, stderr = self.run_broker("apply")
        self.assertEqual(status, 1)
        self.assertIn("MIGRATION_ERROR step=plan recheck schema=unchanged", stderr)
        self.assertIn(f"MIGRATION_BACKUP {BACKUP}", stderr)
        self.assertEqual(self.applied(), [])

    def test_migrate_failure_reports_backup_and_manual_restore(self):
        self.migrate_status = 1
        status, state, _, stderr = self.run_broker("apply")
        self.assertEqual(status, 1)
        self.assertEqual(state.schema, "unknown")
        self.assertIn(
            "MIGRATION_ERROR step=apply schema=unknown message=migrate failed", stderr
        )
        self.assertIn(f"MIGRATION_BACKUP {BACKUP}", stderr)
        self.assertIn("Nothing was restored automatically", stderr)
        self.assertIn("manual restore steps", stderr)

    def test_migrate_timeout_reports_schema_unknown_and_backup(self):
        self.migrate_status = "timeout"
        status, state, _, stderr = self.run_broker("apply")
        self.assertEqual(status, 1)
        self.assertEqual(self.migrate_timeout, broker.MIGRATE_TIMEOUT_SECONDS)
        self.assertIn(
            "MIGRATION_ERROR step=apply schema=unknown message=python exceeded", stderr
        )
        self.assertIn(f"MIGRATION_BACKUP {BACKUP}", stderr)
        self.assertIn("manual restore steps", stderr)

    def test_timeout_before_migrate_reports_schema_unchanged(self):
        for boundary, step in (
            ("require_database_identity", "database identity"),
            ("migration_plan", "plan"),
            ("pending", "plan"),
        ):
            with self.subTest(boundary):
                self.events.clear()
                self.pending, self.plans = [True, False], [list(PLAN), list(PLAN)]
                self.failures = {boundary: "psql exceeded 60 seconds and was killed"}
                status, _, _, stderr = self.run_broker("apply")
                self.assertEqual(status, 1)
                self.assertIn(f"MIGRATION_ERROR step={step} schema=unchanged", stderr)
                self.assertNotIn("take_backup", self.events)
                self.assertEqual(self.applied(), [])

    def test_existing_release_directory_refused_and_left_alone(self):
        moment = broker.datetime.datetime(
            2026, 12, 1, 10, 15, tzinfo=broker.datetime.UTC
        )
        existing = self.state_dir / "releases" / f"20261201T101500Z-{TARGET[:8]}"
        clock = types.SimpleNamespace(
            datetime=types.SimpleNamespace(now=lambda tz: moment),
            UTC=broker.datetime.UTC,
        )
        state = broker.State("apply", TARGET)
        output = broker.Output()
        with patch.object(broker, "datetime", clock), redirect_stdout(io.StringIO()):
            (existing / "source").mkdir(parents=True)
            with self.assertRaisesRegex(broker.BrokerError, "already exists"):
                broker.run(state, output, state_dir=self.state_dir)
        self.assertIsNone(state.release)
        broker.remove_staged_source(state)
        self.assertTrue((existing / "source").is_dir())
        self.assertNotIn("update_mirror", self.events)

    def test_still_pending_after_migrate_is_an_error(self):
        self.pending = [True, True]
        status, _, _, stderr = self.run_broker("apply")
        self.assertEqual(status, 1)
        self.assertIn("MIGRATION_ERROR step=check schema=unknown", stderr)

    def test_unreadable_backup_schema_stops_before_the_deploy(self):
        self.failures["require_backup_authority"] = (
            "the deployment backup cannot read every schema, so the next backup "
            "would refuse: polypbase_extensions. One-time fix as the cluster "
            "administrator: GRANT USAGE ON SCHEMA polypbase_extensions "
            "TO box1902_backup"
        )
        status, state, stdout, stderr = self.run_broker("apply")
        self.assertEqual(status, 1)
        self.assertEqual(state.schema, "migrated")
        self.assertIn("MIGRATION_ERROR step=backup authority schema=migrated", stderr)
        self.assertIn(
            "GRANT USAGE ON SCHEMA polypbase_extensions TO box1902_backup", stderr
        )
        self.assertIn("Every planned migration is applied", stderr)
        self.assertIn("run the normal deploy", stderr)
        # A configuration stop is not a partial migration: never suggest a restore.
        self.assertNotIn("restore", stderr)
        self.assertNotIn("Do not deploy", stderr)
        self.assertNotIn("MIGRATION_OK", stdout)
        self.assertNotIn("Next: run the normal deploy", stdout)

    def test_plan_checks_backup_authority_before_reporting_ok(self):
        status, _, stdout, _ = self.run_broker("plan")
        self.assertEqual(status, 0)
        self.assertIn("require_backup_authority", self.events)
        self.assertIn(f"MIGRATION_PLAN_OK commit={TARGET}", stdout)

    def test_staged_source_removed_and_log_kept(self):
        _, state, _, _ = self.run_broker("plan")
        (state.release / "source/.venv").mkdir(parents=True)
        broker.remove_staged_source(state)
        self.assertFalse((state.release / "source").exists())
        self.assertTrue((state.release / "migration.log").exists())


class BrokenStream:
    """A terminal whose fd is gone (SSH disconnect): every write fails."""

    def write(self, text):
        raise BrokenPipeError(32, "Broken pipe")

    def flush(self):
        raise BrokenPipeError(32, "Broken pipe")


class InterruptBeforeMigrateTests(FlowFixture):
    """An interruption before migrate refuses cleanly and keeps the order."""

    def report(self, state, output, error):
        stream = io.StringIO()
        with redirect_stderr(stream):
            broker.report_failure(state, output, str(error))
        if output.log is not None:
            output.log.close()
        return stream.getvalue()

    def test_interrupt_during_confirmation_refuses_before_backup(self):
        with patch.object(
            broker, "confirm", side_effect=broker.Interrupted("signal SIGHUP")
        ):
            state, output, _, _, error = self.run_broker_raw("apply")
        self.assertIsInstance(error, broker.Interrupted)
        self.assertNotIn("take_backup", self.events)
        self.assertEqual(self.applied(), [])
        self.assertEqual(state.step, "confirmation")
        self.assertEqual(state.schema, "unchanged")
        self.assertIsNone(state.backup)
        text = self.report(state, output, error)
        self.assertIn("MIGRATION_ERROR step=confirmation schema=unchanged", text)
        self.assertNotIn("MIGRATION_BACKUP", text)

    def test_interrupt_after_backup_prints_the_backup_path(self):
        with patch.object(
            broker,
            "migration_plan",
            side_effect=[list(PLAN), broker.Interrupted("signal SIGTERM")],
        ):
            state, output, _, _, error = self.run_broker_raw("apply")
        self.assertIsInstance(error, broker.Interrupted)
        self.assertEqual(state.backup, BACKUP)
        self.assertEqual(self.applied(), [])
        self.assertEqual(state.schema, "unchanged")
        text = self.report(state, output, "interrupted (signal SIGTERM)")
        self.assertIn("MIGRATION_ERROR step=plan recheck schema=unchanged", text)
        self.assertIn(f"MIGRATION_BACKUP {BACKUP}", text)


class OutputTerminalTests(unittest.TestCase):
    def test_line_survives_a_dead_terminal_and_stays_in_the_log(self):
        with tempfile.TemporaryDirectory() as directory:
            log_path = Path(directory) / "migration.log"
            output = broker.Output()
            with patch.object(broker.os, "O_NOFOLLOW", 0, create=True):
                output.open_log(log_path)
            with (
                patch.object(sys, "stdout", BrokenStream()),
                patch.object(sys, "stderr", BrokenStream()),
                patch.object(broker, "silence_terminal") as silence,
            ):
                output.line("MIGRATION_ERROR step=apply schema=unknown", error=True)
            silence.assert_called_once()
            output.log.close()
            log = log_path.read_text(encoding="utf-8")
        self.assertIn("MIGRATION_ERROR step=apply schema=unknown", log)


class MainInterruptTests(unittest.TestCase):
    """main() turns an interruption into MIGRATION_ERROR and exit code 1."""

    def run_main(self, error):
        fake_stderr = io.StringIO()
        fake_sys = types.SimpleNamespace(
            flags=types.SimpleNamespace(isolated=True),
            stdin=io.StringIO(""),
            stdout=io.StringIO(),
            stderr=fake_stderr,
        )
        cwd = os.getcwd()
        umask = os.umask(0o077)
        os.umask(umask)
        try:
            with (
                patch.object(broker, "sys", fake_sys),
                patch.object(broker.os, "geteuid", return_value=0, create=True),
                patch.object(broker.os, "getuid", return_value=0, create=True),
                patch.object(broker, "run", side_effect=error),
                patch.dict(os.environ, {}, clear=True),
            ):
                status = broker.main(["apply", TARGET])
        finally:
            os.chdir(cwd)
        return status, fake_stderr.getvalue()

    def test_interrupt_exits_nonzero_and_reports(self):
        for error in (broker.Interrupted("signal SIGTERM"), KeyboardInterrupt()):
            with self.subTest(error=type(error).__name__):
                status, report = self.run_main(error)
                self.assertEqual(status, 1)
                self.assertIn("MIGRATION_ERROR", report)
                self.assertIn("interrupted", report)


@unittest.skipUnless(os.name == "posix", "process groups need POSIX")
class ShutdownTests(unittest.TestCase):
    def test_shutdown_stops_children_before_releasing_the_lock(self):
        import fcntl

        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / "deploy.lock"
            lock.write_bytes(b"")
            descriptor = os.open(lock, os.O_RDONLY)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = broker.State("apply", TARGET)
            state.lock = descriptor
            child = broker.spawn([sys.executable, "-c", "import time; time.sleep(60)"])
            self.assertEqual(broker._live_children, [child])
            order = []
            real_stop = broker.stop_children

            def stop_then_check_lock():
                real_stop()
                order.append("stopped")
                other = os.open(lock, os.O_RDONLY)
                try:
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    order.append("lock-released-too-early")
                except OSError:
                    order.append("lock-still-held")
                finally:
                    os.close(other)

            with patch.object(
                broker, "stop_children", side_effect=stop_then_check_lock
            ):
                broker.shutdown(state)
            self.assertEqual(order, ["stopped", "lock-still-held"])
            self.assertIsNotNone(child.poll())
            self.assertEqual(broker._live_children, [])
            self.assertIsNone(state.lock)
            # Now the lock is free:
            other = os.open(lock, os.O_RDONLY)
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            os.close(other)


@unittest.skipUnless(os.name == "posix", "signals, process groups and flock need POSIX")
class MigrateSignalTests(unittest.TestCase):
    """A fake long-running migrate child, interrupted by a real signal."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.state_dir = Path(self.temporary.name)
        self.lock = self.state_dir / "deploy.lock"
        self.lock.write_bytes(b"")
        self.processes = []
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(broker, "require_path"))
        stack.enter_context(
            patch.object(broker, "web_account_can_write", return_value=False)
        )
        stack.enter_context(patch.object(broker, "LOCK_OWNER_UID", os.getuid()))
        stack.enter_context(patch.object(broker, "load_config", return_value=CONFIG))
        stack.enter_context(
            patch.object(
                broker, "isolated_accounts", return_value=(os.getuid(), os.getgid())
            )
        )
        stack.enter_context(patch.object(broker, "require_uv_cache"))
        stack.enter_context(
            patch.object(
                broker.shutil,
                "disk_usage",
                return_value=types.SimpleNamespace(free=2 << 30),
            )
        )
        stack.enter_context(patch.object(broker, "update_mirror"))
        stack.enter_context(patch.object(broker, "require_on_origin_main"))
        stack.enter_context(
            patch.object(broker, "require_verified_ci", return_value=42)
        )
        source = self.state_dir / "source"
        source.mkdir()
        stack.enter_context(patch.object(broker, "stage_release", return_value=source))
        stack.enter_context(patch.object(broker, "require_database_identity"))
        stack.enter_context(
            patch.object(broker, "migration_plan", return_value=list(PLAN))
        )
        self.pending_mock = stack.enter_context(
            patch.object(broker, "pending", return_value=True)
        )
        self.backup_mock = stack.enter_context(
            patch.object(broker, "take_backup", return_value=(BACKUP, None))
        )
        stack.enter_context(patch.object(broker, "confirm"))
        self.previous = broker.install_signal_handlers()
        self.addCleanup(broker.restore_signal_handlers, self.previous)

    def fake_spawn(self, sig):
        real_spawn = broker.spawn

        def spawn_wrapper(command, **kwargs):
            for key in ("user", "group", "extra_groups", "umask"):
                kwargs.pop(key, None)
            signal_on_wait = list(command[-2:]) == ["migrate", "--noinput"]
            if signal_on_wait:
                command = [sys.executable, "-c", "import time; time.sleep(60)"]
            process = real_spawn(command, **kwargs)
            self.processes.append(process)
            if signal_on_wait:
                real_wait = process.wait

                def wait_then_signal(timeout=None):
                    # The signal is delivered exactly while the broker waits
                    # for the migrate child, like Ctrl-C through plink -t.
                    os.kill(os.getpid(), sig)
                    return real_wait(timeout=timeout)

                process.wait = wait_then_signal
            return process

        return spawn_wrapper

    def run_apply(self, sig, pending_results=None, broken_terminal=False):
        if pending_results is not None:
            self.pending_mock.side_effect = pending_results
        shutil.rmtree(self.state_dir / "releases", ignore_errors=True)
        stack = ExitStack()
        stack.enter_context(
            patch.object(broker, "spawn", side_effect=self.fake_spawn(sig))
        )
        if broken_terminal:
            stack.enter_context(patch.object(sys, "stdout", BrokenStream()))
            stack.enter_context(patch.object(sys, "stderr", BrokenStream()))
            stack.enter_context(patch.object(broker, "silence_terminal"))
        else:
            stack.enter_context(redirect_stdout(io.StringIO()))
            stack.enter_context(redirect_stderr(io.StringIO()))
        with stack:
            state = broker.State("apply", TARGET)
            output = broker.Output()
            error = None
            try:
                broker.run(state, output, state_dir=self.state_dir, lock_path=self.lock)
            except broker.BrokerError as caught:
                error = caught
            if error is not None:
                broker.report_failure(state, output, str(error))
            log = ""
            if state.release is not None:
                log = (state.release / "migration.log").read_text(encoding="utf-8")
            if output.log is not None:
                output.log.close()
        return state, error, log

    def check_signal(
        self,
        sig,
        pending_results=None,
        expected_schema="unknown",
        broken_terminal=False,
    ):
        import fcntl

        state, error, log = self.run_apply(sig, pending_results, broken_terminal)
        # The run refused with the interruption (main turns this into exit 1):
        self.assertIsNotNone(error)
        self.assertIn("interrupted during migrate", str(error))
        self.assertIn(f"signal {signal.Signals(sig).name}", str(error))
        # The child process group was stopped and reaped:
        child = self.processes[-1]
        self.assertIsNotNone(child.poll())
        with self.assertRaises(ProcessLookupError):
            os.killpg(child.pid, 0)
        self.assertEqual(broker._live_children, [])
        # The read-only check refined the schema state:
        self.assertEqual(state.schema, expected_schema)
        self.assertEqual(state.backup, BACKUP)
        self.backup_mock.assert_called_once()
        # The deploy lock was still held after the child was reaped; it is
        # released only when the lock descriptor is closed (in shutdown()).
        other = os.open(self.lock, os.O_RDONLY)
        try:
            with self.assertRaises(OSError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(other)
        os.close(state.lock)
        state.lock = None
        other = os.open(self.lock, os.O_RDONLY)
        fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(other, fcntl.LOCK_UN)
        os.close(other)
        # The report has the backup path and the schema state; the full
        # outcome is in the release log even when the terminal is gone.
        self.assertIn("MIGRATION_START", log)
        self.assertIn(f"MIGRATION_ERROR step=apply schema={expected_schema}", log)
        self.assertIn(f"MIGRATION_BACKUP {BACKUP}", log)
        self.assertIn("Nothing was restored automatically", log)

    def test_sigint_during_migrate(self):
        self.check_signal(signal.SIGINT)

    def test_sigterm_during_migrate(self):
        self.check_signal(signal.SIGTERM)

    def test_sighup_during_migrate(self):
        self.check_signal(signal.SIGHUP)

    def test_interrupted_migrate_with_nothing_pending_reports_migrated(self):
        self.check_signal(
            signal.SIGINT, pending_results=[True, False], expected_schema="migrated"
        )

    def test_stdout_closed_during_migrate(self):
        self.check_signal(signal.SIGINT, broken_terminal=True)


@unittest.skipUnless(os.name == "posix", "signals, process groups and flock need POSIX")
class RepeatedSignalTests(unittest.TestCase):
    """A second real signal during stop_children() must not skip the cleanup."""

    @staticmethod
    def kill_leftover(child):
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            child.wait(timeout=5)
        except Exception:
            pass
        broker.forget(child)

    def test_second_signal_during_cleanup_still_reaps_before_lock_release(self):
        import fcntl

        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / "deploy.lock"
            lock.write_bytes(b"")
            descriptor = os.open(lock, os.O_RDONLY)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # A child that ignores SIGTERM, so the cleanup needs the grace + SIGKILL.
            child = broker.spawn(
                [
                    sys.executable,
                    "-c",
                    "import signal, time; "
                    "signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(60)",
                ]
            )
            self.addCleanup(self.kill_leftover, child)
            previous = broker.install_signal_handlers()
            self.addCleanup(broker.restore_signal_handlers, previous)
            # A second real signal arrives while stop_children waits out the grace.
            timer = threading.Timer(1.0, lambda: os.kill(os.getpid(), signal.SIGINT))
            timer.start()
            try:
                broker.stop_children(grace=2)
            except BaseException:
                pass  # on the old code the second signal interrupts the cleanup
            timer.join()
            # The child must be reaped even though it ignored SIGTERM:
            self.assertIsNotNone(child.poll())
            with self.assertRaises(ProcessLookupError):
                os.killpg(child.pid, 0)
            self.assertEqual(broker._live_children, [])
            # The lock is released only after that, in shutdown():
            state = broker.State("apply", TARGET)
            state.lock = descriptor
            other = os.open(lock, os.O_RDONLY)
            try:
                with self.assertRaises(OSError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.close(other)
            broker.shutdown(state)
            other = os.open(lock, os.O_RDONLY)
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(other, fcntl.LOCK_UN)
            os.close(other)


@unittest.skipUnless(os.name == "posix", "signals, process groups and flock need POSIX")
class BackupInterruptTests(unittest.TestCase):
    """An interrupt during the backup step never signals the backup child."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.state_dir = Path(self.temporary.name)
        self.lock = self.state_dir / "deploy.lock"
        self.lock.write_bytes(b"")
        self.marker = self.state_dir / "signaled"
        self.processes = []
        stack = ExitStack()
        self.addCleanup(stack.close)
        stack.enter_context(patch.object(broker, "require_path"))
        stack.enter_context(
            patch.dict(
                sys.modules,
                {
                    "pwd": types.SimpleNamespace(
                        getpwnam=lambda name: types.SimpleNamespace(
                            pw_uid=1200, pw_gid=1200
                        )
                    )
                },
            )
        )
        stack.enter_context(
            patch.object(broker, "web_account_can_write", return_value=False)
        )
        stack.enter_context(patch.object(broker, "LOCK_OWNER_UID", os.getuid()))
        stack.enter_context(patch.object(broker, "load_config", return_value=CONFIG))
        stack.enter_context(
            patch.object(
                broker, "isolated_accounts", return_value=(os.getuid(), os.getgid())
            )
        )
        stack.enter_context(patch.object(broker, "require_uv_cache"))
        stack.enter_context(
            patch.object(
                broker.shutil,
                "disk_usage",
                return_value=types.SimpleNamespace(free=2 << 30),
            )
        )
        stack.enter_context(patch.object(broker, "update_mirror"))
        stack.enter_context(patch.object(broker, "require_on_origin_main"))
        stack.enter_context(
            patch.object(broker, "require_verified_ci", return_value=42)
        )
        source = self.state_dir / "source"
        source.mkdir()
        stack.enter_context(patch.object(broker, "stage_release", return_value=source))
        stack.enter_context(patch.object(broker, "require_database_identity"))
        stack.enter_context(
            patch.object(broker, "migration_plan", return_value=list(PLAN))
        )
        stack.enter_context(patch.object(broker, "pending", return_value=True))
        stack.enter_context(patch.object(broker, "confirm"))
        # Proves migrate never starts:
        self.migrate_mock = stack.enter_context(patch.object(broker, "run_as_migrator"))
        self.previous = broker.install_signal_handlers()
        self.addCleanup(broker.restore_signal_handlers, self.previous)

    def fake_spawn(self):
        real_spawn = broker.spawn
        marker = str(self.marker)
        backup = str(broker.BACKUP_BROKER)
        # A fake backup broker: records any SIGTERM, finishes after 1.5 s with
        # the BACKUP_OK line.
        child_script = (
            "import signal, time;"
            f"signal.signal(signal.SIGTERM, lambda *a: open({marker!r}, 'w').write('x'));"
            "time.sleep(1.5);"
            f"print('BACKUP_OK {BACKUP}');"
        )

        def spawn_wrapper(command, **kwargs):
            for key in ("user", "group", "extra_groups", "umask"):
                kwargs.pop(key, None)
            signal_on_wait = command[0] == backup
            if signal_on_wait:
                command = [sys.executable, "-c", child_script]
            process = real_spawn(command, **kwargs)
            self.processes.append(process)
            if signal_on_wait:
                real_wait = process.wait
                fired = {"done": False}

                def wait_then_signal(timeout=None):
                    # One real SIGINT, delivered exactly while the broker
                    # waits for the backup child.
                    if not fired["done"]:
                        fired["done"] = True
                        os.kill(os.getpid(), signal.SIGINT)
                    return real_wait(timeout=timeout)

                process.wait = wait_then_signal
            return process

        return spawn_wrapper

    def test_interrupt_during_backup_does_not_signal_it_and_never_migrates(self):
        import fcntl

        shutil.rmtree(self.state_dir / "releases", ignore_errors=True)
        with patch.object(broker, "spawn", side_effect=self.fake_spawn()):
            state = broker.State("apply", TARGET)
            output = broker.Output()
            error = None
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                try:
                    broker.run(
                        state, output, state_dir=self.state_dir, lock_path=self.lock
                    )
                except (broker.Interrupted, broker.BrokerError) as caught:
                    error = caught
                if error is not None:
                    broker.report_failure(state, output, str(error))
            log = ""
            if state.release is not None:
                log = (state.release / "migration.log").read_text(encoding="utf-8")
            if output.log is not None:
                output.log.close()
        # The run refused before migrate, reporting the backup path:
        self.assertIsInstance(error, broker.Interrupted)
        self.assertEqual(state.step, "backup")
        self.assertEqual(state.backup, BACKUP)
        self.migrate_mock.assert_not_called()
        self.assertIn("MIGRATION_ERROR step=backup schema=unchanged", log)
        self.assertIn(f"MIGRATION_BACKUP {BACKUP}", log)
        # The backup child was never signaled, and was reaped after finishing:
        self.assertFalse(self.marker.exists())
        child = self.processes[-1]
        self.assertIsNotNone(child.poll())
        with self.assertRaises(ProcessLookupError):
            os.killpg(child.pid, 0)
        # The lock was held until the child was reaped; closed only afterwards:
        other = os.open(self.lock, os.O_RDONLY)
        try:
            with self.assertRaises(OSError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(other)
        os.close(state.lock)


@unittest.skipUnless(os.name == "posix", "signals, process groups and flock need POSIX")
class SpawnSignalWindowTests(unittest.TestCase):
    """A real signal inside the Popen-to-registration window must not untrack."""

    def test_signal_between_popen_and_registration_keeps_the_child_tracked(self):
        import fcntl

        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / "deploy.lock"
            lock.write_bytes(b"")
            descriptor = os.open(lock, os.O_RDONLY)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            state = broker.State("apply", TARGET)
            state.lock = descriptor
            previous = broker.install_signal_handlers()
            self.addCleanup(broker.restore_signal_handlers, previous)
            real_popen = subprocess.Popen
            spawned = []

            def hooked_popen(*args, **kwargs):
                process = real_popen(*args, **kwargs)
                spawned.append(process)
                # A real signal inside the spawn window: after Popen returned,
                # before spawn() registers the child.
                os.kill(os.getpid(), signal.SIGINT)
                return process

            def kill_leftover():
                for process in spawned:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass
                    try:
                        process.wait(timeout=5)
                    except Exception:
                        pass
                    broker.forget(process)

            self.addCleanup(kill_leftover)
            with patch.object(broker.subprocess, "Popen", side_effect=hooked_popen):
                with self.assertRaises(broker.Interrupted):
                    broker.spawn([sys.executable, "-c", "import time; time.sleep(60)"])
            # The child is tracked even though the interrupt was raised:
            self.assertEqual(len(spawned), 1)
            self.assertIn(spawned[0], broker._live_children)
            # stop_children stops and reaps it:
            broker.stop_children(grace=2)
            self.assertIsNotNone(spawned[0].poll())
            with self.assertRaises(ProcessLookupError):
                os.killpg(spawned[0].pid, 0)
            self.assertEqual(broker._live_children, [])
            # The lock was held the whole time; shutdown() releases it only now:
            other = os.open(lock, os.O_RDONLY)
            try:
                with self.assertRaises(OSError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            finally:
                os.close(other)
            broker.shutdown(state)
            other = os.open(lock, os.O_RDONLY)
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            fcntl.flock(other, fcntl.LOCK_UN)
            os.close(other)


class MigratorEnvironmentTests(unittest.TestCase):
    def test_peer_socket_owner_role_and_no_password(self):
        env = broker.migrator_environment(CONFIG["database"])
        self.assertEqual(env["POSTGRES_USER"], "box1902_migrator")
        self.assertEqual(env["POSTGRES_HOST"], "/var/run/postgresql")
        self.assertEqual(env["PGOPTIONS"], "-c role=box1902_owner")
        self.assertEqual(env["PYTHON_DOTENV_DISABLED"], "1")
        for key in env:
            self.assertNotIn("PASS", key.upper())
        self.assertNotEqual(
            env["DJANGO_SECRET_KEY"],
            broker.migrator_environment(CONFIG["database"])["DJANGO_SECRET_KEY"],
        )

    def test_django_runs_from_the_staged_tree(self):
        source = Path("/var/lib/polypbase/migration-broker/releases/x/source")
        argv = broker.django(source, "migrate", "--plan")
        self.assertEqual(argv[0], str(source / ".venv/bin/python"))
        self.assertEqual(argv[4], str(source / "backend/manage.py"))
        self.assertIn("-E", argv)


class StaticTests(unittest.TestCase):
    """Repository-level guarantees that must survive later edits."""

    @classmethod
    def setUpClass(cls):
        cls.source = BROKER_PATH.read_text(encoding="utf-8")
        cls.snippets = {
            path.name: path.read_text(encoding="utf-8") for path in SNIPPETS.iterdir()
        }

    def test_no_password_variable_anywhere(self):
        forbidden = re.compile(
            r"POSTGRES_PASSWORD|PGPASSWORD|PGPASSFILE|passfile|\"PASSWORD\"|getpass"
        )
        self.assertIsNone(forbidden.search(self.source))
        for name, text in self.snippets.items():
            with self.subTest(name):
                self.assertIsNone(forbidden.search(text))
        rules = [
            line
            for line in self.snippets["pg_hba.conf"].splitlines()
            if not line.startswith("#")
        ]
        for method in ("md5", "scram", "password", "trust"):
            self.assertNotIn(method, " ".join(rules))

    def test_no_use_of_the_web_checkout(self):
        self.assertNotIn("/srv/polypbase", self.source)
        for word in ("load_dotenv", "POLYPBASE_APP_DIR", "app/.env"):
            self.assertNotIn(word, self.source)

    def test_absolute_tools_and_no_shell(self):
        for name in ("GIT", "TAR", "SYSTEM_PYTHON", "PSQL"):
            self.assertTrue(getattr(broker, name).startswith("/"), name)
        self.assertNotIn("shell=True", self.source)
        self.assertTrue(self.source.startswith("#!/usr/bin/python3 -I\n"))

    def test_sudoers_rule_is_narrow(self):
        rules = [
            line
            for line in self.snippets["sudoers"].splitlines()
            if line and not line.startswith("#")
        ]
        self.assertEqual(
            rules,
            [
                "OPERATOR ALL=(root) NOPASSWD: NOSETENV: /usr/local/libexec/polypbase-migration-broker "
                "^(plan|apply) [0-9a-f]{40}$"
            ],
        )

    def test_peer_mapping_is_narrow(self):
        hba = [
            line.split()
            for line in self.snippets["pg_hba.conf"].splitlines()
            if line and not line.startswith("#")
        ]
        self.assertEqual(
            hba,
            [
                [
                    "local",
                    "polypbase",
                    "box1902_migrator",
                    "peer",
                    "map=polypbase_migration",
                ]
            ],
        )
        ident = [
            line.split()
            for line in self.snippets["pg_ident.conf"].splitlines()
            if line and not line.startswith("#")
        ]
        self.assertEqual(
            ident, [["polypbase_migration", "polypbase_migrator", "box1902_migrator"]]
        )

    def test_example_configuration_is_valid(self):
        example = json.loads(self.snippets["migration-broker.json.example"])
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name) / "config.json"
        path.write_text(json.dumps(example), encoding="utf-8")
        with patch.object(broker, "require_path"):
            self.assertEqual(broker.load_config(path), example)

    def test_one_lock_file_for_every_consumer(self):
        expected = (
            f'LOCK_FILE="${{POLYPBASE_DEPLOY_LOCK:-{broker.LOCK_FILE.as_posix()}}}"'
        )
        for script in ("deploy_release.sh", "run_dedicated_migrations.sh"):
            with self.subTest(script):
                text = (ROOT / "deploy/scripts" / script).read_text(encoding="utf-8")
                self.assertIn(expected, text)
                # Opened read-only: never created or truncated by a script.
                self.assertIn('exec 9<"$LOCK_FILE"', text)
                self.assertNotIn('exec 9>"$LOCK_FILE"', text)

    def test_backup_broker_is_called_as_the_deploy_calls_it(self):
        deploy = (ROOT / "deploy/scripts/deploy_release.sh").read_text(encoding="utf-8")
        self.assertIn(broker.BACKUP_BROKER.as_posix(), deploy)
        self.assertIn("deployment-backups/pre-${SHORT_COMMIT}-", deploy)


if __name__ == "__main__":
    unittest.main()
