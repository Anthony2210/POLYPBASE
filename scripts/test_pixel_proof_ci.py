"""Offline tests for the GitHub Actions pixel proof runner and workflow guards."""

from __future__ import annotations

from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import patch

import pixel_proof_ci as pp


REPO_ROOT = Path(__file__).resolve().parents[1]
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "pixel-proof.yml"
CI_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "ci.yml"
MAIN_SHA = "a" * 40
BRANCH_SHA = "b" * 40


class TargetResolutionTests(unittest.TestCase):
    def test_resolves_same_repo_branch(self):
        def fake_git(*args, **_kwargs):
            if args[:2] == ("check-ref-format", "--branch"):
                return ""
            if args == (
                "ls-remote",
                "--exit-code",
                "origin",
                "refs/heads/refactor/css-foo",
            ):
                return f"{BRANCH_SHA}\trefs/heads/refactor/css-foo\n"
            if args == ("ls-remote", "--exit-code", "origin", "refs/heads/main"):
                return f"{MAIN_SHA}\trefs/heads/main\n"
            raise AssertionError(f"Unexpected git args: {args}")

        with patch.object(pp, "run_git", side_effect=fake_git):
            resolved = pp.resolve_target("refactor/css-foo", "Anthony2210/POLYPBASE")

        self.assertEqual(resolved.branch, "refactor/css-foo")
        self.assertEqual(resolved.branch_sha, BRANCH_SHA)
        self.assertEqual(resolved.main_sha, MAIN_SHA)
        self.assertEqual(resolved.pr_number, "")
        self.assertEqual(resolved.artifact_slug, f"refactor-css-foo-{BRANCH_SHA[:12]}")

    def test_resolves_same_repo_pr_number(self):
        def fake_git(*args, **_kwargs):
            if args[:2] == ("check-ref-format", "--branch"):
                return ""
            if args == (
                "ls-remote",
                "--exit-code",
                "origin",
                "refs/heads/refactor/css-bar",
            ):
                return f"{BRANCH_SHA}\trefs/heads/refactor/css-bar\n"
            if args == ("ls-remote", "--exit-code", "origin", "refs/heads/main"):
                return f"{MAIN_SHA}\trefs/heads/main\n"
            raise AssertionError(f"Unexpected git args: {args}")

        pr_payload = {
            "head": {
                "ref": "refactor/css-bar",
                "sha": BRANCH_SHA,
                "repo": {"full_name": "Anthony2210/POLYPBASE"},
            }
        }
        with (
            patch.object(pp, "fetch_pull_request", return_value=pr_payload),
            patch.object(pp, "run_git", side_effect=fake_git),
        ):
            resolved = pp.resolve_target("#259", "Anthony2210/POLYPBASE")

        self.assertEqual(resolved.branch, "refactor/css-bar")
        self.assertEqual(resolved.pr_number, "259")
        self.assertEqual(resolved.branch_sha, BRANCH_SHA)
        self.assertEqual(resolved.main_sha, MAIN_SHA)

    def test_rejects_fork_pr(self):
        pr_payload = {
            "head": {
                "ref": "refactor/css-fork",
                "sha": BRANCH_SHA,
                "repo": {"full_name": "someone-else/POLYPBASE"},
            }
        }
        with (
            patch.object(pp, "fetch_pull_request", return_value=pr_payload),
            self.assertRaisesRegex(ValueError, "same-repository"),
        ):
            pp.resolve_target("259", "Anthony2210/POLYPBASE")

    def test_rejects_unsafe_branch_names(self):
        for bad in (
            "",
            "   ",
            "--option",
            "refs/pull/1/head",
            "feat/a..b",
            "feat;echo",
            "feat$(id)",
            "feat name",
            "feat\nmain",
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                pp.validate_branch_name(bad)


class ReportAndSummaryTests(unittest.TestCase):
    def test_separates_print_cases_and_stages_diffs(self):
        ref = pp.analyze_report(
            {
                "counts": {
                    "1440-login": None,
                    "1440-qr-label-native-print": None,
                    "1440-label-sheet-print": None,
                },
                "failures": {},
                "missing": [],
            }
        )
        self.assertTrue(ref.is_clean)
        self.assertEqual(ref.total_cases, 3)
        self.assertEqual(ref.screen_cases, 1)
        self.assertEqual(ref.print_cases, 2)

        repeat = pp.analyze_report(
            {
                "counts": {
                    "1440-login": 0,
                    "1440-qr-label-native-print": 0,
                    "1440-label-sheet-print": 0,
                },
                "failures": {},
                "missing": [],
            },
            set(ref.counts),
        )
        self.assertTrue(repeat.is_clean)

        branch = pp.analyze_report(
            {
                "counts": {
                    "1440-login": 1,
                    "1440-qr-label-native-print": 0,
                    "1440-label-sheet-print": 5,
                },
                "failures": {},
                "missing": [],
            },
            set(ref.counts),
        )
        self.assertFalse(branch.is_clean)
        self.assertEqual(branch.screen_diffs, {"1440-login": 1})
        self.assertEqual(branch.print_diffs, {"1440-label-sheet-print": 5})

        summary = pp.render_summary(
            verdict="fail",
            reason="Branch differs.",
            branch="refactor/css-foo",
            pr_number="259",
            main_sha=MAIN_SHA,
            branch_sha=BRANCH_SHA,
            ref_analysis=ref,
            main_repeat=repeat,
            branch_analysis=branch,
            timings={
                "reference": pp.PhaseResult(0, 120.5, {"1440": 60.0}),
                "main_repeat": pp.PhaseResult(0, 118.0, {"1440": 59.0}),
                "branch": pp.PhaseResult(1, 119.0, {"1440": 59.5}),
            },
        )
        self.assertIn(MAIN_SHA, summary)
        self.assertIn(BRANCH_SHA, summary)
        self.assertIn("### Print cases (native and popup)", summary)
        self.assertIn("### Differing screen cases (branch vs `main`)", summary)
        self.assertIn("### Differing print cases (branch vs `main`)", summary)
        self.assertIn("`1440-login` | 1", summary)
        self.assertIn("`1440-label-sheet-print` | 5", summary)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            baseline_dir = root / "baseline"
            run_dir = root / "branch"
            artifact_dir = root / "artifacts"
            (run_dir / "diff").mkdir(parents=True)
            baseline_dir.mkdir()
            for name in ("1440-login.png", "1440-label-sheet-print.png"):
                (baseline_dir / name).write_bytes(b"ref")
                (run_dir / name).write_bytes(b"act")
                (run_dir / "diff" / name).write_bytes(b"dif")
            copied = pp.stage_diff_images(
                baseline_dir,
                run_dir,
                artifact_dir,
                "branch-head",
                list(branch.all_diffs),
            )
            self.assertEqual(copied, 6)
            self.assertTrue(
                (
                    artifact_dir
                    / "diffs"
                    / "branch-head"
                    / "1440-login"
                    / "reference.png"
                ).is_file()
            )
            self.assertTrue(
                (
                    artifact_dir / "diffs" / "branch-head" / "1440-login" / "actual.png"
                ).is_file()
            )
            self.assertTrue(
                (
                    artifact_dir / "diffs" / "branch-head" / "1440-login" / "diff.png"
                ).is_file()
            )

    def test_inconclusive_summary_does_not_blame_branch(self):
        ref = pp.analyze_report(
            {"counts": {"1440-login": None}, "failures": {}, "missing": []}
        )
        repeat = pp.analyze_report(
            {"counts": {"1440-login": 3}, "failures": {}, "missing": []},
            set(ref.counts),
        )
        summary = pp.render_summary(
            verdict="inconclusive",
            reason="`main` against itself was not 0.",
            branch="refactor/css-foo",
            pr_number="",
            main_sha=MAIN_SHA,
            branch_sha=BRANCH_SHA,
            ref_analysis=ref,
            main_repeat=repeat,
            branch_analysis=None,
            timings={
                "reference": pp.PhaseResult(0, 100.0, {}),
                "main_repeat": pp.PhaseResult(1, 100.0, {}),
                "branch": None,
            },
        )
        self.assertIn("INCONCLUSIVE — Not a branch failure", summary)
        self.assertIn("`1440-login` | 3", summary)


class WorkflowSecurityGuardsTests(unittest.TestCase):
    def setUp(self):
        self.workflow = WORKFLOW_PATH.read_text(encoding="utf-8")
        self.ci = CI_WORKFLOW_PATH.read_text(encoding="utf-8")

    def test_manual_dispatch_only_and_not_in_ci_ok(self):
        triggers = self.workflow.split("\non:\n", 1)[1].split("\npermissions:", 1)[0]
        self.assertIn("workflow_dispatch:", triggers)
        self.assertNotRegex(triggers, r"(?m)^ {2}push:")
        self.assertNotRegex(triggers, r"(?m)^ {2}pull_request:")
        self.assertNotRegex(triggers, r"(?m)^ {2}pull_request_target:")
        self.assertNotIn("pixel-proof", self.ci)

    def test_permissions_contents_read_only_and_no_secrets(self):
        permissions = self.workflow.split("\npermissions:\n", 1)[1].split("\njobs:", 1)[
            0
        ]
        self.assertEqual(permissions.strip(), "contents: read")
        self.assertNotIn("secrets.", self.workflow)
        self.assertNotIn("write", permissions)

    def test_all_actions_pinned_by_full_sha(self):
        uses_lines = re.findall(r"^\s*uses:\s*(.+)$", self.workflow, flags=re.MULTILINE)
        self.assertTrue(uses_lines)
        for line in uses_lines:
            ref = line.split("#", 1)[0].strip()
            self.assertRegex(
                ref,
                r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[0-9a-f]{40}$",
                f"Unpinned action reference: {ref}",
            )

    def test_inputs_never_interpolated_in_run_commands(self):
        for match in re.finditer(
            r"^\s*run:\s*(.*)$", self.workflow, flags=re.MULTILINE
        ):
            self.assertNotIn("${{ inputs.", match.group(1))
        self.assertNotRegex(self.workflow, r"run:\s*\|[\s\S]*?\$\{\{\s*inputs\.")

    def test_concurrency_per_branch_and_short_retention(self):
        self.assertIn(
            "group: pixel-proof-${{ needs.resolve.outputs.branch }}", self.workflow
        )
        retention = re.search(r"retention-days:\s*(\d+)", self.workflow)
        self.assertIsNotNone(retention)
        assert retention is not None
        self.assertLessEqual(int(retention.group(1)), 14)


if __name__ == "__main__":
    unittest.main()
