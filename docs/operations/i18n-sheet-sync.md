# i18n sheet sync

The repository is the source of truth for frontend FR/EN/JA text and review
status. See [Terminology and i18n](../reference/terminology-i18n.md#frontend-review-workflow)
for section files, status sidecars, and source hashes.

## What the export owns

| Tab | What the export rebuilds | What reviewers edit |
|---|---|---|
| `À vérifier` | One row per EN/JA key needing review (`ai` or a stale source hash). Carries over reviewer cells by section, key, and language only if the French source and current translation are unchanged. | `Validation`, `Correction`, `Remarks` only. |
| `À vérifier (sauvegarde)` | Copies the previous review queue before replacing it. The backup stays in the private sheet; no artifacts are uploaded. | Nothing. |
| `Traductions i18n` | Every frontend key, ordered by repository section slug and then key. The French section name appears only on the first row of each group. A translation is `Fait` if its validated status has a matching source hash, `À vérifier` if it needs review, or blank if there is no text. `Correction` is always blank. | Nothing. Submit corrections in `À vérifier`. |
| `Sections` | One row per frontend section. The French name and description come from [`sheet-sections.json`](../../frontend/src/i18n/sheet-sections.json). `included` is `TRUE`; `start_row` / `end_row` and both progress formulas are rebuilt from the group’s inclusive row range. Progress is validated, non-empty translations divided by all keys in the section. | `Remarques` only. Remarks are carried over by exact French section name, not row number. |

An empty repo section has no translation rows: its range cells are blank and
its progress bars show `0%`. Django rows are not rebuilt. The bot never reads or writes cells in `Glossaire`,
`Traductions i18n (archive 2026-11)`, or any other tab. It lists tab metadata only
to find the owned tabs and allocate IDs for missing ones. Keep section display
names stable; if a name changes, manually transfer any old remarks to the new
name before or after the next export.

The exporter reads the owned cells as entered, then re-reads all four owned
tabs and aborts without writing if their values or grid properties changed.
One atomic Sheets `batchUpdate` creates or grows tabs as needed and replaces
their values, padding with blank rows to clear stale content. It uses typed
`userEnteredValue` fields: only the two progress columns in `Sections` use
`formulaValue` (`USER_ENTERED` formula semantics), while every text cell uses
`stringValue` (`RAW` text semantics). Text beginning with `=` is never evaluated.
The re-read is not a lock: Sheets has no conditional update here, so there is
still a small race between the re-read and the write. Keep people out of the
owned tabs during the first rebuild. To recover queue decisions, paste the
backup **as values** over `À vérifier`, then rerun the export.

## Reviewer protocol and import

1. In `À vérifier`, set `Validation` to `Done` (case-insensitive) to approve the
   current text. If needed, enter a replacement in `Correction`; the bot ignores
   a correction without `Done`. `Remarks` stay private and are never imported.
2. A correction must keep exactly the French `{placeholders}`, must not start
   with `=` or contain a middle dot, and must be submitted on the correct
   reviewer-role row. The importer refuses formulas even if the sheet displays
   the formula's result as normal text. Stale rows are skipped; a retired key
   with a replacement is reported as `moved to <key>`, never applied to the new
   key. Review the replacement on its own row.
3. The **i18n sheet import** workflow runs Mondays at 07:23 UTC or on manual
   dispatch from `main`. It reads only `À vérifier` through the read-only Sheets
   scope and runs `import --sheet --apply`. If rows are refused, it publishes
   nothing. The existing i18n delta check still protects previously validated
   wording; a correction blocked by that check needs a separate reviewed change.
4. If there are Git changes, the job creates `i18n/import-YYYYMMDD` (UTC),
   validates the Conventional Commit headline, and pushes the new branch. It
   opens a **draft** PR against `main` using `GITHUB_TOKEN`. The PR lists keys
   and languages, not remarks, names, or correction text. **Accepted replacement
   text is visible in the public PR diff**; never put private material in
   `Correction`. No diff means no branch or PR. If an import PR already exists
   for the day, or an earlier import PR is still open, the bot leaves it alone.
5. The product owner reviews the diff, marks the PR **Ready for review** to
   start CI, and merges only after the required checks pass. The push to `main`
   runs **i18n sheet sync**, which removes newly validated, current-hash entries
   from the queue and shows them as `Fait` in the translations tab.

## Product owner: archive and test before enabling

1. **Leave `I18N_SHEET_AUTOMATION_ENABLED` unset or `false`.** Before the first
   rebuild, duplicate the current `Traductions i18n` tab by hand and name the
   duplicate exactly `Traductions i18n (archive 2026-11)`. Confirm the Django
   rows and old correction cells are present. If you also need Django section
   descriptions or remarks, archive a copy of the old `Sections` tab separately;
   Django rows won't be in the rebuilt `Sections` tab.
2. **Rehearse on a copy of the workbook.** Make a separate copy and share only
   that copy with the test account as needed. From `frontend/` in a clean
   checkout, run `npm ci` and `npm run i18n:sheet-sync -- export --dry-run` first.
   For a live rehearsal with an already-authorized local service-account key,
   set `GOOGLE_APPLICATION_CREDENTIALS` to its path and set
   `I18N_SHEET_SPREADSHEET_ID` to the **copy's** ID in the local process only.
   Run `npm run i18n:sheet-sync -- export --apply`. Check grouping, progress
   formulas, the backup, preserved remarks, and untouched glossary and archive.
   Add a test `Done` in the copy and run
   `npm run i18n:sheet-sync -- import --sheet --dry-run` privately. Inspect the
   plan and confirm the sheet did not change. Use a disposable checkout if
   testing `--apply`; do not commit trial data or upload snapshots. Do not create
   a new GitHub secret for this rehearsal.
3. **Configure GitHub.** In Settings → Secrets and variables → Actions →
   Variables, verify the existing variables below. Under Settings → Actions →
   General, allow GitHub Actions to create pull requests. Do not grant the bot a
   main-branch bypass. To rehearse WIF on the copy, temporarily configure the
   copy's ID, set `I18N_SHEET_AUTOMATION_ENABLED` to `true`, and dispatch from
   `main`. Disable automation and let running jobs
   finish before swapping the ID back. If rehearsing PR creation, use only
   publishable test text, close the test draft without merging, and use a
   different UTC day for the first real import.
4. **First live export and import.** Only after archiving and verifying the copy,
   set `I18N_SHEET_SPREADSHEET_ID` to the live workbook and
   `I18N_SHEET_AUTOMATION_ENABLED` to `true`. Dispatch **i18n sheet sync** on
   `main` and verify the four tabs. Then dispatch **i18n sheet import** on `main`
   after reviewers have entered `Done`. If there are no eligible changes, there
   should be no PR. Otherwise verify that the draft lists only keys and languages
   as review data. Review the public diff, mark it ready, and wait for CI before
   merging. If a push succeeds but PR creation fails, inspect the dated branch
   and open the draft manually if appropriate; the bot does not overwrite that
   branch on retry.

| Repository variable | Value |
|---|---|
| `I18N_SHEET_SPREADSHEET_ID` | ID of the intended workbook. Passed to the reusable jobs as a runtime secret for masking, not stored as a separate GitHub secret. |
| `I18N_SHEET_SYNC_SERVICE_ACCOUNT` | Email of the Sheets service account. |
| `I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER` | Full workload identity provider resource name. |
| `I18N_SHEET_AUTOMATION_ENABLED` | `true` only after the archive step and copy QA. Unset/`false` leaves both live jobs off; the export tests and dry-run remain available. |

Google Cloud must have the Sheets API enabled. Share the intended workbook
with the service account as Editor (the importer requests a read-only token).
The GitHub OIDC provider must restrict access to this repository and
`refs/heads/main`, and the matching principal needs
`roles/iam.workloadIdentityUser` on the service account. If the policy also
restricts `job_workflow_ref`, verify that the two reusable jobs are allowed.
No stored service-account key is needed for either GitHub workflow. Export and
import serialize through the same Actions concurrency group; GitHub may replace
an older *pending* run, but does not cancel an in-progress job.

## Offline checks

From `frontend/`, both commands below use no Google credentials or network:

```sh
node --test scripts/test-i18n-sheet-sync*.mjs scripts/test-i18n-sheet-import-pr.mjs
npm run i18n:sheet-sync -- export --dry-run
```

The export dry-run prints the three repo-built grids and explains the backup and
remarks carry-over. It never fetches live data. `--previous` accepts an optional
local review-queue fixture for a carry-over preview. For an offline import, use
`npm run i18n:sheet-sync -- import --from <snapshot.json> --dry-run`; add
`--apply` only on a disposable checkout if testing file writes. Fixture data
lives in `frontend/scripts/fixtures/i18n-sheet-sync/`. A local `import` only
changes the working tree; the scheduled workflow is what publishes draft PRs.
