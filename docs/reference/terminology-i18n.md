# Terminology and FR / EN / JA translations

Read this reference when working on user-visible text, i18n, or domain terms. See the [frontend reference](frontend.md#internationalization) for runtime behavior.

## Glossary

The [repository glossary](../../frontend/src/i18n/glossary.json) is the source of truth for domain vocabulary. Read it before writing user-facing text. Add each new domain term in the same PR with review status `ai`. Check the key and its call sites before choosing a term: words that look alike can describe different concepts. Ask the product owner about unresolved terminology rather than inferring approval from the [historical review archive](../archive/translation-review.md).

Use a stable `id` per concept and grammatical form, a `domain`, one term per language (`fr`, `en`, `ja`), English `context` and `usage`, and a `forbidden` list (empty if no variants are known). Each language has a `review` record. Hash exact UTF-8 strings: `source_sha256` hashes FR for FR and EN, and EN for JA; `text_sha256` hashes that language's own term. Use `validated` only with an `evidence` citation to a current, validated catalog key that uses the term with that meaning. The guard checks that the cited key has a non-stale validated value in the same language and that it contains the term. Glossary approval does not change catalog review statuses or grant permission to rewrite approved copy.

### Glossary guard

Run `npm run check:i18n-glossary` from `frontend/`. CI and `scripts/dev.ps1 check` run the same guard. It compares React sections and Django FR/EN/JA PO strings with the `origin/main` merge base, including local edits. A forbidden variant in a new or edited value, or in a context that newly makes it invalid, fails. Existing violations are listed as warnings. A key, language, glossary entry and variant identify each finding; a single key may have several findings. The guard does not change copy or infer approval.

- A rule names a `language` and literal `forms` (list inflections explicitly). `when` is optional: exact `keys`, French phrases in `fr`, or whole French labels in `frExact` match if any applies. `frUnless` masks occurrences of `fr` triggers inside excluded French phrases. `outsideKeys` stands alone and applies everywhere except the listed contexts.
- Matching ignores case, common apostrophe variants, and placeholders, including named printf formats such as `%(x).1f`. FR and EN match at word boundaries; JA matches substrings. `unless` masks occurrences inside allowed phrases in the rule's language. `wholeValue` restricts the match to an entire label. Use exact noun phrases or label matches when a bare word is also a verb, as with `record` in the physical-measurement rule. `allowed` can provide more specific replacement guidance than the canonical term alone.
- Django keys use `django:gettext:<msgid>` for ordinary singular messages, `django:gettext-context:` followed by the JSON array `[msgctxt, msgid]` for contextual singular messages, or `django:gettext-plural:` followed by `[msgctxt, msgid, msgid_plural, index]` for plural forms. Absent context is `null`. Only explicit nonempty translations are checked; a `msgid` is not treated as French when the French translation is missing.
- Per-key exceptions go only in [glossary-exceptions.json](../../frontend/src/i18n/glossary-exceptions.json). Specify the exact `key`, `language`, glossary `term` ID, forbidden `form`, exact value `text_sha256`, and a one-line `reason`. Use an exception for a flagged ordinary sense of `organization` or `aquarium`, or for a compound like `画面移動` that describes screen navigation, not a transfer. A wording edit does not inherit the exception. An existing protected value does not justify a broader exception.
- Suggestions are non-blocking: a newly used word is a candidate if it is also a standalone label, occurs in at least three catalog keys in that language, and is not already covered by the glossary. This is a heuristic, not a way to detect every new domain term; the contributor rule still applies.

## Copy rules beyond the glossary

- **Permission denials:** Every visible permission denial asks the user to contact an administrator, in each interface language. Do not duplicate the request, detail the missing permissions, or add it to validation, conflict, business-rule, or technical errors. This does not change backend authorization. Existing FR/EN examples include `boxActivateForbidden` and `manageErrorResponsableRequired`. Coverage is not exhaustive; `manualTemperatureForbidden` still needs a dedicated review.
- **Zero and missing data:** `0` is a measured value and retains its digit. Missing-data labels are never substitutes for zero.
- **Approved copy:** Do not rewrite approved Japanese to conform to a glossary rule. Historical corrections are not approvals. Keep the existing key-specific protections for `overviewEmpty`, `movementKindUnclassified`, `adminZoneTypeCabinet`, `historicalTemperaturePeriod`, and `auditValuePendingReview`; check the catalog and its tests before editing. The mixed audit family covers both biological records and physical measurements; check `auditFamilyMeasurements` rather than applying a single-domain rule. The membership ID label and the Japanese movement provenance wording still need separate decisions.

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
