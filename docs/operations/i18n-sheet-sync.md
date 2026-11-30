# i18n sheet sync

The bot syncs the FR/EN/JA review queue to one tab of the existing Google review
spreadsheet, and a human runs the import back into the repository. Read
[Terminology and i18n](../reference/terminology-i18n.md#frontend-review-workflow)
first for the section files (`frontend/src/i18n/sections/`), the status files
(`frontend/src/i18n/status/`), and the `ai` / `validated` semantics.

## What syncs

On every run the export builds the queue from the repository: every
`(key, language)` whose status is `ai` (reason `AI text`), or whose source text
changed since validation, i.e. a `source_sha256` mismatch (reason
`source changed`). Validated rows with a matching hash are never sent back.
JA rows go to the `japanese-reviewer` role, EN rows to the `english-reviewer`
role. Roles only; never write people's names.

The queue is written only to the bot-owned tab `À vérifier` of the existing
spreadsheet. Columns: `section`, `key`, `language`, `reason`, `FR source`,
`current text`, `reviewer role`, then the three reviewer columns `Validation`,
`Correction`, `Remarks`. On each run the tab rows are rebuilt from the repo and
the reviewer columns are carried over by `(key, language)` only when the FR
source and the current text are unchanged; a row whose text changed loses its
old `Done`. Other tabs are never read or written by the writer.

The write is a single `values.update` padded with blank rows up to the previous
row count, so the tab ends up containing exactly the new rows: no stale row
survives below them and one call either lands whole or not at all. Before
writing, the tab is re-read; if it changed since the first read, the run aborts
without writing anything (exit code 1) and the next run retries. Concurrent
workflow runs queue instead of cancelling each other
(`cancel-in-progress: false`), and the spreadsheet id is never printed in logs
(masked).

## Backup of the reviewer columns

Reviewer cells (`Validation`, `Correction`, `Remarks`) can contain anything,
including names, so they must never leave the private spreadsheet. The
repository is public and Actions artifacts are downloadable by any signed-in
GitHub user, so the workflow uploads nothing. Instead, before each write the
export copies the previous `À vérifier` cells into a second bot-owned tab,
`À vérifier (sauvegarde)`, in the same spreadsheet. The backup tab is created
when missing and fully overwritten on every run (padded with blank rows so no
stale backup row survives). The export writes only these two bot-owned tabs;
`import` never reads the backup tab. To restore by hand: open the spreadsheet,
copy the cells of `À vérifier (sauvegarde)`, paste them as values over
`À vérifier`, then re-run the export (or wait for the next run) so the bot
columns are rebuilt around the restored reviewer columns.

## Google Cloud setup checklist (product owner)

1. In the Google Cloud project, enable the **Google Sheets API**.
2. Create a service account, for example
   `polypbase-i18n-sync@<project-id>.iam.gserviceaccount.com`.
3. Create a **workload identity pool** and a **GitHub OIDC provider** in it,
   with the attribute condition `repository: <owner>/<repo>` restricted to this
   repository, and audience
   `//iam.googleapis.com/projects/<project-number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`.
4. Grant the service account the `roles/iam.workloadIdentityUser` role on the
   pool (or on the provider).
5. Share the **existing** review spreadsheet with the service account email as
   **Editor**. The spreadsheet id never changes and is not a secret.
6. Set these **repository variables** (Settings, Actions, Variables) with no
   real values in documentation:

   | Variable | Meaning |
   |---|---|
   | `I18N_SHEET_SPREADSHEET_ID` | Id of the existing review spreadsheet |
   | `I18N_SHEET_SYNC_SERVICE_ACCOUNT` | Service account email from step 2 |
   | `I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER` | Full provider resource name from step 3 |

   With Workload Identity Federation no key and no secret are stored in
   GitHub: the workflow uses `id-token: write` and exchanges the Actions OIDC
   token through STS and IAM Credentials. A service-account key file is only
   supported for manual runs on a developer machine, via
   `GOOGLE_APPLICATION_CREDENTIALS`, and is never committed.

## Workflow behavior

`.github/workflows/i18n-sheet-sync.yml` runs on push to `main` and on manual
dispatch. A test job runs the unit tests
(`node --test scripts/test-i18n-sheet-sync.mjs`) and a credential-free export
dry-run. The sync job runs the writer (`export --apply`) only when all three
repository variables above are set; otherwise it runs `export --dry-run` and
exits successfully, so an unconfigured repository stays green.

## Reviewer protocol

- Work only in the `À vérifier` tab and only in the three reviewer columns.
  The `À vérifier (sauvegarde)` tab is bot-owned; never edit it.
- Set `Validation` to exactly `Done` (case-insensitive) when the text is
  approved as shown in `current text`. Optionally write a `Correction` and
  `Remarks`.
- A `Correction` only counts together with `Validation: Done`; without `Done`
  the import lists it as "correction waiting for Done" and changes nothing.
- A `Correction` replaces the text; it must keep exactly the same
  `{placeholders}` as the FR source and must not start with `=` (cells are read
  with the FORMULA render option, and formulas are refused), otherwise the
  import refuses it.
- The bot columns (`section` through `reviewer role`) are rewritten on every
  run; do not edit them.

## Running the tools

From `frontend/`, with `--dry-run` as the default everywhere (no Google call,
no file write):

```sh
# Print the exact rows and planned changes (no Google call)
npm run i18n:sheet-sync -- export --dry-run

# Rebuild the tab in the spreadsheet (needs credentials)
npm run i18n:sheet-sync -- export --apply

# Import reviewer decisions from the sheet into the section and status files
npm run i18n:sheet-sync -- import --sheet --apply

# Or import from a saved tab snapshot (no Google call)
npm run i18n:sheet-sync -- import --from snapshot.json --apply
```

The export writer reads and writes only the two bot-owned tabs (`À vérifier`
and `À vérifier (sauvegarde)`), creating them when missing (detected from the
spreadsheet's sheet titles, never from another tab's cells). `import --sheet`
is read-only: it never creates a tab, never reads the backup tab, and never
writes to the spreadsheet; if the main tab is missing it reports that and
exits non-zero, so run the export first. The import command prints a diff summary of every change,
updates the section and status files in the working tree, and never commits or
opens a PR; a human reviews the diff, then commits. Import rules: `Done` with
no correction marks the row `validated` with the current source hash and the
reviewer role; a `Correction` together with `Done` replaces the text and is
marked `validated`; corrections that drop or add `{placeholders}`, start with
`=`, contain a middle dot, or come from the wrong reviewer role are refused; a
correction without `Done` is listed as "correction waiting for Done"; stale
rows (source or text changed since the export) and unknown keys are skipped and
reported.

Test fixtures with fake keys only live in
`frontend/scripts/fixtures/i18n-sheet-sync/` and drive
`frontend/scripts/test-i18n-sheet-sync.mjs`.
