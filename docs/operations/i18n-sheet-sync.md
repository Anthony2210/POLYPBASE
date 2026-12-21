# i18n sheet sync

The repository is the source of truth for frontend FR/EN/JA text and review status.
Keep live automation disabled until the workbook copy rehearsal is complete.
See [Terminology and i18n](../reference/terminology-i18n.md#frontend-review-workflow).

## Workbook layout

| Tab | Reviewer | Source | Editable columns |
|---|---|---|---|
| `🇯🇵 To review` | Japanese | English | OK, Text to edit, Note |
| `🇬🇧 To review` | English | French | OK, Text to edit, Note |
| `🇫🇷 À relire` | Product owner | — | OK, Texte à modifier, Note |

The columns are decision, where in the app, source (English and Japanese tabs
only), editable text, length / max, and note. Instructions are in English on
the Japanese and English tabs and in French on the French tab. The counter shows
rows still awaiting a decision. Length updates on edit and turns red above the
copy lint limit of 60 characters for labels or 140 characters for help text.

The queue sorts by section priority (`daily`, `administration`, then `rare`) in
[`sheet-sections.json`](../../frontend/src/i18n/sheet-sections.json), then by
[`sheet-section-order.json`](../../frontend/src/i18n/sheet-section-order.json),
then by key. Screen headings mark consecutive rows with the same screen label
in a section. The bot looks up each key’s source-file usages in the bilingual
[`sheet-screens.json`](../../frontend/src/i18n/sheet-screens.json) component map.
Unmapped usages use the localized section title. Multiple screens can appear on one row.

`Traductions i18n` is the protected full reference. It keeps archive key order
and column widths where available. `Sections` keeps section ranges, progress,
and editable section remarks. The hidden `Traductions i18n (sauvegarde)` preserves
the pre-write reference for one sync cycle. Sync leaves `Glossaire` and the
archive tabs untouched and does not rebuild Django rows.

## Migration and protection

On the first sync, the bot matches edited text, unimported `Fait` decisions, and
remarks by key. A valid approval carries over as checked. An old or unproven
approval carries over for recheck. The old shared remark is copied into each
language’s note, and the original stays in the reference. If the older
`À vérifier` queue exists, sync reconciles it before removing it. Conflicts
and unmatched work abort the rebuild. Reconcile them privately before retrying.
After migration, removed keys with reviewer work move to `Retirées de l'app`
in the reference. Retired entries are excluded from import.

Before the first rebuild, the bot reconciles every reference row whose key is
not in the repository, using [`key-retirements.json`](../../frontend/src/i18n/key-retirements.json):

- a renamed key's correction is added to the current key's cell note as
  `<old key>: <correction>`; corrections from multiple old keys are joined.
  The correction never replaces editable text, and old approvals are never
  carried as checked;
- only keys beginning with `django:` are Django rows and skipped; local, inline,
  retired, and other unknown keys follow the reviewer-work checks below;
- a retired or unknown key with no correction and no remark is skipped and
  listed in the sync report, so a bare `Fait` status is not blocking;
- a retired or unknown key with a correction or a remark aborts the rebuild and
  is listed with its section.

The first sync refuses to run unless the archive tab (`Traductions i18n
(archive 2026-11, avant bot)`, or the fallback `Traductions i18n (archive
2026-11)`) is present. Rows that carry no reviewer work are left out of the
rebuilt tabs because the archive keeps the full old reference.

The bot temporarily locks all existing tabs it will update, replace, or delete,
then rechecks the inputs. A change or lock failure aborts the rebuild. The batch
is atomic and the bot releases temporary locks on failure. The next serialized
Actions run clears a crashed Actions lock. Local sync waits 30 minutes before
taking over a leftover lock. Keep local applies and automation separate.
**Workbook owners bypass protection. Pause all edits during a sync.** Preserve
cell notes when copying or recovering reviewer rows because notes on the screen
column contain their identity and baseline.

## Reviewer workflow

1. Open your language’s tab and check the wording against the source, where
   shown. Keep placeholders intact and avoid formulas and middle dots.
2. Edit the text in place and tick **OK** in the English or Japanese tab when
   you finish. In French, choose **OK** to approve or **À supprimer** to ask
   for removal. A removal request lists the key and its repository usages in
   the draft PR for an agent to review. Import never deletes code.
3. Leave an unfinished edit unchecked. Sync keeps it by key and retains notes
   even after an approved row leaves the queue. Notes stay in the workbook.
4. After the approved import merges, the next nightly or manual sync removes
   completed rows. A changed source resets the affected decision and preserves
   the edited text for another review.

## Import and publication

The protected notes on the screen column store the key, language, and the exact
source and target hashes from export. English approval requires the current French
source. Japanese approval requires the current English source and unchanged French
context. A French correction resets both dependent reviews. Approvals against an old
baseline or against a source changing in the same import are skipped. A corrected
text propagates to other keys only when language, previous text, and French source
all match. Explicitly corrected twins with different replacement text are reported
as conflicts and are not overwritten. Propagated corrections keep the corrected
entry's review status, including validated Japanese only when this exact twin rule
matches.

1. **i18n sheet import** runs Mondays at 07:23 UTC and on manual dispatch. The
   read-only Sheets request fetches decisions, row identity, and target text from the
   three reviewer tabs. A refused entry prevents publication.
2. The bot opens a draft against `main` for eligible translation changes or valid
   removal requests. The draft summary includes keys and languages, lists propagated twin keys
   beside their originating correction, and includes repository usage locations
   for removals. **Accepted replacement text is public in the PR diff.**
   If a dated or earlier open import PR exists, the bot leaves it alone.
3. The product owner reviews the diff and confirms exact-head bot provenance before
   marking the draft ready. Edits to previously validated wording still require the
   matching reviewer role, current source hash, and exact replacement fingerprint.
4. **i18n sheet sync** runs nightly at 02:23 UTC (03:23 or 04:23 in Paris) and
   on manual dispatch.

## Product owner rehearsal on a copy

1. Keep `I18N_SHEET_AUTOMATION_ENABLED` unset or `false`. Duplicate the original
   reference as `Traductions i18n (archive 2026-11, avant bot)` and retain the
   archive with its Django rows, key order, and widths. The older archive title
   `Traductions i18n (archive 2026-11)` is accepted as a fallback. Archive old
   section remarks separately if needed. Copy the workbook for rehearsal.
2. From `frontend/`, run the offline checks. Share only the copy with the test
   account. In a local rehearsal process, point `I18N_SHEET_SPREADSHEET_ID` at
   the copy and `GOOGLE_APPLICATION_CREDENTIALS` at the authorized local key.
   Run `npm run i18n:sheet-sync -- export --apply`. Check migrated edits, decisions
   and notes, priority, screen groups, length warnings, counts, frozen headers,
   the hidden backup, and the untouched archive and glossary.
3. Verify with a regular editor that only the three reviewer inputs are writable
   and the reference is protected. Rehearse as owner separately and pause edits
   during sync. Exercise all three languages, including an unchecked edit, a checked
   correction, a note, and a French removal request. Use a disposable checkout for
   `import --sheet --apply`, or preview privately with `import --sheet --dry-run`.
   Check that stale approvals are skipped after changing a source in the checkout.
   In a repeat export, check that merged approvals disappear and pending edits and
   notes survive. Check that a conflicting migration aborts without writing.
4. If rehearsing Actions publication, use the copy ID and publishable synthetic text
   only. Confirm that a removal-only draft can open without translation changes and
   lists usages. Close any test draft and return automation to disabled before
   switching the workbook ID. Keep trial data, notes, snapshots, and credentials
   private. Enabling live automation is a separate rollout decision.

| Repository variable | Value |
|---|---|
| `I18N_SHEET_SPREADSHEET_ID` | ID of the intended workbook. Passed to the reusable jobs as a masked runtime secret. |
| `I18N_SHEET_SYNC_SERVICE_ACCOUNT` | Email of the Sheets service account. |
| `I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER` | Full workload identity provider resource name. |
| `I18N_SHEET_AUTOMATION_ENABLED` | Unset or `false` leaves both live jobs off and permits offline tests and dry runs. |

Enable the Sheets API and share the copy with the service account as Editor. The
importer requests a read-only token. Restrict the GitHub OIDC provider to this
repository and `refs/heads/main`, with `roles/iam.workloadIdentityUser` on the
service account. If it restricts `job_workflow_ref`, allow the two reusable jobs.
Allow GitHub Actions to create pull requests without granting a main-branch
bypass. Export and import serialize through the same Actions concurrency group.

## Offline checks

From `frontend/`:

```sh
node --test scripts/test-i18n-sheet-sync*.mjs scripts/test-i18n-sheet-import-pr.mjs
npm run i18n:sheet-sync -- export --dry-run
```

The export dry run prints headers, group counts, and row counts. Import planning
uses synthetic fixtures for twin propagation and does not require live Sheet access. Add
`--previous <snapshot.json>` for a local main-tab snapshot with `values`,
`reviewNotes`, and the `archiveTitle` of the archive tab, or a migrated workbook
snapshot with the same reference fields and a `reviewers` object keyed by
reviewer-tab title. For offline import, use
`npm run i18n:sheet-sync -- import --from <snapshot.json> --dry-run` with that
`reviewers` object. Each tab has `values` and `reviewNotes` arrays. Local import
can apply changes on a disposable checkout and does not publish a PR.
