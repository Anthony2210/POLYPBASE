"""Run and summarize the extended pixel proof workflow on GitHub Actions."""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request


REPO_ROOT = Path(__file__).resolve().parents[1]
VISUAL_BASELINE_DIR = REPO_ROOT / ".local-docs" / "visual-baseline"
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
PR_RE = re.compile(r"^#?([1-9][0-9]*)$")
CASE_LINE_RE = re.compile(
    r"^(1440|1024|768|390)-([a-z0-9-]+): (recorded|\d+ differing pixels)$"
)
FORBIDDEN_BRANCH_FRAGMENTS = ("..", "@{", "//", "\\")
BRANCH_CHARS_RE = re.compile(r"^[A-Za-z0-9._/-]+$")
WIDTHS = ("1440", "1024", "768", "390")


@dataclass(frozen=True)
class ResolvedTarget:
    branch: str
    branch_sha: str
    main_sha: str
    pr_number: str
    artifact_slug: str


@dataclass(frozen=True)
class PhaseResult:
    exit_code: int
    duration_s: float
    width_durations_s: dict[str, float]


@dataclass(frozen=True)
class ReportAnalysis:
    total_cases: int
    screen_cases: int
    print_cases: int
    counts: dict[str, int | None]
    screen_diffs: dict[str, int]
    print_diffs: dict[str, int]
    failures: dict[str, list[str]]
    missing: list[str]

    @property
    def all_diffs(self) -> dict[str, int]:
        return {**self.screen_diffs, **self.print_diffs}

    @property
    def is_clean(self) -> bool:
        return (
            self.total_cases > 0
            and not self.failures
            and not self.missing
            and not self.screen_diffs
            and not self.print_diffs
        )


def is_print_case(case_id: str) -> bool:
    return case_id.endswith("-print")


def run_git(*args: str, cwd: Path = REPO_ROOT) -> str:
    return subprocess.run(
        ["git", "--no-pager", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    ).stdout


def validate_branch_name(name: str) -> str:
    if (
        not name
        or not BRANCH_CHARS_RE.fullmatch(name)
        or name.startswith(("-", "/", ".", "refs/"))
        or name.endswith(("/", ".", ".lock"))
        or any(fragment in name for fragment in FORBIDDEN_BRANCH_FRAGMENTS)
    ):
        raise ValueError(f"Invalid branch name: {name!r}")
    try:
        run_git("check-ref-format", "--branch", name)
    except subprocess.SubprocessError as exc:
        raise ValueError(f"Git rejected branch name: {name!r}") from exc
    return name


def ls_remote_branch(branch: str) -> str:
    ref = f"refs/heads/{branch}"
    try:
        output = run_git("ls-remote", "--exit-code", "origin", ref).strip()
    except subprocess.SubprocessError as exc:
        raise ValueError(
            f"Branch {branch!r} does not exist in this repository."
        ) from exc
    lines = [line for line in output.splitlines() if line.strip()]
    if len(lines) != 1:
        raise ValueError(f"Unexpected ls-remote result for {ref!r}.")
    sha, found_ref = lines[0].split("\t", 1)
    if found_ref != ref or not SHA_RE.fullmatch(sha):
        raise ValueError(f"Unexpected remote ref {found_ref!r} ({sha!r}).")
    return sha


def fetch_pull_request(
    repository: str, pr_number: str, api_url: str, token: str
) -> dict:
    url = f"{api_url.rstrip('/')}/repos/{repository}/pulls/{pr_number}"
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "polypbase-pixel-proof",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        raise ValueError(
            f"Could not read pull request #{pr_number} from {repository} (HTTP {exc.code})."
        ) from exc
    except urllib.error.URLError as exc:
        raise ValueError(
            f"Network error while reading pull request #{pr_number}: {exc.reason}"
        ) from exc


def make_artifact_slug(branch: str, branch_sha: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", branch).strip("-.")
    cleaned = cleaned[:48].rstrip("-.") or "branch"
    return f"{cleaned}-{branch_sha[:12]}"


def resolve_target(
    target: str,
    repository: str,
    *,
    api_url: str = "https://api.github.com",
    token: str = "",
) -> ResolvedTarget:
    raw = target.strip()
    if not raw:
        raise ValueError("Target branch or pull request number is required.")
    if not repository or "/" not in repository:
        raise ValueError("GITHUB_REPOSITORY must be set to owner/repo.")

    pr_number = ""
    match = PR_RE.fullmatch(raw)
    if match:
        pr_number = match.group(1)
        payload = fetch_pull_request(repository, pr_number, api_url, token)
        head = payload.get("head") or {}
        head_full_name = str((head.get("repo") or {}).get("full_name") or "")
        if head_full_name.lower() != repository.lower():
            raise ValueError(
                f"Pull request #{pr_number} comes from {head_full_name or 'a fork'}; "
                "only same-repository branches are allowed."
            )
        branch = validate_branch_name(str(head.get("ref") or ""))
        head_sha = str(head.get("sha") or "")
        if not SHA_RE.fullmatch(head_sha):
            raise ValueError(f"Pull request #{pr_number} has an invalid head SHA.")
        branch_sha = ls_remote_branch(branch)
        if branch_sha != head_sha:
            raise ValueError(
                f"Pull request #{pr_number} head SHA ({head_sha[:12]}) does not match "
                f"origin/{branch} ({branch_sha[:12]})."
            )
    else:
        branch = validate_branch_name(raw)
        branch_sha = ls_remote_branch(branch)

    main_sha = ls_remote_branch("main")
    return ResolvedTarget(
        branch=branch,
        branch_sha=branch_sha,
        main_sha=main_sha,
        pr_number=pr_number,
        artifact_slug=make_artifact_slug(branch, branch_sha),
    )


def write_github_output(output_path: Path, values: dict[str, str]) -> None:
    with output_path.open("a", encoding="utf-8") as handle:
        for key, value in values.items():
            if "\n" in value or "\r" in value:
                raise ValueError(f"Output value for {key!r} cannot contain newlines.")
            handle.write(f"{key}={value}\n")


def load_report(path: Path) -> dict | None:
    return json.loads(path.read_text(encoding="utf-8")) if path.is_file() else None


def analyze_report(
    report: dict | None, expected_cases: set[str] | None = None
) -> ReportAnalysis:
    if report is None:
        return ReportAnalysis(
            0,
            0,
            0,
            {},
            {},
            {},
            {"runner": ["Missing report.json"]},
            sorted(expected_cases or ()),
        )
    counts = {
        str(k): (None if v is None else int(v))
        for k, v in (report.get("counts") or {}).items()
    }
    failures = {
        str(k): [str(item) for item in v]
        for k, v in (report.get("failures") or {}).items()
    }
    missing = {str(item) for item in (report.get("missing") or [])}
    if expected_cases:
        missing.update(expected_cases - set(counts))
    screen_diffs = {
        k: v for k, v in counts.items() if v and v > 0 and not is_print_case(k)
    }
    print_diffs = {k: v for k, v in counts.items() if v and v > 0 and is_print_case(k)}
    print_cases = sum(1 for k in counts if is_print_case(k))
    return ReportAnalysis(
        total_cases=len(counts),
        screen_cases=len(counts) - print_cases,
        print_cases=print_cases,
        counts=counts,
        screen_diffs=screen_diffs,
        print_diffs=print_diffs,
        failures=failures,
        missing=sorted(missing),
    )


def run_visual_phase(frontend_dir: Path, args: list[str]) -> PhaseResult:
    start = time.monotonic()
    width_first: dict[str, float] = {}
    width_last: dict[str, float] = {}
    previous_width: str | None = None

    process = subprocess.Popen(
        ["node", "scripts/visual-baseline.mjs", *args],
        cwd=frontend_dir,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    assert process.stdout is not None
    for line in process.stdout:
        sys.stdout.write(line)
        sys.stdout.flush()
        match = CASE_LINE_RE.match(line.strip())
        if match:
            now = time.monotonic()
            width = match.group(1)
            if width not in width_first:
                width_first[width] = (
                    width_last[previous_width] if previous_width else start
                )
            width_last[width] = now
            previous_width = width

    exit_code = process.wait()
    width_durations = {
        w: round(width_last[w] - width_first[w], 2)
        for w in WIDTHS
        if w in width_first and w in width_last
    }
    return PhaseResult(exit_code, round(time.monotonic() - start, 2), width_durations)


def stage_diff_images(
    baseline_dir: Path,
    run_dir: Path,
    artifact_dir: Path,
    run_label: str,
    differing_ids: list[str],
) -> int:
    staged = 0
    for case_id in sorted(differing_ids):
        target_dir = artifact_dir / "diffs" / run_label / case_id
        target_dir.mkdir(parents=True, exist_ok=True)
        for src, name in (
            (baseline_dir / f"{case_id}.png", "reference.png"),
            (run_dir / f"{case_id}.png", "actual.png"),
            (run_dir / "diff" / f"{case_id}.png", "diff.png"),
        ):
            if src.is_file():
                shutil.copy2(src, target_dir / name)
                staged += 1
    return staged


def format_duration(seconds: float | None) -> str:
    if seconds is None:
        return "—"
    minutes, rem = divmod(seconds, 60)
    return f"{int(minutes)}m {rem:04.1f}s" if minutes >= 1 else f"{rem:.1f}s"


def _phase_time(timings: dict[str, PhaseResult | None], key: str) -> str:
    phase = timings.get(key)
    return format_duration(phase.duration_s if phase else None)


def _width_time(timings: dict[str, PhaseResult | None], key: str, width: str) -> str:
    phase = timings.get(key)
    return format_duration(phase.width_durations_s.get(width) if phase else None)


def render_summary(
    *,
    verdict: str,
    reason: str,
    branch: str,
    pr_number: str,
    main_sha: str,
    branch_sha: str,
    ref_analysis: ReportAnalysis,
    main_repeat: ReportAnalysis | None,
    branch_analysis: ReportAnalysis | None,
    timings: dict[str, PhaseResult | None],
) -> str:
    titles = {
        "pass": "PASS — 0 differing pixels",
        "fail": "FAIL — Branch differs from main",
        "inconclusive": "INCONCLUSIVE — Not a branch failure",
    }
    total_s = sum(p.duration_s for p in timings.values() if p is not None)
    pr_suffix = f" (PR #{pr_number})" if pr_number else ""
    lines = [
        f"## Pixel proof: {titles[verdict]}",
        "",
        reason,
        "",
        "| Field | Value |",
        "| --- | --- |",
        f"| Branch | `{branch}`{pr_suffix} |",
        f"| `main` SHA | `{main_sha}` |",
        f"| Branch SHA | `{branch_sha}` |",
        f"| Cases | {ref_analysis.total_cases} total ({ref_analysis.screen_cases} screen, {ref_analysis.print_cases} print) |",
        f"| Reference (`record-extended --main`) | {_phase_time(timings, 'reference')} |",
        f"| Repeat (`main` vs `main`) | {_phase_time(timings, 'main_repeat')} |",
        f"| Branch (`branch` vs `main`) | {_phase_time(timings, 'branch')} |",
        f"| Total suite time | {format_duration(total_s)} |",
        "",
    ]

    recorded_widths = [
        w
        for w in WIDTHS
        if any(p and w in p.width_durations_s for p in timings.values())
    ]
    if recorded_widths:
        lines.extend(
            [
                "### Per-width durations",
                "",
                "| Width | Reference | `main` vs `main` | Branch vs `main` |",
                "| --- | --- | --- | --- |",
                *(
                    f"| `{w}px` | {_width_time(timings, 'reference', w)} | "
                    f"{_width_time(timings, 'main_repeat', w)} | {_width_time(timings, 'branch', w)} |"
                    for w in recorded_widths
                ),
                "",
            ]
        )

    print_ids = sorted(k for k in ref_analysis.counts if is_print_case(k))
    if print_ids:
        lines.extend(
            [
                "### Print cases (native and popup)",
                "",
                "| Case | `main` vs `main` | Branch vs `main` |",
                "| --- | --- | --- |",
            ]
        )
        for case_id in print_ids:
            rep = main_repeat.counts.get(case_id) if main_repeat else None
            br = branch_analysis.counts.get(case_id) if branch_analysis else None
            lines.append(
                f"| `{case_id}` | {'—' if rep is None else f'{rep} px'} | "
                f"{'—' if br is None else f'{br} px'} |"
            )
        lines.append("")

    def add_diffs(title: str, diffs: dict[str, int]) -> None:
        if not diffs:
            return
        lines.extend(
            [f"### {title}", "", "| Case | Differing pixels |", "| --- | --- |"]
        )
        for case_id, count in sorted(
            diffs.items(), key=lambda item: (-item[1], item[0])
        ):
            lines.append(f"| `{case_id}` | {count} |")
        lines.append("")

    if verdict == "inconclusive" and main_repeat is not None:
        add_diffs(
            "Inconclusive: `main` vs `main` screen differences",
            main_repeat.screen_diffs,
        )
        add_diffs(
            "Inconclusive: `main` vs `main` print differences", main_repeat.print_diffs
        )
    elif branch_analysis is not None:
        add_diffs(
            "Differing screen cases (branch vs `main`)", branch_analysis.screen_diffs
        )
        add_diffs(
            "Differing print cases (branch vs `main`)", branch_analysis.print_diffs
        )

    for label, analysis in (
        ("Reference recording", ref_analysis),
        ("`main` vs `main` repeat", main_repeat),
        ("Branch vs `main`", branch_analysis),
    ):
        if analysis and (analysis.failures or analysis.missing):
            lines.extend([f"### {label} errors", ""])
            if analysis.missing:
                missing_list = ", ".join(f"`{c}`" for c in analysis.missing)
                lines.append(
                    f"- Missing cases ({len(analysis.missing)}): {missing_list}"
                )
            for key, messages in sorted(analysis.failures.items()):
                lines.append(f"- `{key}`: {'; '.join(messages)}")
            lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def _copy_if_file(src: Path, dst: Path) -> None:
    if src.is_file():
        shutil.copy2(src, dst)


def cmd_resolve(_args: argparse.Namespace) -> int:
    resolved = resolve_target(
        os.environ.get("PIXEL_PROOF_TARGET", ""),
        os.environ.get("GITHUB_REPOSITORY", ""),
        api_url=os.environ.get("GITHUB_API_URL", "https://api.github.com"),
        token=os.environ.get("GITHUB_TOKEN", ""),
    )
    pr_part = f" pr=#{resolved.pr_number}" if resolved.pr_number else ""
    print(
        f"Resolved target: branch={resolved.branch} "
        f"branch_sha={resolved.branch_sha} main_sha={resolved.main_sha}{pr_part}"
    )
    if output_file := os.environ.get("GITHUB_OUTPUT"):
        write_github_output(Path(output_file), asdict(resolved))
    return 0


def cmd_run(_args: argparse.Namespace) -> int:
    branch = os.environ["PIXEL_PROOF_BRANCH"]
    branch_sha = os.environ["PIXEL_PROOF_BRANCH_SHA"]
    main_sha = os.environ["PIXEL_PROOF_MAIN_SHA"]
    pr_number = os.environ.get("PIXEL_PROOF_PR_NUMBER", "")
    artifact_dir = Path(
        os.environ.get(
            "PIXEL_PROOF_ARTIFACT_DIR",
            str(REPO_ROOT / ".local-docs" / "pixel-proof-artifacts"),
        )
    )
    artifact_dir.mkdir(parents=True, exist_ok=True)

    if run_git("rev-parse", "HEAD").strip() != branch_sha:
        raise RuntimeError(f"HEAD does not match resolved branch SHA ({branch_sha}).")
    if run_git("rev-parse", "origin/main^{commit}").strip() != main_sha:
        raise RuntimeError(
            f"origin/main does not match resolved main SHA ({main_sha})."
        )

    frontend_dir = REPO_ROOT / "frontend"
    baseline_dir = VISUAL_BASELINE_DIR / f"extended-main-{main_sha[:12]}"
    repeat_dir = VISUAL_BASELINE_DIR / "main-repeat"
    branch_dir = VISUAL_BASELINE_DIR / "branch-head"
    for directory in (baseline_dir, repeat_dir, branch_dir):
        if directory.exists():
            shutil.rmtree(directory)

    timings: dict[str, PhaseResult | None] = {
        "reference": None,
        "main_repeat": None,
        "branch": None,
    }
    print(
        f"::group::1/3 Record extended reference from main ({main_sha[:12]})",
        flush=True,
    )
    ref_phase = run_visual_phase(frontend_dir, ["record-extended", "--main"])
    print("::endgroup::", flush=True)
    timings["reference"] = ref_phase
    ref_analysis = analyze_report(load_report(baseline_dir / "report.json"))
    _copy_if_file(baseline_dir / "report.json", artifact_dir / "reference-report.json")

    repeat_analysis: ReportAnalysis | None = None
    branch_analysis: ReportAnalysis | None = None
    verdict = "inconclusive"
    if ref_phase.exit_code != 0 or not ref_analysis.is_clean:
        reason = (
            "Reference recording of `main` did not complete cleanly. "
            "This run is inconclusive and is not a branch failure."
        )
    else:
        expected = set(ref_analysis.counts)
        print(f"::group::2/3 Compare main against itself ({main_sha[:12]})", flush=True)
        repeat_phase = run_visual_phase(
            frontend_dir, ["compare-extended", "main-repeat", "--main", "--reference"]
        )
        print("::endgroup::", flush=True)
        timings["main_repeat"] = repeat_phase
        repeat_analysis = analyze_report(
            load_report(repeat_dir / "report.json"), expected
        )
        _copy_if_file(
            repeat_dir / "report.json", artifact_dir / "main-repeat-report.json"
        )

        if repeat_phase.exit_code != 0 or not repeat_analysis.is_clean:
            reason = (
                "`main` against itself did not produce 0 differing pixels across all cases. "
                "This run is inconclusive and is not a branch failure; branch comparison was skipped."
            )
            if repeat_analysis.all_diffs:
                stage_diff_images(
                    baseline_dir,
                    repeat_dir,
                    artifact_dir,
                    "main-repeat",
                    list(repeat_analysis.all_diffs),
                )
        else:
            print(
                f"::group::3/3 Compare branch ({branch_sha[:12]}) against main ({main_sha[:12]})",
                flush=True,
            )
            branch_phase = run_visual_phase(
                frontend_dir, ["compare-extended", "branch-head", "--main"]
            )
            print("::endgroup::", flush=True)
            timings["branch"] = branch_phase
            branch_analysis = analyze_report(
                load_report(branch_dir / "report.json"), expected
            )
            _copy_if_file(
                branch_dir / "report.json", artifact_dir / "branch-report.json"
            )
            if branch_phase.exit_code == 0 and branch_analysis.is_clean:
                verdict = "pass"
                reason = (
                    f"Proof passed: `main` vs `main` is 0 and `{branch}` vs `main` is 0 "
                    f"across all {ref_analysis.total_cases} cases "
                    f"({ref_analysis.screen_cases} screen, {ref_analysis.print_cases} print)."
                )
            else:
                verdict = "fail"
                reason = (
                    f"`main` vs `main` was verified at 0, and `{branch}` differs from `main` "
                    f"in {len(branch_analysis.all_diffs)} case(s)."
                )
                if branch_analysis.all_diffs:
                    stage_diff_images(
                        baseline_dir,
                        branch_dir,
                        artifact_dir,
                        "branch-head",
                        list(branch_analysis.all_diffs),
                    )

    summary_md = render_summary(
        verdict=verdict,
        reason=reason,
        branch=branch,
        pr_number=pr_number,
        main_sha=main_sha,
        branch_sha=branch_sha,
        ref_analysis=ref_analysis,
        main_repeat=repeat_analysis,
        branch_analysis=branch_analysis,
        timings=timings,
    )
    payload = {
        "verdict": verdict,
        "reason": reason,
        "branch": branch,
        "pr_number": pr_number,
        "main_sha": main_sha,
        "branch_sha": branch_sha,
        "timings": {k: (asdict(v) if v else None) for k, v in timings.items()},
        "cases": {
            "total": ref_analysis.total_cases,
            "screen": ref_analysis.screen_cases,
            "print": ref_analysis.print_cases,
        },
        "main_repeat_diffs": repeat_analysis.all_diffs if repeat_analysis else {},
        "branch_diffs": branch_analysis.all_diffs if branch_analysis else {},
    }
    (artifact_dir / "summary.json").write_text(
        json.dumps(payload, indent=2) + "\n", encoding="utf-8"
    )
    (artifact_dir / "summary.md").write_text(summary_md, encoding="utf-8")
    if step_summary := os.environ.get("GITHUB_STEP_SUMMARY"):
        with Path(step_summary).open("a", encoding="utf-8") as handle:
            handle.write(summary_md)
    print(summary_md, flush=True)
    if verdict == "inconclusive":
        print(f"::warning::{reason}", flush=True)
        return 1
    if verdict == "fail":
        print(f"::error::{reason}", flush=True)
        return 1
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("resolve", help="Resolve a same-repo branch or PR target.")
    subparsers.add_parser("run", help="Run reference, main repeat, and branch proof.")
    args = parser.parse_args(argv)
    return cmd_resolve(args) if args.command == "resolve" else cmd_run(args)


if __name__ == "__main__":
    raise SystemExit(main())
