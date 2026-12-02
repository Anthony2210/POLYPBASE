"""Read-only Ruff and Biome checks for source changes from a PR base to HEAD.

Formatting stays a whole-file check: the tree is formatted, so requiring every
changed file to stay formatted is cheap and keeps it that way. Lint failures
count only on lines the PR itself added or modified; diagnostics on lines the
PR left untouched are reported as warnings, so pre-existing lint debt in a
touched file does not block unrelated changes. Lines changed only by commits
listed in .git-blame-ignore-revs (mechanical formatting commits) do not count
as changed lines. The base is the merge base of the requested base and HEAD,
and the ignore list is read from that base commit only, never from the PR
head, so a PR cannot exclude its own commits.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter
from contextlib import suppress
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
FRONTEND_EXTENSIONS = {
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".css",
    ".html",
}
LINE_LIMIT = 500
DUPLICATE_LINES = 12
IGNORE_REVS_FILE = ".git-blame-ignore-revs"
# Per-file git arguments must stay literal: checked paths can contain spaces,
# a leading dash, or glob characters, and none of them is a pathspec pattern.
GIT_ENV = {**os.environ, "GIT_LITERAL_PATHSPECS": "1"}
HUNK_HEADER = re.compile(rb"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@")
BLAME_HEADER = re.compile(rb"^([0-9a-f]{40}) \d+ (\d+)(?: (\d+))?$")
COMMIT_SHA = re.compile(r"[0-9a-f]{40}")


def git_output(root, command, env=None):
    return subprocess.run(
        command,
        cwd=root,
        check=True,
        stdout=subprocess.PIPE,
        timeout=60,
        env=env,
    ).stdout


def git_changes(root, base):
    return subprocess.run(
        [
            "git",
            "--no-pager",
            "diff",
            "--raw",
            "-z",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--diff-filter=AMT",
            f"{base}^{{commit}}",
            "HEAD",
            "--",
        ],
        cwd=root,
        check=True,
        stdout=subprocess.PIPE,
        timeout=60,
    ).stdout


def source_paths(raw_diff):
    """Use destination modes; symlinks and submodules are not sources."""
    fields = raw_diff.split(b"\0")
    python, frontend = [], []
    for metadata, name in zip(fields[:-1:2], fields[1::2], strict=True):
        if metadata.split()[1] not in (b"100644", b"100755"):
            continue
        path = PurePosixPath(os.fsdecode(name))
        if path.suffix == ".py":
            python.append(path)
        elif (
            len(path.parts) > 1
            and path.parts[0] == "frontend"
            and path.parts[1] not in {"dist", "node_modules"}
            and path.suffix in FRONTEND_EXTENSIONS
        ):
            frontend.append(path)
    return sorted(python), sorted(frontend)


def resolve_base(root, base):
    """Merge base of the requested base and HEAD: the effective PR base.

    CI passes the base branch head, which is an ancestor of the checked-out
    merge ref, so this is usually the base itself. Resolving it here keeps a
    run on a raw head (where the base is not an ancestor) consistent with CI
    instead of diffing two unrelated trees.
    """
    return (
        git_output(root, ["git", "merge-base", f"{base}^{{commit}}", "HEAD"])
        .decode()
        .strip()
    )


def ignore_revs(root, base):
    """Full SHAs listed in .git-blame-ignore-revs at the BASE commit.

    The list is read with `git show` from the base commit only, never from
    the working tree: a PR must not be able to exclude its own commits from
    the changed-lines gate. Entries must be full 40-hex SHAs, so a base-side
    entry cannot dynamically resolve into the PR (no branch or HEAD~N
    tokens). An entry may name a commit inside the PR range (a mechanical
    commit merged into the PR), so no ancestor-of-base check is applied.
    Entries that do not resolve in this clone cannot be in the PR range
    either, so they are skipped with a warning instead of failing the gate.
    """
    revision = f"{base}^{{commit}}:{IGNORE_REVS_FILE}"
    probe = subprocess.run(
        ["git", "cat-file", "-e", revision],
        cwd=root,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=60,
    )
    if probe.returncode != 0:
        return set()
    text = git_output(root, ["git", "show", revision]).decode()
    shas = set()
    for line in text.splitlines():
        token = line.split("#", 1)[0].split()
        if not token:
            continue
        if not re.fullmatch(r"[0-9a-f]{40}", token[0]):
            print(f"Warning: skipping non-SHA {IGNORE_REVS_FILE} entry: {token[0]}")
            continue
        try:
            output = git_output(
                root, ["git", "rev-parse", "--verify", f"{token[0]}^{{commit}}"]
            ).decode()
        except subprocess.CalledProcessError:
            print(
                f"Warning: skipping unresolvable {IGNORE_REVS_FILE} entry: {token[0]}"
            )
            continue
        match = COMMIT_SHA.search(output)
        if match:
            shas.add(match.group(0))
    return shas


def range_commits(root, base):
    """Full SHAs of every commit between the PR base and HEAD."""
    revisions = f"{base}^{{commit}}..HEAD"
    return set(git_output(root, ["git", "rev-list", revisions]).decode().split())


def diff_lines(root, base, path):
    """Return (is_new_file, added line numbers) for one changed source file.

    The added lines come from the PR's unified=0 diff in HEAD numbering, so
    every line of a new file counts and pure deletions contribute nothing.
    git prints no hunks for a binary file ("Binary files ... differ"), so a
    binary file counts as fully changed instead of as changed nowhere.
    """
    command = ["git", "--no-pager", "diff", "-U0", "--no-renames", "--no-ext-diff"]
    command += ["--no-textconv", f"{base}^{{commit}}", "HEAD", "--", os.fspath(path)]
    output = git_output(root, command, env=GIT_ENV)
    if b"diff --git " not in output:
        raise ValueError(f"git diff reported nothing for {str(path)!r}")
    is_new = b"\nnew file mode" in output
    if b"Binary files" in output:
        return is_new, set(range(1, head_line_count(root, path) + 1))
    added = set()
    for line in output.splitlines():
        match = HUNK_HEADER.match(line)
        if match:
            start, count = int(match.group(1)), int(match.group(2) or 1)
            added.update(range(start, start + count))
    return is_new, added


def head_line_count(root, path):
    """Number of lines of the file at HEAD; git and the tools number from 1."""
    blob = git_output(root, ["git", "cat-file", "blob", f"HEAD:{os.fspath(path)}"])
    return len(blob.splitlines())


def blame_lines(root, path, ignored):
    """Map each HEAD line of one file to the commit that last changed it.

    Commits in `ignored` are skipped exactly like git blame's
    --ignore-revs-file, through a temporary file of resolved full SHAs so
    entries that git itself could not parse never break the gate. The parse
    must cover every line of the file at HEAD: anything less (a different
    object format, a changed porcelain layout) fails the gate instead of
    silently excluding lines from the changed-lines decision.
    """
    command = ["git", "--no-pager", "blame", "--porcelain"]
    ignore_path = None
    if ignored:
        with tempfile.NamedTemporaryFile("w", encoding="ascii", delete=False) as handle:
            handle.write("\n".join(sorted(ignored)) + "\n")
            ignore_path = handle.name
        command.append(f"--ignore-revs-file={ignore_path}")
    try:
        output = git_output(
            root, [*command, "HEAD", "--", os.fspath(path)], env=GIT_ENV
        )
    finally:
        if ignore_path:
            with suppress(OSError):
                os.unlink(ignore_path)
    blamed = {}
    for line in output.splitlines():
        match = BLAME_HEADER.match(line)
        if match:
            sha = match.group(1).decode()
            start, count = int(match.group(2)), int(match.group(3) or 1)
            for number in range(start, start + count):
                blamed[number] = sha
    expected = set(range(1, head_line_count(root, path) + 1))
    if set(blamed) != expected:
        raise ValueError(
            f"git blame did not report every line of {str(path)!r} at HEAD "
            f"({len(blamed)} of {len(expected)} lines parsed); refusing to "
            "decide on incomplete data"
        )
    return blamed


def changed_line_map(root, base, paths, ignored):
    """Line numbers each path really changed, keyed by path.

    Lines changed only by an ignored commit do not count: blame with the
    ignore list attributes them to the last real commit, which is the base
    side when the PR itself never touched them. New files are never filtered.
    """
    in_range = range_commits(root, base)
    ignored_in_range = ignored & in_range
    if ignored_in_range:
        print(
            f"Excluding changes by {len(ignored_in_range)} commit(s) listed in "
            f"{IGNORE_REVS_FILE!r} from the changed lines."
        )
    real = in_range - ignored_in_range
    changed = {}
    for path in paths:
        is_new, added = diff_lines(root, base, path)
        if is_new or not ignored_in_range:
            changed[path] = added
        else:
            blamed = blame_lines(root, path, ignored_in_range)
            changed[path] = {line for line in added if blamed.get(line) in real}
    return changed


def warn(root, paths):
    """Flag physical length and exact repeated blocks, ignoring indent and blank lines."""
    seen = {}
    for path in paths:
        try:
            lines = (root / path).read_text(encoding="utf-8").splitlines()
        except (OSError, UnicodeError):
            print(f"Warning: could not read {str(path)!r} for advisory checks.")
            continue
        if len(lines) > LINE_LIMIT:
            print(
                f"Warning: {str(path)!r} has {len(lines)} lines (limit: {LINE_LIMIT})."
            )

        content = [(n, line.strip()) for n, line in enumerate(lines, 1) if line.strip()]
        reported_duplicate = False
        for i in range(len(content) - DUPLICATE_LINES + 1):
            block = tuple(text for _, text in content[i : i + DUPLICATE_LINES])
            first_path, first_index, first_line = seen.setdefault(
                (path.suffix, block), (path, i, content[i][0])
            )
            if not reported_duplicate and (
                first_path != path or i - first_index >= DUPLICATE_LINES
            ):
                print(
                    f"Warning: duplicate block ({DUPLICATE_LINES} nonblank lines): "
                    f"{str(first_path)!r}:{first_line} and {str(path)!r}:{content[i][0]}."
                )
                reported_duplicate = True


def batches(paths):
    # Stay comfortably below Windows' command-line limit, including quoting.
    batch, size = [], 0
    for path in paths:
        arg = f"./{path}"
        if batch and size + len(arg) + 4 > 8_000:
            yield batch
            batch, size = [], 0
        batch.append(arg)
        size += len(arg) + 4
    if batch:
        yield batch


def detect_line_ending(root, path):
    """Return Biome's --line-ending value for a working-tree file.

    A checkout with core.autocrlf=true (Windows) stores text files with CRLF
    while the committed blobs and CI are LF. Biome defaults to LF, which would
    report every CRLF file as misformatted; matching the file's actual ending
    keeps local runs and CI in agreement.
    """
    try:
        data = (root / path).read_bytes()
    except OSError:
        return "lf"
    return "crlf" if b"\r\n" in data else "lf"


def match_path(raw, cwd, candidates):
    """Return the checked path a tool diagnostic refers to, or None.

    Candidates are the batch arguments ("./x.ts"); the match is returned
    normalized, relative to the tool's working directory. Ruff absolutizes
    the paths it was given while Biome echoes them without the ./ prefix,
    so both spellings are matched for each candidate.
    """
    if not raw:
        return None
    probe = Path(raw)
    if not probe.is_absolute():
        probe = cwd / raw
    key = os.path.normcase(str(probe))
    table = {}
    for candidate in candidates:
        checked = PurePosixPath(os.fspath(candidate))
        table[os.path.normcase(str(cwd / checked))] = checked
        table[os.path.normcase(checked.as_posix())] = checked
    return table.get(key)


def ruff_lint(root, python, changed):
    """Return (new problems, existing counts, whole-file failures) from ruff."""
    ruff = [sys.executable, "-m", "ruff"]
    new_problems, whole_file, existing = [], [], Counter()
    for batch in batches(python):
        command = [*ruff, "check", "--config", "pyproject.toml", "--no-cache"]
        command += ["--output-format", "json"]
        result = subprocess.run(
            [*command, "--", *batch],
            cwd=root,
            timeout=120,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            diagnostics = json.loads(result.stdout)
        except ValueError:
            whole_file.append(
                f"ruff check produced no valid JSON (exit {result.returncode}); "
                f"stderr: {result.stderr.decode(errors='replace').strip()[:2000]}"
            )
            continue
        for item in diagnostics:
            path = match_path(item.get("filename"), root, batch)
            line = (item.get("location") or {}).get("row")
            if path is None or line is None or path not in changed:
                whole_file.append(
                    f"ruff: cannot locate diagnostic {item.get('code')}: "
                    f"{item.get('message')} ({item.get('filename')})"
                )
                continue
            problem = f"{path}:{line} {item.get('code')} {item.get('message')}"
            if line in changed[path]:
                new_problems.append(problem)
            else:
                existing["ruff"] += 1
    return new_problems, existing, whole_file


def biome_checks(root, frontend, changed):
    """Return (new problems, existing counts, whole-file failures) from Biome."""
    new_problems, whole_file, existing = [], [], Counter()
    biome = ["node", "node_modules/@biomejs/biome/bin/biome", "check"]
    # The JSON report must carry every diagnostic: the default cap would
    # truncate large batches and diagnosticsNotPrinted would fail the gate.
    biome += [
        "--config-path=biome.json",
        "--reporter=json",
        "--max-diagnostics=none",
    ]
    by_ending = {}
    for path in frontend:
        ending = detect_line_ending(root, path)
        by_ending.setdefault(ending, []).append(path.relative_to("frontend"))
    for ending in sorted(by_ending):
        for batch in batches(by_ending[ending]):
            command = [*biome, f"--line-ending={ending}"]
            result = subprocess.run(
                [*command, "--", *batch],
                cwd=root / "frontend",
                timeout=120,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            try:
                payload = json.loads(result.stdout)
                not_printed = (payload.get("summary") or {}).get(
                    "diagnosticsNotPrinted", 0
                )
            except (AttributeError, ValueError):
                whole_file.append(
                    f"Biome did not return a usable JSON report (exit "
                    f"{result.returncode}); stderr: "
                    f"{result.stderr.decode(errors='replace').strip()[:2000]}"
                )
                continue
            if not_printed:
                whole_file.append(
                    f"Biome did not print {not_printed} diagnostic(s); "
                    "the changed-lines decision would be incomplete."
                )
                continue
            for item in payload.get("diagnostics") or []:
                category = item.get("category", "")
                message = item.get("message", "")
                location = item.get("location") or {}
                relative = match_path(location.get("path"), root / "frontend", batch)
                path = PurePosixPath("frontend") / relative if relative else None
                line = (location.get("start") or {}).get("line")
                if not category.startswith("lint/"):
                    source = f"{path}: " if path else ""
                    whole_file.append(
                        f"{source}{category} {message} (whole-file check)"
                    )
                elif path is None or line is None or path not in changed:
                    whole_file.append(
                        f"Biome: cannot locate diagnostic {category}: {message}"
                    )
                elif line in changed[path]:
                    rule = category.rsplit("/", 1)[-1]
                    new_problems.append(f"{path}:{line} {rule} {message}")
                else:
                    existing["Biome"] += 1
    return new_problems, existing, whole_file


def run_checks(root, python, frontend, changed):
    """Fail on new lint problems and whole-file problems; warn about the rest.

    Formatting is whole-file (ruff format prints its own diff), so format
    drift anywhere in a changed file fails even outside the changed lines.
    """
    new_problems, whole_file = [], []
    existing = Counter()
    for new, counts, files in (
        ruff_lint(root, python, changed),
        biome_checks(root, frontend, changed),
    ):
        new_problems.extend(new)
        existing.update(counts)
        whole_file.extend(files)
    ruff = [sys.executable, "-m", "ruff"]
    ruff_drift = False
    for batch in batches(python):
        command = [*ruff, "format", "--check", "--config", "pyproject.toml"]
        command += ["--no-cache"]
        result = subprocess.run([*command, "--", *batch], cwd=root, timeout=120)
        ruff_drift |= result.returncode != 0
    if ruff_drift:
        whole_file.append(
            "ruff format: changed files would be reformatted (see the diff above)."
        )
    if new_problems:
        print("New lint problems on lines changed by this PR (failing):")
        for problem in sorted(new_problems):
            print(f"  {problem}")
    if whole_file:
        print("Format and whole-file problems in changed files (failing):")
        for problem in whole_file:
            print(f"  {problem}")
    if existing:
        breakdown = ", ".join(
            f"{tool}: {count}" for tool, count in sorted(existing.items())
        )
        print(
            f"Warning: {sum(existing.values())} existing lint problem(s) in touched "
            f"files are on lines this PR did not change ({breakdown}); "
            "they do not fail the gate."
        )
    if not (new_problems or whole_file):
        print("No new lint problems on changed lines; changed files are formatted.")
    return int(bool(new_problems or whole_file))


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="Full SHA of the PR base commit")
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[0-9a-f]{40}", args.base):
        parser.error("--base must be a full Git commit SHA")

    try:
        base = resolve_base(ROOT, args.base)
        print(f"Comparing {base}..HEAD (merge base of {args.base} and HEAD).")
        python, frontend = source_paths(git_changes(ROOT, base))
        if not (python or frontend):
            print("No changed Python or frontend source files.")
            return 0
        for path in [*python, *frontend]:
            file = ROOT / path
            if not file.is_file() or file.resolve() != file:
                raise ValueError(f"Expected a regular checkout file: {str(path)!r}")
        biome = (
            ROOT / "frontend" / "node_modules" / "@biomejs" / "biome" / "bin" / "biome"
        )
        if frontend and not biome.is_file():
            print(
                "Note: frontend/node_modules is missing; skipping Biome "
                '(run "npm ci --prefix frontend" to enable it).'
            )
            frontend = []
        print(
            f"Checking {len(python)} Python and {len(frontend)} frontend files.",
            flush=True,
        )
        warn(ROOT, [*python, *frontend])
        changed = changed_line_map(
            ROOT, base, [*python, *frontend], ignore_revs(ROOT, base)
        )
        sys.stdout.flush()
        return run_checks(ROOT, python, frontend, changed)
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        print(f"Changed-source quality check failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
