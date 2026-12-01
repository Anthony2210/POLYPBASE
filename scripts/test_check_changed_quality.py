"""Targeted tests for the changed-source quality gate, without Git writes.

The unit tests below mock Git and the tools; the integration class builds a
disposable repository and runs real Git and ruff to prove the changed-lines
decisions end to end.
"""

import importlib.util
import io
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path, PurePosixPath
from unittest.mock import patch

from scripts import check_changed_quality as quality

BASE = "a" * 40
MECHANICAL_SHA = "c" * 40
REAL_SHA = "d" * 40


def record(name, *, mode=b"100644", status=b"M"):
    return b":100644 " + mode + b" aaaaaaa bbbbbbb " + status + b"\0" + name + b"\0"


def ruff_item(path, row, code="F401", message="`os` imported but unused"):
    return {
        "code": code,
        "message": message,
        "filename": path,
        "location": {"row": row, "column": 8},
    }


def biome_item(path, line, category="lint/correctness/noUnusedVariables"):
    return {
        "category": category,
        "message": "This variable x is unused.",
        "location": {"path": path, "start": {"line": line, "column": 7}},
    }


def biome_payload(items, *, not_printed=0):
    return {"summary": {"diagnosticsNotPrinted": not_printed}, "diagnostics": items}


def tool_result(payload, code=1):
    return subprocess.CompletedProcess(
        [], code, stdout=json.dumps(payload).encode(), stderr=b""
    )


def run_gate(python, frontend, changed, results):
    """run_checks with mocked tools; returns (exit code, output, run mock)."""
    with (
        patch.object(quality.subprocess, "run") as run,
        patch.object(quality, "detect_line_ending", return_value="lf"),
        redirect_stdout(io.StringIO()) as output,
    ):
        run.side_effect = results
        code = quality.run_checks(Path.cwd(), python, frontend, changed)
    return code, output.getvalue(), run


class SelectionTests(unittest.TestCase):
    def test_git_diff_compares_the_pr_base_to_head_without_deletions(self):
        with patch.object(quality.subprocess, "run") as run:
            run.return_value.stdout = b""
            self.assertEqual(quality.git_changes(Path.cwd(), BASE), b"")
        command = run.call_args.args[0]
        self.assertIn("-z", command)
        self.assertIn("--no-renames", command)
        self.assertIn("--diff-filter=AMT", command)
        self.assertEqual(command[-3:], [f"{BASE}^{{commit}}", "HEAD", "--"])

    def test_only_regular_destination_sources_are_selected(self):
        raw_diff = b"".join(
            [
                record(b"scripts/with spaces.py", status=b"A", mode=b"100755"),
                record(b"frontend/scripts/helper.py"),
                record(b"frontend/src/component\nname.tsx"),
                record(b"frontend/src/styles/base.css"),
                record(b"frontend/index.html"),
                record(b"frontend/scripts/-renamed.mjs", status=b"A"),
                record(b"backend/gone.py", status=b"D", mode=b"000000"),
                record(b"backend/link.py", status=b"T", mode=b"120000"),
                record(b"frontend/submodule.ts", mode=b"160000"),
                record(b"frontend/dist/out.js"),
                record(b"frontend/node_modules/pkg/index.js"),
                record(b"backend/template.html"),
                record(b"frontend/biome.json"),
                record(b"docs/guide.md"),
                record(b"frontend"),
            ]
        )
        python, frontend = quality.source_paths(raw_diff)
        self.assertEqual(
            [path.as_posix() for path in python],
            ["frontend/scripts/helper.py", "scripts/with spaces.py"],
        )
        self.assertEqual(
            [path.as_posix() for path in frontend],
            [
                "frontend/index.html",
                "frontend/scripts/-renamed.mjs",
                "frontend/src/component\nname.tsx",
                "frontend/src/styles/base.css",
            ],
        )


class ChangedLinesTests(unittest.TestCase):
    """Per-file changed-line computation, with Git mocked out."""

    def test_diff_lines_reports_new_files_and_added_ranges(self):
        diff = (
            b"diff --git a/new.py b/new.py\n"
            b"new file mode 100644\n"
            b"--- /dev/null\n"
            b"+++ b/new.py\n"
            b"@@ -0,0 +1,3 @@\n"
            b"+import os\n"
            b"+\n"
            b"+x = 1\n"
        )
        with patch.object(quality, "git_output", return_value=diff):
            is_new, added = quality.diff_lines(
                Path.cwd(), BASE, PurePosixPath("new.py")
            )
        self.assertTrue(is_new)
        self.assertEqual(added, {1, 2, 3})

    def test_diff_lines_parses_hunk_counts_and_ignores_deletions(self):
        diff = (
            b"diff --git a/mod.py b/mod.py\n"
            b"@@ -1,2 +1,2 @@\n"
            b"+one\n"
            b"+two\n"
            b"@@ -4,1 +4,3 @@ context\n"
            b"@@ -8,3 +9,0 @@\n"
            b"-gone\n"
        )
        with patch.object(quality, "git_output", return_value=diff):
            is_new, added = quality.diff_lines(
                Path.cwd(), BASE, PurePosixPath("mod.py")
            )
        self.assertFalse(is_new)
        self.assertEqual(added, {1, 2, 4, 5, 6})

    def test_diff_lines_rejects_a_path_the_diff_did_not_report(self):
        with patch.object(quality, "git_output", return_value=b""):
            with self.assertRaises(ValueError):
                quality.diff_lines(Path.cwd(), BASE, PurePosixPath("gone.py"))

    def test_diff_lines_counts_a_binary_file_as_fully_changed(self):
        diff = (
            b"diff --git a/bin.py b/bin.py\n"
            b"new file mode 100644\n"
            b"index 0000000..f1ada71\n"
            b"Binary files /dev/null and b/bin.py differ\n"
        )

        def fake_git_output(root, command, env=None):
            if "diff" in command:
                return diff
            return b"x = 1\ny = 2\nz = 3\n"  # HEAD blob: 3 lines

        with patch.object(quality, "git_output", side_effect=fake_git_output):
            is_new, added = quality.diff_lines(
                Path.cwd(), BASE, PurePosixPath("bin.py")
            )
        self.assertTrue(is_new)
        self.assertEqual(added, {1, 2, 3})

    def test_blame_lines_maps_each_line_to_its_last_commit(self):
        porcelain = (
            b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 3 1 2\n"
            b"author Dev Check\n"
            b"author-time 1\n"
            b"summary base\n"
            b"filename mod.py\n"
            b"\tfirst\n"
            b"\tsecond\n"
            b"dddddddddddddddddddddddddddddddddddddddd 2 3 1\n"
            b"author Dev Check\n"
            b"summary real change\n"
            b"filename mod.py\n"
            b"\tthird\n"
            b"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 1 4\n"
            b"\tfourth\n"
        )

        def fake_git_output(root, command, env=None):
            if "blame" in command:
                return porcelain
            return b"first\nsecond\nthird\nfourth\n"  # HEAD blob: 4 lines

        with patch.object(quality, "git_output", side_effect=fake_git_output):
            blamed = quality.blame_lines(Path.cwd(), PurePosixPath("mod.py"), set())
        self.assertEqual(
            blamed,
            {1: "a" * 40, 2: "a" * 40, 3: "d" * 40, 4: "b" * 40},
        )

    def test_blame_lines_fails_closed_when_output_does_not_cover_the_file(self):
        porcelain = (
            b"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 2\n"
            b"author Dev Check\n"
            b"summary base\n"
            b"filename mod.py\n"
            b"\tfirst\n"
            b"\tsecond\n"
        )

        def fake_git_output(root, command, env=None):
            if "blame" in command:
                return porcelain
            return b"first\nsecond\nthird\nfourth\n"  # HEAD blob: 4 lines

        with (
            patch.object(quality, "git_output", side_effect=fake_git_output),
            self.assertRaises(ValueError),
        ):
            quality.blame_lines(Path.cwd(), PurePosixPath("mod.py"), set())

    def test_ignore_revs_reads_the_base_commit_not_the_working_tree(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            # A file added in the working tree (the PR head) must not count.
            (root / quality.IGNORE_REVS_FILE).write_text(
                f"{MECHANICAL_SHA}\n", encoding="utf-8"
            )
            content = f"# Mechanical commits only.\n\n{REAL_SHA} trailing comment\n"

            def fake_git_output(root, command, env=None):
                if command[1] == "show":
                    self.assertTrue(command[2].endswith(f":{quality.IGNORE_REVS_FILE}"))
                    return content.encode()
                if command[1] == "rev-parse":
                    return b"%s\n" % REAL_SHA.encode()
                raise AssertionError(command)

            with (
                patch.object(quality.subprocess, "run") as run,
                patch.object(quality, "git_output", side_effect=fake_git_output),
            ):
                run.return_value = subprocess.CompletedProcess([], 0)
                self.assertEqual(quality.ignore_revs(root, BASE), {REAL_SHA})

    def test_ignore_revs_missing_at_the_base_lists_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(quality.subprocess, "run") as run:
                run.return_value = subprocess.CompletedProcess([], 128)
                self.assertEqual(quality.ignore_revs(Path(directory), BASE), set())
            run.assert_called_once()

    def test_ignore_revs_skips_entries_that_are_not_full_shas(self):
        with tempfile.TemporaryDirectory() as directory:
            content = f"HEAD~1\n{REAL_SHA}\n"

            def fake_git_output(root, command, env=None):
                if command[1] == "show":
                    return content.encode()
                if command[1] == "rev-parse":
                    self.assertIn(REAL_SHA, command[-1])
                    return b"%s\n" % REAL_SHA.encode()
                raise AssertionError(command)

            with (
                patch.object(quality.subprocess, "run") as run,
                patch.object(quality, "git_output", side_effect=fake_git_output),
                redirect_stdout(io.StringIO()) as output,
            ):
                run.return_value = subprocess.CompletedProcess([], 0)
                self.assertEqual(quality.ignore_revs(Path(directory), BASE), {REAL_SHA})
            self.assertIn("non-SHA", output.getvalue())
            self.assertIn("HEAD~1", output.getvalue())

    def test_ignore_revs_skips_entries_that_do_not_resolve(self):
        with tempfile.TemporaryDirectory() as directory:
            content = f"{MECHANICAL_SHA}\n"
            failure = subprocess.CalledProcessError(128, ["git", "rev-parse"])

            def fake_git_output(root, command, env=None):
                if command[1] == "show":
                    return content.encode()
                raise failure

            with (
                patch.object(quality.subprocess, "run") as run,
                patch.object(quality, "git_output", side_effect=fake_git_output),
                redirect_stdout(io.StringIO()) as output,
            ):
                run.return_value = subprocess.CompletedProcess([], 0)
                self.assertEqual(quality.ignore_revs(Path(directory), BASE), set())
            self.assertIn("unresolvable", output.getvalue())

    def test_changed_line_map_filters_lines_touched_only_by_ignored_commits(self):
        diffs = {
            PurePosixPath("mod.py"): (False, {2, 3}),
            PurePosixPath("new.py"): (True, {1, 2}),
        }
        blamed = {1: BASE, 2: BASE, 3: REAL_SHA}
        with (
            patch.object(
                quality, "range_commits", return_value={MECHANICAL_SHA, REAL_SHA}
            ),
            patch.object(
                quality, "diff_lines", side_effect=lambda root, base, path: diffs[path]
            ),
            patch.object(quality, "blame_lines", return_value=blamed) as blame,
            redirect_stdout(io.StringIO()),
        ):
            changed = quality.changed_line_map(
                Path.cwd(), BASE, [*diffs], {MECHANICAL_SHA}
            )
        self.assertEqual(changed[PurePosixPath("mod.py")], {3})
        self.assertEqual(changed[PurePosixPath("new.py")], {1, 2})
        blame.assert_called_once()

    def test_changed_line_map_keeps_every_diff_line_without_ignored_commits(self):
        with (
            patch.object(quality, "range_commits", return_value={REAL_SHA}),
            patch.object(quality, "diff_lines", return_value=(False, {2, 3})),
            patch.object(quality, "blame_lines") as blame,
        ):
            changed = quality.changed_line_map(
                Path.cwd(), BASE, [PurePosixPath("mod.py")], set()
            )
        blame.assert_not_called()
        self.assertEqual(changed[PurePosixPath("mod.py")], {2, 3})


class MatchPathTests(unittest.TestCase):
    def test_absolute_ruff_filenames_map_to_the_checked_path(self):
        root = Path.cwd()
        raw = str(root / "scripts/with spaces.py")
        matched = quality.match_path(raw, root, ["./scripts/with spaces.py"])
        self.assertEqual(matched, PurePosixPath("scripts/with spaces.py"))

    def test_bare_biome_paths_map_to_the_checked_path(self):
        matched = quality.match_path("src/x.ts", Path.cwd(), ["./src/x.ts"])
        self.assertEqual(matched, PurePosixPath("src/x.ts"))

    def test_paths_outside_the_batch_do_not_match(self):
        self.assertIsNone(quality.match_path(None, Path.cwd(), ["./a.py"]))
        self.assertIsNone(quality.match_path("other.py", Path.cwd(), ["./a.py"]))


class LintClassificationTests(unittest.TestCase):
    """run_checks fails on changed lines and warns about untouched lines."""

    def test_ruff_problem_on_a_changed_line_fails(self):
        path = PurePosixPath("mod.py")
        code, output, _ = run_gate(
            [path],
            [],
            {path: {1}},
            [
                tool_result([ruff_item("./mod.py", 1)]),
                subprocess.CompletedProcess([], 0),
            ],
        )
        self.assertEqual(code, 1)
        self.assertIn(
            "New lint problems on lines changed by this PR (failing):", output
        )
        self.assertIn("mod.py:1 F401", output)

    def test_ruff_problem_on_an_untouched_line_only_warns(self):
        path = PurePosixPath("mod.py")
        code, output, _ = run_gate(
            [path],
            [],
            {path: set()},
            [
                tool_result([ruff_item("./mod.py", 1)]),
                subprocess.CompletedProcess([], 0),
            ],
        )
        self.assertEqual(code, 0, output)
        self.assertIn("1 existing lint problem(s)", output)
        self.assertIn("ruff: 1", output)
        self.assertNotIn("New lint problems", output)

    def test_biome_lint_problem_on_a_changed_line_fails(self):
        path = PurePosixPath("frontend/src/x.ts")
        code, output, _ = run_gate(
            [],
            [path],
            {path: {3}},
            [tool_result(biome_payload([biome_item("src/x.ts", 3)]))],
        )
        self.assertEqual(code, 1)
        self.assertIn("frontend/src/x.ts:3 noUnusedVariables", output)

    def test_biome_lint_problem_on_an_untouched_line_only_warns(self):
        path = PurePosixPath("frontend/src/x.ts")
        code, output, _ = run_gate(
            [],
            [path],
            {path: set()},
            [tool_result(biome_payload([biome_item("src/x.ts", 3)]))],
        )
        self.assertEqual(code, 0, output)
        self.assertIn("Biome: 1", output)
        self.assertNotIn("New lint problems", output)

    def test_biome_format_drift_is_a_whole_file_failure(self):
        path = PurePosixPath("frontend/src/x.ts")
        drift = biome_item("src/x.ts", 0, category="format")
        code, output, _ = run_gate(
            [], [path], {}, [tool_result(biome_payload([drift]))]
        )
        self.assertEqual(code, 1)
        self.assertIn("format", output)
        self.assertIn("(whole-file check)", output)

    def test_unprinted_biome_diagnostics_fail_instead_of_passing_partially(self):
        path = PurePosixPath("frontend/src/x.ts")
        code, output, _ = run_gate(
            [], [path], {}, [tool_result(biome_payload([], not_printed=5))]
        )
        self.assertEqual(code, 1)
        self.assertIn("did not print 5", output)

    def test_unreadable_ruff_json_fails_the_gate(self):
        path = PurePosixPath("mod.py")
        broken = subprocess.CompletedProcess([], 2, stdout=b"", stderr=b"boom")
        code, output, _ = run_gate(
            [path], [], {}, [broken, subprocess.CompletedProcess([], 0)]
        )
        self.assertEqual(code, 1)
        self.assertIn("no valid JSON", output)
        self.assertIn("boom", output)

    def test_ruff_diagnostic_outside_the_batch_fails_the_gate(self):
        path = PurePosixPath("mod.py")
        code, output, _ = run_gate(
            [path],
            [],
            {path: {1}},
            [
                tool_result([ruff_item("./other.py", 1)]),
                subprocess.CompletedProcess([], 0),
            ],
        )
        self.assertEqual(code, 1)
        self.assertIn("cannot locate diagnostic F401", output)


class GateTests(unittest.TestCase):
    def test_no_sources_does_not_start_tools(self):
        with (
            patch.object(quality, "resolve_base", return_value=BASE),
            patch.object(quality, "git_changes", return_value=record(b"docs/guide.md")),
            patch.object(quality, "run_checks") as checks,
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(quality.main(["--base", BASE]), 0)
        checks.assert_not_called()

    def test_git_failure_is_not_a_successful_empty_diff(self):
        error = subprocess.CalledProcessError(128, ["git", "diff"])
        with (
            patch.object(quality, "resolve_base", return_value=BASE),
            patch.object(quality, "git_changes", side_effect=error),
            redirect_stderr(io.StringIO()) as output,
        ):
            self.assertEqual(quality.main(["--base", BASE]), 1)
        self.assertIn("quality check failed", output.getvalue())

    def test_merge_base_failure_fails_the_gate(self):
        error = subprocess.CalledProcessError(128, ["git", "merge-base"])
        with (
            patch.object(quality, "resolve_base", side_effect=error),
            redirect_stderr(io.StringIO()) as output,
        ):
            self.assertEqual(quality.main(["--base", BASE]), 1)
        self.assertIn("quality check failed", output.getvalue())

    def test_checks_report_failure_without_skipping_the_other_tools(self):
        python_path = PurePosixPath("scripts/with spaces.py")
        frontend_path = PurePosixPath("frontend/-sample.ts")
        code, _, run = run_gate(
            [python_path],
            [frontend_path],
            {python_path: {1}},
            [
                tool_result([ruff_item("./scripts/with spaces.py", 1)]),
                tool_result(biome_payload([])),
                subprocess.CompletedProcess([], 0),
            ],
        )
        self.assertEqual(code, 1)
        ruff_check, biome_check, ruff_format = [
            call.args[0] for call in run.call_args_list
        ]
        self.assertEqual(ruff_check[1:4], ["-m", "ruff", "check"])
        self.assertIn("--output-format", ruff_check)
        self.assertEqual(ruff_check[-2:], ["--", "./scripts/with spaces.py"])
        self.assertEqual(ruff_format[1:5], ["-m", "ruff", "format", "--check"])
        self.assertEqual(ruff_format[-2:], ruff_check[-2:])
        self.assertIn("--reporter=json", biome_check)
        self.assertIn("--max-diagnostics=none", biome_check)
        self.assertIn("--line-ending=lf", biome_check)
        self.assertEqual(biome_check[-2:], ["--", "./-sample.ts"])
        self.assertFalse(
            any("--write" in args for args in (ruff_check, biome_check, ruff_format))
        )
        self.assertEqual(run.call_args_list[1].kwargs["cwd"], Path.cwd() / "frontend")

    def test_biome_line_ending_follows_the_working_tree_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "frontend").mkdir()
            (root / "frontend/crlf.ts").write_bytes(b"const a = 1;\r\n")
            (root / "frontend/lf.ts").write_bytes(b"const a = 1;\n")
            paths = [
                PurePosixPath("frontend/crlf.ts"),
                PurePosixPath("frontend/lf.ts"),
                PurePosixPath("frontend/missing.ts"),
            ]
            empty = biome_payload([])
            with patch.object(quality.subprocess, "run") as run:
                run.return_value = tool_result(empty)
                self.assertEqual(quality.run_checks(root, [], paths, {}), 0)
        biome = [
            call.args[0] for call in run.call_args_list if "biome" in call.args[0][1]
        ]
        self.assertEqual(len(biome), 2)
        by_ending = {
            next(arg for arg in command if arg.startswith("--line-ending=")): command
            for command in biome
        }
        self.assertEqual(sorted(by_ending), ["--line-ending=crlf", "--line-ending=lf"])
        self.assertEqual(by_ending["--line-ending=crlf"][-2:], ["--", "./crlf.ts"])
        self.assertEqual(
            by_ending["--line-ending=lf"][-3:], ["--", "./lf.ts", "./missing.ts"]
        )

    def test_detect_line_ending_reads_working_tree_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "crlf.ts").write_bytes(b"const a = 1;\r\n")
            (root / "lf.ts").write_bytes(b"const a = 1;\n")
            (root / "empty.ts").write_bytes(b"")
            self.assertEqual(
                quality.detect_line_ending(root, PurePosixPath("crlf.ts")), "crlf"
            )
            self.assertEqual(
                quality.detect_line_ending(root, PurePosixPath("lf.ts")), "lf"
            )
            self.assertEqual(
                quality.detect_line_ending(root, PurePosixPath("empty.ts")), "lf"
            )
            self.assertEqual(
                quality.detect_line_ending(root, PurePosixPath("gone.ts")), "lf"
            )

    def test_length_and_duplicates_do_not_fail_the_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            lines = [f"value_{n} = {n}" for n in range(12)]
            (root / "long.py").write_text("\n".join(lines + [""] * 489) + "\n")
            (root / "second.py").write_text("\n\n  ".join(lines) + "\n")
            (root / "at_limit.py").write_text("\n" * 500)
            raw_diff = (
                record(b"long.py") + record(b"second.py") + record(b"at_limit.py")
            )
            with (
                patch.object(quality, "ROOT", root),
                patch.object(quality, "resolve_base", return_value=BASE),
                patch.object(quality, "git_changes", return_value=raw_diff),
                patch.object(quality, "ignore_revs", return_value=set()),
                patch.object(quality, "changed_line_map", return_value={}),
                patch.object(quality, "run_checks", return_value=0),
                redirect_stdout(io.StringIO()) as output,
            ):
                self.assertEqual(quality.main(["--base", BASE]), 0)
            self.assertIn("'long.py' has 501 lines", output.getvalue())
            self.assertNotIn("'at_limit.py' has", output.getvalue())
            self.assertIn("duplicate block", output.getvalue())
            self.assertIn("'long.py':1 and 'second.py':1", output.getvalue())

    def test_overlapping_windows_are_not_duplicates(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "repeat.py").write_text("same_text()\n" * 23)
            with redirect_stdout(io.StringIO()) as output:
                quality.warn(root, [PurePosixPath("repeat.py")])
            self.assertEqual(output.getvalue(), "")


class BiomeLineEndingTests(unittest.TestCase):
    """Real Biome run: a CRLF working tree must check exactly like CI's LF one."""

    GOOD = b"const value = 1;\n\nexport default value;\n"
    BAD = b"const value=1;\n\nexport default value;\n"
    UNUSED = b"const unused = 1;\n"

    def setUp(self):
        frontend = quality.ROOT / "frontend"
        biome = frontend / "node_modules/@biomejs/biome/bin/biome"
        if not biome.is_file() or shutil.which("node") is None:
            self.skipTest(
                "needs node and frontend/node_modules (npm ci --prefix frontend)"
            )
        self.directory = frontend / f"qa-line-ending-{os.getpid()}"
        self.directory.mkdir()
        self.addCleanup(shutil.rmtree, self.directory, True)

    def fixture(self, name, content):
        (self.directory / name).write_bytes(content)
        return PurePosixPath("frontend") / self.directory.name / name

    def test_crlf_and_lf_working_trees_give_the_ci_result(self):
        good_crlf = self.fixture("good-crlf.ts", self.GOOD.replace(b"\n", b"\r\n"))
        bad_crlf = self.fixture("bad-crlf.ts", self.BAD.replace(b"\n", b"\r\n"))
        good_lf = self.fixture("good-lf.ts", self.GOOD)
        # Correctly formatted files pass with either line ending.
        self.assertEqual(
            quality.run_checks(quality.ROOT, [], [good_crlf, good_lf], {}), 0
        )
        # A truly misformatted CRLF file still fails.
        self.assertEqual(quality.run_checks(quality.ROOT, [], [bad_crlf], {}), 1)

    def test_lint_problems_fail_only_on_changed_lines(self):
        problem = self.fixture("unused-var.ts", self.UNUSED)
        changed = {problem: {1}}
        self.assertEqual(quality.run_checks(quality.ROOT, [], [problem], changed), 1)
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(
                quality.run_checks(quality.ROOT, [], [problem], {problem: set()}), 0
            )
        self.assertIn("Biome: 1", output.getvalue())


class RuffLineEndingTests(unittest.TestCase):
    """Real ruff run: ruff format preserves each file's own ending, so CRLF
    working-tree files already check like CI without any extra option."""

    def setUp(self):
        if importlib.util.find_spec("ruff") is None:
            self.skipTest("needs the quality dependency group (ruff)")

    def test_crlf_working_tree_gives_the_ci_result(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            shutil.copy(quality.ROOT / "pyproject.toml", root / "pyproject.toml")
            good = PurePosixPath("good.py")
            bad = PurePosixPath("bad.py")
            (root / "good.py").write_bytes(
                b"x = 1\r\n\r\n\r\ndef f():\r\n    return x\r\n"
            )
            (root / "bad.py").write_bytes(b"x=1\r\ndef f():\r\n        return x\r\n")
            self.assertEqual(quality.run_checks(root, [good], [], {good: set()}), 0)
            self.assertEqual(quality.run_checks(root, [bad], [], {bad: set()}), 1)


@unittest.skipUnless(shutil.which("git"), "needs git")
class ChangedLinesGateTests(unittest.TestCase):
    """End-to-end gate decisions on a disposable repo with real git and ruff."""

    def setUp(self):
        if importlib.util.find_spec("ruff") is None:
            self.skipTest("needs the quality dependency group (ruff)")
        self.repo = Path(tempfile.mkdtemp(prefix="polypbase-changed-gate-")).resolve()
        self.addCleanup(shutil.rmtree, self.repo, True)
        for command in (
            ("init", "-q"),
            ("config", "user.name", "Dev Check"),
            ("config", "user.email", "dev-check@example.test"),
            ("config", "core.autocrlf", "false"),
        ):
            self.git(*command)
        shutil.copy(quality.ROOT / "pyproject.toml", self.repo / "pyproject.toml")
        self.base = self.commit("baseline configuration")

    def git(self, *args):
        result = subprocess.run(
            ["git", *args],
            cwd=self.repo,
            check=True,
            capture_output=True,
            text=True,
        )
        return result.stdout.strip()

    def commit(self, message):
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")

    def write(self, name, content):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)

    def gate(self, base):
        with (
            patch.object(quality, "ROOT", self.repo),
            redirect_stdout(io.StringIO()) as output,
        ):
            code = quality.main(["--base", base])
        return code, output.getvalue()

    def test_new_problem_on_a_changed_line_fails(self):
        self.write("mod.py", b"def f():\n    return 1\n")
        base = self.commit("add a clean module")
        self.write("mod.py", b"import os\n\n\ndef f():\n    return 1\n")
        self.commit("add an unused import")
        code, output = self.gate(base)
        self.assertEqual(code, 1)
        self.assertIn(
            "New lint problems on lines changed by this PR (failing):", output
        )
        self.assertIn("mod.py:1 F401", output)
        self.assertNotIn("existing lint problem", output)

    def test_old_problem_on_an_untouched_line_only_warns(self):
        self.write("mod.py", b"import os\n\n\ndef f():\n    return 1\n")
        base = self.commit("add a module with lint debt")
        self.write("mod.py", b"import os\n\n\ndef f():\n    return 2\n")
        self.commit("change the return value")
        code, output = self.gate(base)
        self.assertEqual(code, 0, output)
        self.assertIn("1 existing lint problem(s)", output)
        self.assertIn("ruff: 1", output)
        self.assertNotIn("New lint problems", output)

    def test_new_files_are_fully_checked(self):
        self.write("mod.py", b"def f():\n    return 1\n")
        base = self.commit("add a clean module")
        self.write("new.py", b"import sys\n\n\ndef g():\n    return 3\n")
        self.commit("add a new module with debt")
        code, output = self.gate(base)
        self.assertEqual(code, 1)
        self.assertIn("new.py:1 F401", output)

    def test_format_drift_anywhere_in_a_changed_file_fails(self):
        self.write("mod.py", b"x=1\ny = 2\n")
        base = self.commit("add a module with drift")
        self.write("mod.py", b"x=1\ny = 3\n")
        self.commit("change the second line only")
        code, output = self.gate(base)
        self.assertEqual(code, 1)
        self.assertIn("ruff format: changed files would be reformatted", output)
        self.assertNotIn("New lint problems", output)

    def make_repo_with_mechanical_change(self):
        """Linear PR history with a mechanical commit and no ignore list."""
        self.write("mod.py", b"def f():\n    return 1\n")
        base = self.commit("add a clean module")
        self.write("mod.py", b"def f():\n    import os\n\n    return 1\n")
        mechanical = self.commit("mechanical reformatting")
        self.write("mod.py", b"def f():\n    import os\n\n    return 2\n")
        self.commit("change the return value")
        return base, mechanical

    def make_repo_with_ignored_commit(self, *, add_generated=False):
        """Base already lists a mechanical commit that the PR merges in.

        The ignore list lives at the base commit, like on origin/main after
        the reviewed PR that adds it; the mechanical commit itself only
        reaches HEAD through a merge inside the PR range.
        """
        self.write("mod.py", b"def f():\n    return 1\n")
        self.commit("root")
        branch = self.git("branch", "--show-current")
        self.git("checkout", "-qb", "mechanical")
        self.write("mod.py", b"def f():\n    import os\n\n    return 1\n")
        if add_generated:
            self.write("generated.py", b"import json\n\n\ndef h():\n    return 4\n")
        mechanical = self.commit("mechanical reformatting")
        self.git("checkout", "-q", branch)
        self.write(
            quality.IGNORE_REVS_FILE,
            f"# Mechanical commits\n{mechanical}\n".encode(),
        )
        base = self.commit("add the ignore list at the base")
        self.write("other.py", b"x = 1\n")
        self.commit("pr: real change")
        self.git("merge", "-q", "--no-ff", "mechanical", "-m", "merge mechanical")
        return base, mechanical

    def test_changes_made_only_by_ignored_commits_do_not_count(self):
        base, _ = self.make_repo_with_ignored_commit()
        code, output = self.gate(base)
        self.assertEqual(code, 0, output)
        self.assertIn("Excluding changes by 1 commit(s)", output)
        self.assertIn("1 existing lint problem(s)", output)
        self.assertIn("ruff: 1", output)

    def test_new_files_are_checked_even_when_added_by_ignored_commits(self):
        base, _ = self.make_repo_with_ignored_commit(add_generated=True)
        code, output = self.gate(base)
        self.assertEqual(code, 1, output)
        self.assertIn("generated.py:1 F401", output)

    def test_a_missing_ignore_revs_file_counts_the_mechanical_changes(self):
        base, _ = self.make_repo_with_mechanical_change()
        code, output = self.gate(base)
        self.assertEqual(code, 1, output)
        self.assertIn("mod.py:2 F401", output)
        self.assertIn("New lint problems", output)

    def test_an_ignore_list_added_by_the_pr_head_does_not_hide_changes(self):
        self.write("mod.py", b"def f():\n    return 1\n")
        base = self.commit("add a clean module")
        self.write("mod.py", b"import os\n\n\ndef f():\n    return 1\n")
        evil = self.commit("add an unused import")
        self.write(quality.IGNORE_REVS_FILE, f"{evil}\n".encode())
        self.commit("list own commit as mechanical")
        code, output = self.gate(base)
        self.assertEqual(code, 1, output)
        self.assertIn("mod.py:1 F401", output)
        self.assertNotIn("Excluding changes by", output)

    def test_binary_files_count_as_fully_changed(self):
        self.write("mod.py", b"def f():\n    return 1\n")
        base = self.commit("add a clean module")
        self.write("bin.py", b"import os\n\x00\x01 garbage\ndef broken(:\n")
        self.commit("add a binary module")
        code, output = self.gate(base)
        self.assertEqual(code, 1, output)
        self.assertIn("New lint problems", output)
        self.assertIn("bin.py:2", output)

    def test_base_is_resolved_through_the_merge_base(self):
        self.write("mod.py", b"def f():\n    return 1\n")
        root = self.commit("root")
        branch = self.git("branch", "--show-current")
        self.git("checkout", "-qb", "side")
        self.write("side.py", b"y = 2\n")
        side = self.commit("side branch")
        self.git("checkout", "-q", branch)
        self.write("mod.py", b"import os\n\n\ndef f():\n    return 1\n")
        self.commit("add an unused import")
        # `side` is not an ancestor of HEAD: the gate must diff from the
        # merge base (root), not from the raw base argument.
        code, output = self.gate(side)
        self.assertEqual(code, 1, output)
        self.assertIn(f"Comparing {root}..HEAD", output)
        self.assertIn("mod.py:1 F401", output)
        self.assertIn("New lint problems", output)


if __name__ == "__main__":
    unittest.main()
