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


if __name__ == "__main__":
    unittest.main()
