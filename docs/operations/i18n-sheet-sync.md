# i18n sheet sync

The repository is the source of truth for frontend FR/EN/JA text and review
status. See [Terminology and i18n](../reference/terminology-i18n.md#frontend-review-workflow)
for section files, review records, and source hashes. The live workbook has not
been verified for this rollout. Keep automation disabled until the archive and
copy checks below are complete.

## Workbook layout and sync

| Tab | What sync does | What reviewers edit |
|---|---|---|
| `Traductions i18n` | Rebuilds the frontend catalog with one row per key. This is the only translation review tab. The main tab freezes the header and the first two columns, groups rows by section, and provides FR, EN, and JA status dropdowns. | FR (`C`), EN (`E`), or JA (`H`) for wording; `D`, `F`, or `I` for its status; `G` (`Correction`) for free remarks. |
| `Sections` | Rebuilds descriptions, ranges, and progress. Progress counts non-empty translations marked `Fait` against all keys in the section. Empty sections have blank ranges and `0%` progress. | `Remarques` only. Sync matches them by exact French section name, not row number. |
| `Traductions i18n (sauvegarde)` | Keeps one hidden generation: a copy of the main tab immediately before the latest rebuild, when a main tab already exists. The next sync replaces it. It stays in the private workbook. | Nothing. |

Section order comes from the human-maintained list of slugs in
[`sheet-section-order.json`](../../frontend/src/i18n/sheet-section-order.json).
Unlisted sections go last, sorted by slug. Names and descriptions come from
[`sheet-sections.json`](../../frontend/src/i18n/sheet-sections.json). Within
sections, sync uses the archive's key order and appends unlisted keys in sorted
order. It also reads the archive's column widths for the main tab. It prefers
`Traductions i18n (archive 2026-11, avant bot)` and accepts the older short title
`Traductions i18n (archive 2026-11)` as a fallback. Sync does not mutate either
the archive or `Glossaire`. It does not rebuild Django rows.

Before removing the legacy `À vérifier` and `À vérifier (sauvegarde)` tabs,
sync migrates pending review work. It uses the legacy queue first, with its
backup as a fallback for matching keys. It moves legacy proposed wording into
the appropriate language column and carries remarks into `F`. If decisions
conflict or reviewer work cannot be matched safely, reconcile them before
retrying. Pending text is kept by key; if its source changes, the status resets
to `À vérifier` so a reviewer can check that text against the new source.

Sync protects the working tab for the bot alone, rechecks its inputs, and
aborts if protection cannot be acquired or the inputs changed. It releases the
protection even on failure. The next Actions run removes protections left by a
crashed Actions run; local runs wait 30 minutes before taking over a leftover
lock. Do not overlap local applies with automation. Workbook owners still bypass
Sheets protection and must pause edits during sync; so should anyone editing
`Sections` or the legacy tabs during migration.

One atomic batch backs up the old main tab, rebuilds the layout, and removes the
legacy review tabs. Only generated progress cells are formulas. Removed keys
with reviewer work or an unknown review history move to `Retirées de l'app` and
are never imported or deleted by the bot. If recovery is needed, pause
sync and inspect the hidden backup before it is replaced. Preserve cell notes
when recovering pending reviews; a values-only copy drops their baseline.

## Reviewer workflow

1. In `Traductions i18n`, review or correct wording directly in FR (`C`), EN (`E`), or JA (`H`); keep keys and bot notes intact.
2. Set the matching status (`D`, `F`, or `I`) to `À vérifier` before an unfinished edit, `Fait` after review, or `Refusé` to decline.
3. A French correction imported as `Fait` sends that key’s EN and JA back to `À vérifier`.
4. Use `G` (`Correction`) for remarks only. Remarks stay in the workbook and are never imported.
5. Keep placeholders unchanged; do not enter formulas, text starting with `=`, or middle dots.

## Import and publication

The bot's private notes on `C`, `E`, and `H` store the baseline for each key and
language: exact source and translation hashes, plus the exported status. EN is
reviewed against FR and JA against EN. Import rejects approval against an old
source; a missing or invalid baseline cannot authorize an import. When the
source changes, review the retained text again and mark it `Fait` only after
checking the new source. A retired key is reported as moved or removed, never
applied to its replacement. Review the replacement on its own row.

1. **i18n sheet import** runs Mondays at 07:23 UTC or on manual dispatch from
   `main` when automation is enabled. It reads `Traductions i18n` using the
   read-only Sheets scope, skips column `G`, and runs `import --sheet --apply`
   against the checkout. If rows are refused, it publishes nothing.
2. If there are Git changes, it pushes `i18n/import-YYYYMMDD` (UTC), records
   bot provenance on the exact commit, and opens a **draft** PR against `main`
   using `GITHUB_TOKEN`. The PR summary lists keys and languages, not remarks
   or correction text. **Accepted replacement text is visible in the public PR
   diff.** No diff means no branch or PR. If an import PR for the day already exists
   or an earlier import PR is still open, the bot leaves it alone.
3. For previously validated wording, the import exception requires verified bot
   provenance, a fingerprint of the exact approved replacement, the matching
   reviewer role, and a current source hash. Other edits return to `ai`, except
   for the [existing exact-match Japanese exception](../reference/terminology-i18n.md#frontend-review-workflow).
4. The product owner reviews the diff, marks the PR **Ready for review** to
   trigger CI, and merges only after the required checks pass. The push to
   `main` runs **i18n sheet sync**, which reflects the merged text and status in
   the main tab.

## Product owner: archive and test before enabling

1. **Leave `I18N_SHEET_AUTOMATION_ENABLED` unset or `false`.** Before the first
   rebuild, duplicate the original `Traductions i18n` tab by hand and name the
   duplicate exactly `Traductions i18n (archive 2026-11, avant bot)`. Confirm
   the Django rows, old correction cells, key order, and widths are present.
   If you need Django section descriptions or remarks, archive a copy of the
   old `Sections` tab separately. Retain the archive after migration; the hidden
   backup is not a substitute for it.
2. **Rehearse on a copy of the workbook.** From `frontend/` in a clean checkout,
   run `npm ci` and pass the [offline checks](#offline-checks) first. Share only
   the copy with the test account as needed. For an authorized
   rehearsal, set `GOOGLE_APPLICATION_CREDENTIALS` to an existing local
   service-account key path and `I18N_SHEET_SPREADSHEET_ID` to the **copy's**
   ID in the local process only. Run `npm run i18n:sheet-sync -- export --apply`.
   Check key order, widths, grouping, progress formulas, pending texts and
   remarks, the hidden backup, legacy tab removal, and the untouched archive
   and glossary. Edit a test FR, EN, or JA cell, mark it `Fait`, and run
   `npm run i18n:sheet-sync -- import --sheet --dry-run` privately. Check that
   the planned import does not take remarks and does not change the workbook.
   Use a disposable checkout to test import `--apply`. Do not commit trial data,
   upload snapshots, or create a GitHub secret for this rehearsal.
3. **Configure GitHub.** In Settings → Secrets and variables → Actions →
   Variables, verify the existing variables below. Under Settings → Actions →
   General, allow GitHub Actions to create pull requests. Do not grant the bot a
   main-branch bypass. To rehearse WIF on the copy, temporarily configure the
   copy's ID, set `I18N_SHEET_AUTOMATION_ENABLED` to `true`, and dispatch from
   `main`. Disable automation and let running jobs finish before swapping the
   ID back. If rehearsing PR creation, use only publishable test text, close
   the test draft without merging, and use a different UTC day for the first
   real import.
4. **First live export and import.** Only after archiving and verifying the copy,
   set `I18N_SHEET_SPREADSHEET_ID` to the live workbook and
   `I18N_SHEET_AUTOMATION_ENABLED` to `true`. Dispatch **i18n sheet sync** on
   `main` and repeat the layout and migration checks. Then dispatch **i18n sheet
   import** on `main` after reviewers have selected `Fait`. If there are no
   eligible changes, expect no PR. Otherwise verify that the draft lists only
   keys and languages as review data. Review the public diff, mark it ready,
   and wait for CI before merging. If a push succeeds but publication fails,
   inspect the dated branch and verify provenance before proceeding. The bot
   does not overwrite that branch on retry, and manually opening a draft does
   not establish bot provenance.

| Repository variable | Value |
|---|---|
| `I18N_SHEET_SPREADSHEET_ID` | ID of the intended workbook. Passed to the reusable jobs as a runtime secret for masking, not stored as a separate GitHub secret. |
| `I18N_SHEET_SYNC_SERVICE_ACCOUNT` | Email of the Sheets service account. |
| `I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER` | Full workload identity provider resource name. |
| `I18N_SHEET_AUTOMATION_ENABLED` | `true` only after archiving and copy QA. Unset or `false` leaves both live jobs off; the export tests and dry-run remain available. |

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

The export dry-run prints the planned layout, not cell contents. It does not
contact Google. Add `--previous <snapshot.json>` to preview carry-over from an
optional local main-tab snapshot. For offline import, use
`npm run i18n:sheet-sync -- import --from <snapshot.json> --dry-run`. Use a
main-tab snapshot with the `values` and `reviewNotes` arrays; keep real snapshots
private. Add `--apply` only on a disposable checkout to test file writes. Local
import never publishes a PR.
