# Local pull request workflow

## Set up either PC

Keep the main checkout at `POLYPBASE` under your Windows user profile. With Git
and an authenticated GitHub CLI (`gh`) on `PATH`, update that checkout and add
this line to `$PROFILE` in the PowerShell edition you use:

```powershell
. (Join-Path $env:USERPROFILE 'POLYPBASE\scripts\pr_tools.ps1')
```

To also load `Test-PrTogether` and `Update-PrBranch`, dot-source
`scripts\pr_assembly.ps1` instead: it loads `pr_tools.ps1` itself.

On the old PC, use the same line in Windows PowerShell 5.1. It uses the current
Windows account automatically. If you have older copies of these functions in
your profile, put the line after them or replace those copies yourself.

## Line endings

Every text file is stored with LF line endings on every platform
(`.gitattributes` sets `* text=auto eol=lf`; `*.ps1` stays CRLF). Clones and
worktrees created before this rule may still hold CRLF files: run
`git add --renormalize .` once and commit only if it stages a change, or make
a fresh checkout. Worktrees share the repository's `.gitattributes`, so the
rule applies to all of them at once.

## Write and review

- Use one of the linked worktrees per writer:
  `New-PrWorktree -Name pr-tools -Branch chore/pr-tools`. The helper fetches
  `origin/main`, creates the branch without upstream tracking, and refuses an
  existing path or branch. Add `-Setup` to run `npm --prefix frontend ci` and
  `uv sync` in the new checkout.
- Commit logical steps using [Conventional Commits](../CONVENTIONS.md#commits-and-pull-requests).
  For the first push, run `git push -u origin <branch>` to set tracking to the
  writer branch, never `main`. Then open a draft PR targeting `main`.
  Keep the PR description current with the steps, test results, **Not verified**,
  and **To confirm**. Leave the draft for review when CI is green or blocked.
- Use `Wait-PrChecks 123` to check the current PR head without changing the PR.
  It waits up to 30 minutes by default (`-TimeoutSeconds` and `-PollSeconds`
  override the defaults). It refuses if the head changes; rerun for the new head.
  For each required check it considers only the most recent run on that exact
  head: an older green run does not count while a newer run (for example one
  started by a PR description edit) is still queued or in progress, and a newer
  failure fails the wait.
- Use `Show-PrStatus` for a single read-only view of `main` (short SHA and CI
  state), every open PR, and local worktrees that need attention. It runs
  `git fetch` without `--prune` and never modifies branches, files, or PRs.
  Open PRs are listed with short French labels in priority order (red or
  conflicting, running, unknown or none, green, then Dependabot PRs grouped at
  the end), reusing `Get-PrCheckContexts` and `Get-PrCheckState` so a cancelled
  run followed by a newer run is not shown as a failure. Red CI lines name the
  failed jobs, and any `Do not merge before #N` note in a PR description is
  surfaced. Local worktrees are listed only when they have dirty files,
  unpushed commits, a branch without an open PR, a detached `HEAD`, or an
  unreadable checkout, showing counts and branch names only. Pass `-Copy` to
  put the same plain-text summary in the clipboard without colors or local
  paths. If GitHub is unreachable, `gh` is signed out, or one checkout is
  unreadable, it prints a clear message, reports unknown states as `inconnu`
  (never green), and still shows the remaining sections.

## Test several PRs together

Two PRs can each be green and still break `main` once merged together. Before
merging several PRs in a row, run `Test-PrTogether 307, 314` with the PR
numbers in the planned merge order. It changes neither the main checkout, the
PR branches, nor GitHub; it only runs `git fetch` (without `--prune`).

- It merges `main` and each PR head, in that order, into a temporary detached
  working tree under the system temporary folder, outside the repository. The PR
  heads come from `refs/pull/<number>/head` and must match the heads GitHub
  reports; a PR that moves during the test stops the run.
- Conflicts are reported per PR and per file, and say whether the PR conflicts
  with `main` itself or with the PRs before it. A conflict limited to
  `docs/DECISIONS.md` is resolved in the temporary copy by keeping the rows of
  both sides, and reported as to fix before merge with `Update-PrBranch`. Any
  other conflict excludes that PR from the assembly.
- It then runs the checks that can break by combination: TypeScript, CSS, i18n
  sections, the frontend script tests (`node scripts/run-tests.mjs`), Vitest,
  and the Django migration check. Two migrations with the same number in an
  app, or two leaf migrations, are reported by name. `-Full` adds the Django
  tests on the isolated in-memory SQLite settings of the
  [development and QA guide](development-qa.md#isolated-backend).
- The lock files of the assembly decide the dependencies. An existing
  installation (the main checkout first, then the other local worktrees) is
  reused read-only only when its `package-lock.json`, or its `uv.lock` and
  `pyproject.toml`, are byte-identical and the installation matches them:
  npm's own installation record for `node_modules`, `uv sync --check` for
  `.venv`. The reused `node_modules` is never written to: the temporary copy
  links each package from its own `node_modules` folder, where tool caches
  land. Otherwise `npm ci` and `uv sync --frozen` install into the temporary
  copy.
- The final French summary has at most 15 lines: PRs and commits tested,
  conflicts, each check with its result and duration, a suggested order, and
  a verdict. The full output goes to a log file in the temporary folder whose
  path is shown first and last. `-Copy` copies the summary without that path.
- The temporary working tree is always removed, also after an error or Ctrl+C,
  without following links into reused installations, and nothing else is
  deleted. If the removal fails (for example a file still open), a warning
  names the folder to delete.

## Update a PR from main

`Update-PrBranch 307` merges `origin/main` into the PR branch, in the local
working tree of that PR only. It refuses when that working tree is missing, not clean,
or not at the remote head, and when the PR comes from a fork, is merged or is
closed.

- It merges without rebasing. A conflict limited to `docs/DECISIONS.md` is
  resolved by keeping every row of both sides; the result must contain no
  conflict marker and no exact duplicate row, and a side that changed or
  removed an existing row is left for manual resolution. The merge is then
  committed.
- Any other conflict aborts the merge, leaves the working tree as it was, and lists
  the files.
- It shows the result and asks before pushing. The push is a normal push; a
  refused push is reported and nothing is forced. Declining leaves the merge
  commit local.

## Merge and clean up

Only the product owner merges. From the main checkout, run `Complete-Pr 123`
when the PR is approved. It waits for the required checks, including `ci-ok`, on
that exact head, marks a draft ready, and requests a merge commit with a head
SHA match. It does not bypass branch protection. When a `gh` command fails, its
own error text is printed with the exit code, so a refused merge shows GitHub's
reason. After GitHub confirms the merge,
it switches the main checkout to `main`, pulls with `--ff-only`, and runs cleanup.
If the error comes after the merge, check the PR state before retrying locally.

Preview cleanup with `Remove-MergedWorktrees -WhatIf`, or prompt before each
removal with `Remove-MergedWorktrees -Confirm`. Cleanup only considers worktrees
under `worktrees\POLYPBASE\<name>\POLYPBASE`. It keeps the main checkout, dirty
worktrees, and branches without a merged PR for their exact tip or with commits
missing from `origin/main`. It does not force deletion. If a preview reports a
stale `origin/main`, fetch separately and retry. GitHub deletes merged remote
branches automatically.

## Dependabot

The product owner can preview with `Complete-DependabotPrs -WhatIf`. The real
command processes open Dependabot PRs oldest first. For each PR it posts
`@dependabot rebase`, waits for a different head (10 minutes by default), and
uses the same check and merge rules as `Complete-Pr`. It skips a PR if no new
head arrives or the checks do not pass.

Immediately after a rebase request, `gh pr checks --watch` can report green for
the **old** SHA. On the new SHA, it may say **no required checks reported** before
CI starts. Neither is permission to merge: wait for the new head and its own
required checks. The helpers parse GitHub JSON using `ConvertFrom-Json` instead
of using `--jq` expressions, whose quotes can break in Windows PowerShell.
