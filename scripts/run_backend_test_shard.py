"""Run one shard of the backend test suite on a GitHub-hosted runner.

Label-free discovery assigns every discovered test module to exactly one
shard, so test packages added later are covered automatically: the cultures
app (about half of the suite) forms the "cultures" shard and every other
module forms the "rest" shard. Each shard keeps Django's --parallel 2,
which the suite's migration tests rely on for worker isolation.
"""

import argparse
import os
from pathlib import Path
import subprocess
import sys
import unittest
import unittest.loader

ROOT = Path(__file__).resolve().parents[1]
BACKEND = ROOT / "backend"
CULTURES_MODULE = "apps.cultures"
SETTINGS = "config.test_settings"
SHARDS = ("cultures", "rest")


def discover_test_modules():
    """Return the sorted test modules a label-free `manage.py test` would run."""
    os.environ["DJANGO_SETTINGS_MODULE"] = SETTINGS
    sys.path.insert(0, str(BACKEND))
    import django

    django.setup()
    from django.test.runner import DiscoverRunner

    previous = os.getcwd()
    os.chdir(BACKEND)
    try:
        suite = DiscoverRunner(interactive=False, verbosity=0).build_suite([])
    finally:
        os.chdir(previous)
    modules = set()
    failures = []

    def collect(tests):
        for test in tests:
            if isinstance(test, unittest.TestSuite):
                collect(test)
            elif isinstance(test, unittest.loader._FailedTest):
                # Discovery wraps a module that fails to import in a
                # placeholder whose own module is unittest.loader; without
                # this check the broken module would silently never run.
                failures.append(test.id())
            elif (
                type(test).__name__ == "ModuleSkipped"
                and type(test).__module__ == "unittest.loader"
            ):
                pass  # a module-level skip stays a legitimate skip
            else:
                modules.add(test.__class__.__module__)

    collect(suite)
    if failures:
        raise RuntimeError(
            "backend test discovery failed to import test modules: "
            + ", ".join(sorted(failures))
        )
    if not modules:
        raise RuntimeError("backend test discovery found no test modules")
    return sorted(modules)


def is_cultures(module):
    return module == CULTURES_MODULE or module.startswith(CULTURES_MODULE + ".")


def shard_modules(modules, shard):
    if shard not in SHARDS:
        raise ValueError(
            f"unknown shard {shard!r}; expected one of {', '.join(SHARDS)}"
        )
    selected = [
        module for module in modules if is_cultures(module) == (shard == "cultures")
    ]
    if not selected:
        raise RuntimeError(f"shard {shard!r} is empty")
    return selected


def run_shard(shard):
    labels = shard_modules(discover_test_modules(), shard)
    command = [
        sys.executable,
        "manage.py",
        "test",
        *labels,
        f"--settings={SETTINGS}",
        "--noinput",
        "--parallel",
        "2",
    ]
    return subprocess.run(command, cwd=BACKEND).returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("shard", choices=SHARDS)
    args = parser.parse_args()
    try:
        code = run_shard(args.shard)
    except RuntimeError as error:
        print(f"error: {error}", file=sys.stderr)
        raise SystemExit(1)
    raise SystemExit(code)


if __name__ == "__main__":
    main()
