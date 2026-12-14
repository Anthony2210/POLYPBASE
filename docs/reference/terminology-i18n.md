# Terminology and FR / EN / JA translations

Read this reference when working on user-visible text, i18n, or domain terms. See the [frontend reference](frontend.md#internationalization) for runtime behavior.

Use the confirmed product vocabulary below and the current catalogs. The [legacy translation review archive](../archive/translation-review.md) preserves historical review evidence, including decisions based on the “Traduction Polypbase” workbook. The archive and workbook do not drive current edits; earlier proposals are not approvals.

## A. Confirmed product vocabulary

| Concept | FR | EN | Exact context |
|---|---|---|---|
| Institution | Structure | Institution | The institutional entity (`Organization`) only, not every use of the word “structure.” Existing FR strings that say “institution” are not automatically rewritten. |
| Transplant | Repiquage, repiquer | Transplant (to transplant, transplanted, a transplant) | Biological operation that distributes polyps from a parent box to child boxes (`SubcultureEvent`). Use the form that fits the context. |
| Record | Relevé | Record | Biological record for a box: counts of polyps, ephyrae, and strobilae. At most one per box per ISO week. |
| Measurement | Mesure | Measurement | Temperature and salinity: a manual measurement or a timestamped probe reading. Never a biological record. |
| Access | Accès | Access | The right to access an institution. |
| Membership | Appartenance | Membership | An account's membership in an institution, with a role (`OrganizationMembership`). |
| Read-only role | Lecteurs | Read-only mode | An actual user role (`viewer`, read-only access). The EN label is accepted as is. |
| Manager privilege | Responsable | Manager (approved wording in G33) | An additional Admin privilege (`role=admin`, `is_responsable=True`), not a fourth technical role. Relinquishing it preserves the Admin role. |
| Box status `pending_review` | À vérifier | Pending | Label for this status only (`Box.Status.PENDING_REVIEW`), where the context refers only to that status. |

Rules:

- **Permission denials (permanent product rule).** Every visible permission-denial message asks the user to contact an administrator, in each interface language: “Merci de contacter un administrateur.” / “Please contact your administrator.” Do not add the request if it is already present, do not detail the missing permissions, and do not add it to an error that is not an authorization denial (validation, conflict, business rule, or technical error). This wording rule does not change backend authorization semantics.
- **Record ≠ Measurement.** Biological counts: Record. Temperature and salinity: Measurement. Never replace a word globally without checking what the key actually displays. The “Mesures” audit family covers both and is labeled “Records and measurements” in English.
- **Transplant and technical identifiers.** `subculture`, `SubcultureEvent`, `subcultureAction`, and similar names remain code identifiers and are not renamed. The English word “Subculture” never appears in user-visible text for this operation.
- **Access ≠ Membership.** Deactivating a membership removes access to that institution only.
- **Product roles**: Admin (Administrateurs), Technicien (Techniciens), Lecteur (Lecteurs), plus the Responsable privilege. The Django superuser is not a product role.
- **Missing data and zero**: `0` is a measured value and retains its digit (“0 polyps”, ポリプ0). “Inconnu / Unknown”, “Non renseigné”, and “Aucun relevé / No records” indicate missing data. This is never `0`.

Examples:

| Correct | Incorrect | Why |
|---|---|---|
| Latest record (biological record) | Latest measurement | Counts: Record |
| New salinity measurement | New salinity record | Salinity: Measurement |
| Save this transplant / Only an active box can be transplanted. | Save this transplanting / Subculture saved | Use the form that fits the context, not “Subculture” |
| Transfer between institutions | Transfer between organizations | Entity: Institution |
| Manual temperature for {zone} recorded | Transplant created from {code} | Meaning and variable of the FR key |
| Demote to Read-only mode | Promote to Read-only mode | Demotion; the role label is accepted |
| Ce compte ne peut pas créer de repiquage. Merci de contacter un administrateur. | Ce compte ne peut pas créer de repiquage. | Permission denial without a request to contact an administrator |

## B. Approved translations to preserve

- **Japanese**: The Japanese reviewer approved the 1,384 historical JA translations marked “Fait.” Never overwrite, normalize, retranslate, or automatically “align” approved Japanese, even to apply a rule from section A. Adaptations of that wording require an explicit decision and are never applied automatically. The 59 React keys independently reviewed by AI in the 2026-11-04 batch were not human-approved and did not resolve deferred questions; see the [historical Japanese provenance note](../archive/2026-11-traductions/provenance-japonaise.md). When a React key has no JA entry, the interface shows EN.
- **G36 glossary**: Lecteurs / Read-only mode / 閲覧専用 stays as is.
- **Historical workbook**: a Correction cell is a reviewer comment, not an approved value. Do not change or infer approval from historical evidence.
- **Reference Japanese values**, already approved: 容器 (box), 測定記録 (biological record), 測定値 (measurement), 移植 (transplant), 機関 (institution as an entity), 系統 (strain), 系譜 (lineage), 設置場所 (location), 現在の設置場所 (current location), 設置期間 (location period). Citing them does not reopen them for review.

## C. Key-specific exceptions

| Key | Language | Value to keep | Do not |
|---|---|---|---|
| `overviewEmpty` | EN | No living box to display. | Replace Living with Active |
| `movementKindUnclassified` | EN | Provenance not established (protected current application wording) | Automatically replace with Origin unknown (historical worksheet) |
| `adminZoneTypeCabinet` | FR / EN | Emplacement / Rack | Align with Armoire, Location, or Cabinet |
| `historicalTemperaturePeriod` | FR / EN | Mesuré pour la période : / Measured for the period: | Use “Période disponible” / “Available date range” (retired): the key precedes the week for a historical temperature |
| `auditValuePendingReview` | EN | Needs review (protected current application wording) | Replace with To be checked (historical worksheet) or Pending: the label is shared by box status and historical temperature status |
| G36 Lecteurs | EN / JA | Read-only mode / 閲覧専用 | Propose Viewer or 閲覧者 |
| Other uses of “À vérifier” | all | depends on context | Align with Pending: `auditMetaNeedsAttention` (a record requiring attention) and review actions are different concepts |

The current values `Provenance not established` and `Needs review` were recorded in the legacy register (T019/T022, then T764/T763) and are protected in `frontend/scripts/test-i18n-catalogs.mjs`. `Origin unknown` and `To be checked` reflect the historical worksheet, not a decision to replace the wording in the application. Any alignment requires a new explicit decision.

Do not import wording automatically from historical evidence or resolve discrepancies without a decision. `adminZoneTypeCabinet` was aligned with Emplacement / Rack by the product owner's explicit decision (2026-10-28).

## D. Unresolved language choices

Do not treat these as normative. Reuse the current approved value and raise the question with the product owner.

- English wording still proposed in `translation_review_queue.csv` (status other than `confirmed_product_decision`): none is approved.
- Japanese adaptations requiring new wording: movement provenance, 継代 / 移植 on an audit key, 機関 / 所属機関, the term for transfers between institutions, 撤去 for the end of a period, last known location, JA terms for Appartenance and Accès, and the request to contact an administrator in Django's transplant denial message.
- Institution or Working institution for the active institution workspace (`organizationMenuTitle`); “Non renseigné” or “Non fourni”; `auditMetaMembershipId` (“Identifiant accès” refers to a membership).

Django’s `Provenance non établie` uses “Provenance not established” in English, matching `movementKindUnclassified`. Japanese provenance wording is pending review.

## Separate implementation tracking

The request to contact an administrator has already been applied in FR/EN to `boxActivateForbidden` and `manageErrorResponsableRequired` since B02 (register T058/T065 and T062/T069). B09 then adjusted the EN Manager wording for the latter (T707) without removing the request. The current catalogues and `frontend/scripts/test-i18n-catalogs.mjs` cover these denials: do not describe them as still needing correction.

The overall audit of visible permission-denial messages (frontend and Django messages returned by the API) is incomplete; B02 does not establish full compliance. `manualTemperatureForbidden` (EXCLU section of the worksheet) remains a candidate for review in a dedicated task. Distinguish each case from a validation or business-rule error before changing the text.

## New or ambiguous terms

1. Look up the key, the code that displays it, and the domain context ([domain reference](../INDEX.md)). The FR word alone is not enough.
2. Reuse a term from section A or B if it covers exactly that meaning.
3. Otherwise, do not invent product or scientific terminology: ask the product owner. New Japanese wording remains unresolved.
4. Add new copy in FR, EN, and JA through i18n, preserve placeholder names and counts (`{zone}`, `{count}`, etc.), and do not use the middle dot. Identify entries by exact key, not by line number or matching text.

## Frontend review workflow

From `frontend/`, use `npm run i18n:find -- <key or text>`. It searches keys and FR/EN/JA values for case-insensitive substrings. It reports the section file and line, values, review statuses, and any stale source. For example:

```sh
npm run i18n:find -- overviewEmpty
npm run i18n:find -- "No living box to display."
```

Before adding a new key, search existing entries with `npm run i18n:find --`. Reuse an existing key when both wording and meaning fit (check call sites: a noun versus a verb, a count label versus a column header, or a grammatical gender or plural difference is not a duplicate). Create a new key only when no existing key fits. `npm run check:i18n-sections` rejects any undeclared FR + EN duplicate; a deliberate duplicate must be listed with a one-line reason in [`duplicate-exceptions.json`](../../frontend/src/i18n/duplicate-exceptions.json).

Edit the key in its owning `frontend/src/i18n/sections/<section>.ts` file and its review record in the matching `frontend/src/i18n/status/<section>.json`. Add keys in sorted order and provide FR, EN, and JA for new copy. For a wording correction, check all three values in that same entry, update those that need to change, and preserve approved text unless the correction is explicit. The legacy catalog may still omit JA. Each FR and EN value and each present JA value must have a status record. The original French inventory was backfilled as `validated`; new or agent-edited French wording starts at `ai`. If you add or rename a section, run `npm run i18n:generate-index` and update its [sheet metadata](../../frontend/src/i18n/sheet-sections.json). Keep its French display name stable unless the product owner has approved moving its sheet remarks. Maintain the review workbook's human section order by slug in [`sheet-section-order.json`](../../frontend/src/i18n/sheet-section-order.json); do not use display names or row numbers.

| Status | Required fields | Meaning |
|---|---|---|
| `ai` | `status`, `source_sha256` | Use for new or changed translations that have not been human-validated. Do not add a `reviewer` field. |
| `validated` | `status`, `source_sha256`, `reviewer` | The exact translation and source were approved by the relevant reviewer: `french-reviewer` for FR, `english-reviewer` for EN, or `japanese-reviewer` for JA. |

`source_sha256` is the lowercase, 64-character SHA-256 hex digest of the exact UTF-8 **string value**, not the commit, file, or string literal syntax. Hash FR itself for the FR record, FR for the EN record, and EN for the JA record. Include whitespace, punctuation, and placeholders exactly; do not trim, normalize, or add quotes, a newline, or a BOM to the value being hashed.

A source change makes the old digest stale. `npm run i18n:find --` marks it `(stale source)` and the section checker warns without failing on that mismatch alone. The warning does not change the rendered value or status. Recheck the translation with the appropriate reviewer rather than refreshing an approval hash without review.

If an authorized edit changes a previously `validated` translation value outside the exceptions below, set it back to `ai`, remove `reviewer` and any `sheet_text_sha256`, and hash its exact current source. The delta check rejects unexplained deletion of validated values.

- **Sheet import:** Reviewers edit wording in their language tab and select OK to approve. An accepted French correction returns EN and JA to `ai`. French removal requests are listed separately in the draft PR. Reviewer notes stay in the workbook. An imported replacement for a previously validated value can stay `validated` only with verified bot provenance for the exact import commit, a `sheet_text_sha256` matching the exact replacement text, the correct reviewer role, and a current `source_sha256`. A hash in a hand-edited review record is not proof of bot provenance. See the [sheet sync guide](../operations/i18n-sheet-sync.md#reviewer-workflow).
- **Exact product-approved exceptions:** The historical Japanese revisions and the manual reviewer batch use separate exact fingerprints in the checker. The manual batch binds the old and new wording and source for each approved key and language. Neither exception approves future edits or establishes automated Sheet provenance.

Use `common.ts` only for copy with the same meaning and context. A registered merge must preserve all three rendered values, including the English fallback when JA is missing. Inherit validated status only from a matching reviewed entry, retaining its reviewer and source hash. Do not generate missing JA or refresh stale approvals as part of a merge. For a registered dead-key removal, check consumers and document the exact deletion in a reviewed batch. [`key-retirements.json`](../../frontend/src/i18n/key-retirements.json) records old key → common key or `removed` for future Sheet reporting. `removalFingerprints` bind intentional dead-key deletions to their baseline entries; the file does not create runtime aliases. See the [deduplication batch report](../archive/frontend-i18n-dedupe.md) for the comparison command and review decisions.

## Usage checks

From `frontend/`, `npm run check:i18n-usage` inventories statically detectable usages. A flagged key is not permission to remove it: check dynamic access, conditional workflows, and explicit exceptions. Run the [i18n QA checks](../operations/development-qa.md#i18n-checks) after editing.

## Copy lint

`npm run check:i18n-copy` from `frontend/` lints user-facing copy that looks AI-written or breaks consistency. By default it checks only new or changed keys versus the merge base of `HEAD` and `origin/main` (same base as the section delta check); `--all` reports the whole catalog. Verified renames into `common.ts` may preserve an existing missing-JA fallback; that is a warning, not new untranslated copy. Output is one line per issue — `path:line: key.language rule (severity): hint` — followed by counts per rule. Warnings never change the exit code; the only hard errors are on new keys (below). The unit tests live in `frontend/scripts/test-i18n-copy.mjs` and run with `npm run test:i18n` (CI picks them up through `npm run test:all`, which discovers every `scripts/test-*.mjs`).

| Rule | Severity | What it flags |
|---|---|---|
| `length` | warning | More than 60 chars for a label, 140 for help text |
| `banned-phrase` | warning | Phrases from `frontend/scripts/i18n-copy-banned-phrases.mjs` |
| `middle-dot` | warning | U+00B7 `·` in any language (also a hard error in `check-i18n-sections.mjs`) |
| `missing-language` | error on new keys, warning in `--all` | A new key without FR, EN and JA |
| `placeholders` | error on new keys, warning in `--all` | `{placeholders}` differing from FR (also a hard error in `check-i18n-sections.mjs`) |

Keys are named `<section><noun><role suffix>`, so the lint classifies by suffix: keys ending in `Help`, `Hint`, `Description`, `Tooltip`, `Note(s)`, `Message`, `Intro`, `Summary`, `Text`, `Warning`, `Error`, `Forbidden`, `Empty`, `Banner`, `Notice`, `Info`, `Caption` or `Details` get the 140-char help limit; every other key (including `Title`, `Label`, `Placeholder` and unsuffixed keys) gets the 60-char label limit. Unsuffixed sentence keys therefore fall under the label limit; if a section cannot tell them apart, report that instead of guessing.

Banned phrases live in one data file, `frontend/scripts/i18n-copy-banned-phrases.mjs`: add one `{ phrase, languages, why }` entry per phrase. Matching is case-insensitive, treats typographic apostrophes as plain ones, and respects word boundaries; `languages` restricts a phrase to specific catalog languages. The list covers AI-sounding filler ("n'hésitez pas", "en toute simplicité", "veuillez noter que", "feel free to", "please note that", "seamless", "effortlessly") and legal-sounding wording — "subject to" / "soumis", plus the usual legal register ("conformément à", "pursuant to", "in accordance with", …).

The lint never edits catalog text. Run `node scripts/check-i18n-copy.mjs --all` for a report over the whole catalog; fix only the keys you are already touching.
