"""Offline checks for the backend CI test shard runner."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

import run_backend_test_shard as shard


MODULES = [
    "apps.accounts.test_api",
    "apps.cultures.test_box_1902_harness",
    "apps.cultures.test_history_audit_lookup",
    "apps.sharing.test_disclosure_modes",
    "config.test_settings",
]


class ShardSplitTests(unittest.TestCase):
    def test_shards_partition_the_discovered_modules(self):
        cultures = shard.shard_modules(MODULES, "cultures")
        rest = shard.shard_modules(MODULES, "rest")
        self.assertEqual(sorted(cultures + rest), MODULES)
        self.assertEqual(set(cultures) & set(rest), set())
        self.assertEqual(
            cultures,
            [
                "apps.cultures.test_box_1902_harness",
                "apps.cultures.test_history_audit_lookup",
            ],
        )
        self.assertEqual(
            rest,
            [
                "apps.accounts.test_api",
                "apps.sharing.test_disclosure_modes",
                "config.test_settings",
            ],
        )

    def test_unknown_shard_is_rejected(self):
        with self.assertRaises(ValueError):
            shard.shard_modules(MODULES, "everything")

    def test_empty_shard_is_rejected(self):
        with self.assertRaises(RuntimeError):
            shard.shard_modules([], "cultures")


class RunShardTests(unittest.TestCase):
    def test_runs_manage_py_with_the_shard_labels_at_parallel_2(self):
        completed = type("Completed", (), {"returncode": 0})()
        with (
            patch.object(shard, "discover_test_modules", return_value=MODULES),
            patch.object(shard.subprocess, "run", return_value=completed) as run,
        ):
            self.assertEqual(shard.run_shard("rest"), 0)
        command = run.call_args.args[0]
        self.assertEqual(command[:3], [sys.executable, "manage.py", "test"])
        self.assertEqual(
            command[3:],
            [
                "apps.accounts.test_api",
                "apps.sharing.test_disclosure_modes",
                "config.test_settings",
                "--settings=config.test_settings",
                "--noinput",
                "--parallel",
                "2",
            ],
        )
        self.assertEqual(run.call_args.kwargs["cwd"], shard.BACKEND)

    def test_propagates_the_test_exit_code(self):
        completed = type("Completed", (), {"returncode": 1})()
        with (
            patch.object(shard, "discover_test_modules", return_value=MODULES),
            patch.object(shard.subprocess, "run", return_value=completed),
        ):
            self.assertEqual(shard.run_shard("cultures"), 1)


def make_test(module, method="test_ok"):
    test_class = type(
        "SampleTest",
        (unittest.TestCase,),
        {"__module__": module, method: lambda self: None},
    )
    return test_class(method)


def discover(suite):
    with (
        patch("django.setup"),
        patch("django.test.runner.DiscoverRunner.build_suite", return_value=suite),
        patch.dict("os.environ", {}, clear=False),
    ):
        return shard.discover_test_modules()


class DiscoveryTests(unittest.TestCase):
    def test_failed_import_makes_discovery_raise_naming_the_module(self):
        failed = unittest.loader._FailedTest(
            "apps.cultures.test_broken", ImportError("No module named 'broken'")
        )
        suite = unittest.TestSuite([make_test("apps.accounts.test_api"), failed])
        with self.assertRaises(RuntimeError) as caught:
            discover(suite)
        message = str(caught.exception)
        self.assertIn(failed.id(), message)
        self.assertIn("apps.cultures.test_broken", message)

    def test_module_skipped_is_a_legitimate_skip(self):
        skipped = unittest.loader._make_skipped_test(
            "apps.sharing.test_pg_only",
            unittest.SkipTest("needs PostgreSQL"),
            unittest.TestSuite,
        )
        suite = unittest.TestSuite([make_test("apps.accounts.test_api"), skipped])
        self.assertEqual(discover(suite), ["apps.accounts.test_api"])

    def test_normal_suite_returns_the_module_labels(self):
        suite = unittest.TestSuite(
            [
                make_test("config.test_settings"),
                make_test("apps.cultures.test_box_1902_harness"),
            ]
        )
        self.assertEqual(
            discover(suite),
            ["apps.cultures.test_box_1902_harness", "config.test_settings"],
        )


if __name__ == "__main__":
    unittest.main()
