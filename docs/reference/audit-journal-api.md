# Audit journal API

This additive API serves Administration History and the personal journal from a
privacy-filtered projection of `AuditLog`. Existing audit endpoints remain
unchanged. The catalogue supplies action codes, groups and translation keys;
clients render `sentence_key` with `facts`, and never receive raw metadata. Only
a row with no catalogue action carries its stored description, sanitised, as
`recorded_text` (see [Older rows](#older-rows)).

## Routes and scope

- `GET /api/accounts/audit-journal/`: returns admin-visible catalogue actions in
  the explicitly selected active institution. Send `X-Organization-Id` even if
  the account administers only one institution or is a superuser. A missing or
  empty header returns `403`; the endpoint never selects an institution by
  default. The account must be an active Admin in the selected institution, or
  a superuser selecting an active institution.
- `GET /api/profile/journal/`: the selected active institution, for the
  authenticated user's own rows only. There is no Person filter. The active
  organization must be selected explicitly.

Authorization is resolved before the adapter runs. The adapter only selects
`AuditLog` rows in that institution, and additionally restricts personal
projection creation to `user_id = request.user.pk`. Box and location lookups and
target-person resolution are institution-scoped. Author names require membership
in the institution unless the author is a superuser, or the row is a declared
`institution_created` audit entry (since an institution creator receives no
membership); the name still requires both first and last name, and e-mail is
never used as a fallback.

A named author also carries `person.key`: 32 lowercase hexadecimal characters,
a keyed digest (the server secret, the institution, and the author) that is
stable for one author inside one institution's journals and differs between
institutions. It is not the user ID or an e-mail, cannot be derived without the
server secret, and costs no query. Two people with the same name have different
keys. Unknown authors, legacy imports, and authors whose account no longer
exists have no key. The key is sent by both journals and the box Journal tab,
and is only used to tell authors apart; it is never stored in the projection.
Counts, people options, filters, and page results all derive from the authorized
visible queryset. Event-time location names stored with a scoped zone ID take
precedence; the current name of that same institution-scoped location is used
only when the audit row has no event-time name. Resolved locations are stored as
scalar snapshots, not foreign keys, so opening a journal does not change the
eligibility of deleting a never-used location. Technical actions remain
classified but have no journal visibility. The mapped legacy `Box archived:`
transitions recorded in July or August 2026 are also hidden from both journals
because they predate launch; no other `Box archived:` row is hidden by this rule.

Location block creation, update, deletion, and location assignment or clearing
are classified by their stable `metadata.event` codes. They appear in the
`environment` group with catalogue sentences, never as legacy generic events.

## Box modifications

`GET /api/boxes/<id>/modifications/` lists selected audit actions across the
box and its merged predecessors, with no date cutoff. The request must select an
active institution through `X-Organization-Id`. Admins and lab technicians can
read the list; viewers receive `403`. A box outside that institution returns `404`.

The response contains `results` in journal row format (without administration
edit controls), `limit`, `total_count`, `has_more`, and `next_cursor`. The total
counts all matching rows, not just the current page; an empty list returns `0`.
Only `limit` and `cursor` apply here. Ordering and disclosure rules, including
foreign-zone masking and DNA proof visibility, are shared with the journal.
Missing projections may be backfilled; this route does not change domain data.

The selected actions are `biological_measurement_corrected`,
`box_movement_corrected`, `box_movement_inserted`, `box_movement_removed`,
`box_identity_corrected`, `box_dna_validation_updated`,
`box_dna_validation_revoked`, and `box_details_updated`. A details edit lists
its changed fields in `details` (`note`, `volume_litres`, `date_entree`), with
an empty volume (`null`) distinct from `"0.00"`. `box_details_updated` is not a
correction: the journal `corrections_only` shortcut does not include it.

## Query parameters

| Parameter | Meaning |
| --- | --- |
| `search` | Up to 200 characters. Terms are ANDed; searches safe projected facts and notes, authorized box current/former codes, species, location, full author name, and the stored description of `legacy_generic` rows. A term containing `@` never matches a description. |
| `type` | Comma-separated catalogue action codes, including `legacy_generic`. |
| `person` | Full author name, Administration only. |
| `shortcut` | `all` (default), `all_except_recorded_measurements`, or `corrections_only`. |
| `period` | `7d` (default), `30d`, `this_month`, `all`, or `custom`. |
| `from`, `to` | Required ISO dates for `period=custom`, inclusive in the supplied display zone. |
| `timezone` | IANA display time zone used for day boundaries; defaults to `UTC`. |
| `limit`, `cursor` | Bounded keyset pagination. Omit `cursor` on the first request; use the returned opaque `next_cursor` to show older actions. Offset pagination is not supported. |

Per-type counts reflect the scoped rows after period, search, shortcut, and
selected-person filters, but before applying `type`. Zero-count catalogue types
are included so clients can disable them. Counts and options never include
another institution or another personal-journal author.

## Synthetic response example

```json
{
  "results": [
    {
      "created_at": "2026-12-14T10:15:00+00:00",
      "person": { "name": "Mina Member", "key": "3f9c0d2a7b6e41c58d0f1e2a3b4c5d6e" },
      "action_code": "biological_measurement_corrected",
      "group": "measurements",
      "sentence_key": "auditActionBiologicalMeasurementCorrectedText",
      "sentence_facts_missing": false,
      "facts": { "boxCode": "JRN-AAA-1.001" },
      "details": {
        "polypes": { "before": 3, "after": 0 },
        "note": "Synthetic correction note"
      },
      "box": {
        "code": "JRN-AAA-1.001",
        "href": "/boxes/JRN-AAA-1.001",
        "formerly": "JRN-OLD-1.001",
        "species": "Aurelia aurita"
      },
      "location": "Journal cabinet",
      "comparison": {
        "available": true,
        "before": { "polypes": 3 },
        "after": { "polypes": 0 }
      },
      "proof_link": null,
      "recorded_text": null
    }
  ],
  "limit": 50,
  "total_count": 1,
  "has_more": false,
  "next_cursor": null,
  "period": "7d",
  "timezone": "UTC",
  "types": [
    {
      "code": "biological_measurement_corrected",
      "group": "measurements",
      "sentence_key": "auditActionBiologicalMeasurementCorrectedText",
      "count": 1
    },
    {
      "code": "legacy_generic",
      "group": "references",
      "sentence_key": "auditActionLegacyGenericText",
      "count": 0
    }
  ],
  "shortcuts": [
    "all",
    "all_except_recorded_measurements",
    "corrections_only"
  ],
  "people": [{ "name": "Mina Member" }]
}
```

Rows are ordered by descending `(AuditLog.created_at, AuditLog.id)`. The signed
cursor carries the timestamp and a keyed digest of the tie-break ID, not the
internal ID itself, and applies a strict less-than condition after resolving the
digest inside the already-filtered queryset. A new row inserted ahead of the
current page cannot shift older rows into a repeated or skipped row. Counts
are evaluated independently on each request and may change as rows arrive;
cursor pages continue strictly after the previous key.

`people` is included only by Administration History. In that endpoint only,
`person` also includes `photo_url` (`null` unless the author has a photo,
is an active non-hidden member of the active institution, and the viewer is an
active member there) and, for an active non-hidden member of the active
institution, `member` (`role`, `role_label`, `is_responsable`,
`organization_name`) for the compact person card. Former members, members
hidden from the team list, unknown authors, and legacy imports omit `member`
and have `photo_url: null`. These fields are resolved in batched read queries
per page and are never stored in the append-only projection. Also in
Administration History only, an
eligible row can include `editable_measurement`: the existing record-entry
or record-update row must contain an explicit integer `measurement_id` that
resolves to a currently existing measurement in the selected institution and
is currently editable by the administrator. The handle contains only `id`,
`box_id`, and `box_code`, which the existing correction flow uses to open the box
and select the record. The box detail supplies the record's editable values. The
handle is resolved for each request and is never stored in the append-only
projection.
The personal journal never includes this field. For unavailable correction
evidence, `comparison` is
`{"available": false, "label_key": "auditComparisonUnavailable"}`. Missing
authors use `{"label_key": "auditPersonUnknownAuthor"}`; only an explicit,
verified legacy restore gets `auditPersonLegacyImport`. The comparison and
person-label objects contain no internal identifier, email, raw description, or
raw metadata. A DNA proof
link is present only if `project_dna_proof_link` confirms the same HTTPS URL is
still the active proof for the institution-scoped box.

## Notes in journal rows

Administration History, the personal journal, and the box Journal tab render
every row with `JournalRow`. A note never sits in the line: it opens from a
`MessageSquareText` bubble (`TextPopover`), as in the box Détails tab. The
bubble has its own slot at the right of the row, just before the "⋮" menu slot.
Both slots keep a fixed width on every row, even when empty, so icons stay
aligned and the menu does not move; personal rows have no menu slot. A row
without a note shows no icon. The slot is 32 px; on touch screens the button is
44 px, with negative block margins so the row keeps its height. On the phone
layout of the box Journal tab the bubble sits on the author line.

The note is read from `details.note` or `details.notes`, and in the box Journal
tab also from the `comparison` sides (`showComparisonDetails`), as before. In
every journal this covers records (entered, initial, CSV, corrected,
reassigned) and box details edits; the box Journal tab also shows the note of
a movement correction from its comparison. The projection sends no note for
other movements or for salinity rows in `details`, so they have no bubble.
`0` is a note; an empty text is not. The reason of a removed movement and proof
links stay in the line. A removed movement shows its date in the interface
format (`formatJournalScalar`) and leaves out an empty reason
(`auditActionBoxMovementRemovedDetailNoReasonText`); a reason `0` is kept.

- The popover title is "Observation" (`observation`) for the `measurements`
  group and manual salinity or temperature actions, and "Note"
  (`auditMetaNote`) otherwise. The button and the dialog are named with the
  title and the row's action (`auditJournalNoteOpen`).
- A changed note shows "Avant" and "Après" (`auditPrevious`, `auditNew`). An
  empty side says `auditValueNotSpecified` in secondary italic text. A
  before/after pair with the same text shows that text alone.
- A changed note (added, removed, or edited) ends the line with "Observation
  modifiée" (`auditJournalObservationChanged`) under the Observation title and
  "Note modifiée" (`auditJournalNoteChanged`) otherwise, alone or after the
  other changes. Its icon is tinted green (`--color-feedback-success` on
  `--color-success-soft`) and its name ends with `auditJournalNoteOpenChanged`.
  An unchanged or first note keeps the neutral icon.
- From 120 characters, or with a line break, the bubble uses the reading
  variant at `--popover-width-reading`; shorter notes use the compact bubble.
  Long words wrap. Focus, Escape, outside click, and focus return are the
  shared popover rules.
- When a search term occurs in the note, the icon keeps a `--color-primary`
  border, also on a green icon, and its name ends with
  `auditJournalNoteOpenMatch` (`auditJournalNoteOpenChangedMatch` for a
  changed note). The server does not say which field
  matched, so the browser compares the search behind the rows shown with the
  same rules as `icontains`: terms split on whitespace, case ignored, accents
  kept.

The projection is unchanged: a stored note longer than 500 characters, or with
a control character such as a line break, an `@`, or `://`, is omitted from the
journal rather than cut, so no journal note is shown as cut.

### Corrected records show only what changed

A correction row carries each changed value as a `{before, after}` pair (from
`modifications`) and each unchanged value as a plain scalar (from `valeurs`);
the box Journal tab adds the `comparison` pairs. For
`biological_measurement_corrected` and `box_movement_corrected`, `JournalRow`
keeps only the known changes in the line, on all three screens:

- a pair whose sides differ (strict comparison, so `3 → 0` and `0 → empty`
  stay distinct), or a count whose `_estime` flag changed, even when both
  counts are equal or the count has no pair;
- the changed note, as "Observation modifiée" or "Note modifiée".

Equal comparison pairs and scalars are left out. A correction with no known
change (older rows) keeps every value, so the line is never empty and never
claims that nothing changed. Entered, initial, CSV, and reassigned records keep
all their values. The location stays at the start of the line.

## Grouped repeated changes

Administration History and the personal journal fold repeated lines in the
browser (`bundleJournalEntries` in `frontend/src/utils/journalBundles.ts`).
The API, the order, the search, the filters, the paging, and every counter are
unchanged; the day headings and "{n} actions chargées" at the end of the list
(`auditJournalLoadedCountMany`) count actions, never groups.

- Only `box_planned_weekday_updated` is folded for now. Another action is added
  with a rule in `BUNDLE_RULES` (what its lines must share and the title key);
  a catalogue correction is never folded.
- Lines fold when they are consecutive in the loaded list, have the same author
  `person.key`, the same action, and the same change (the same new day), each
  less than 10 minutes from the next (9 min 59 s folds, 10 min does not), on
  the same day heading in the display time zone, from 3 lines. A line without a
  key, without its box, or of another action cuts the run.
- The summary line says "Jour de relevé changé pour {n} boîtes"
  (`auditJournalBundlePlannedWeekdayUpdatedText`) with the new day, and the
  old day only when every line had the same one. Its time is the newest line's;
  its title gives the range. It is a native `<details>`/`<summary>`, closed by
  default; opening it shows the normal rows, with their links, notes, and menus.
  The box Journal tab never folds.
- With a search or a filter, only the lines returned are folded. A group opens
  by default when a search term occurs in one of its box codes (current or
  former), with the same rules as the note match.
- Loading older actions can extend the last group: its key is its newest
  line's, so it keeps its place and stays open or closed. A group formed from
  lines already on screen opens, so nothing visible disappears. A new list (a
  filter, search, or period change) starts with every group closed.

## Legacy adapter and migration

The adapter is frozen for this PR: it classifies rows from stable action,
object-type, event, transition, operation, and narrowly defined existing
writer-description patterns. It never returns raw descriptions; see
[Older rows](#older-rows) for the sanitised `recorded_text`. Recognized
patterns map to catalogue action codes when their stored evidence is sufficient;
ambiguous or unsupported legacy rows use the generic translated action. The
mapping coverage is:

| Legacy evidence or recognized presentation pattern | Projection |
| --- | --- |
| `entry` + `box`; exact descriptions `Biological measurement recorded` and `Demo biological measurement entry.`; exact description `Biological measurement accepted from CSV`; `origin=box_creation` | `biological_measurement_recorded` (including the demo description), `csv_biological_measurement_recorded` for the CSV description, or `initial_biological_measurement_recorded` for the stored origin marker |
| `update` + `box`; `Biological measurement edited for ...`, exact date-shaped `Biological measurement for ...`, or integer `measurement_id` | `biological_measurement_corrected`; malformed or unsupported shapes are generic |
| A catalogue code stored by the writer in `metadata.event`, `metadata.catalogue_action.code`, or `metadata.action.code` | That action, only when it exists in the catalogue and its declared `action` and `object_type` match the row |
| Historical reassignment operation or receipt object id `cca_eob_v2_20261016_v3` or `cca_eob_2026_five_measurement_reassignment_v1` | `historical_record_reassigned` or `historical_reassignment_receipt` |
| `update` + `box` with a reviewed identity campaign `operation`, or `Box identity corrected: ...` with `source=historical_import_2026`; `update` rows with `kind` `cla_box_1902_correction` or `identity_reconciliation` | `box_identity_corrected` or `box_identity_correction_receipt` |
| `creation` + `box` `Box created from historical import: ...` with `source=historical_import_2026`; `creation` + `box` with `event=historical_movements_v1` | `box_created` or `historical_movement_reconstructed` |
| `update` + `species` (`Species updated: ...`); `update` + `organization_species_code` (`Species code updated for species ...`); `update` + `organization_provenance_code` (`Country recorded for provenance code`) | `species_reference_updated`, `institution_species_code_changed`, or `provenance_code_country_recorded` |
| Box DNA events `box_dna_validation_added`, `box_dna_validation_updated`, `box_dna_validation_revoked`; explicit planned-weekday or movement-correction event | Matching DNA, `box_planned_weekday_updated`, or `box_movement_corrected` action |
| `Box movement corrected: ...`; `Box moved to ...`; `Box moved on ...` | `box_movement_corrected` or `box_location_recorded`; exact bare `Box moved` is generic |
| `Box created manually: ...` or `Box created automatically: ...`; `action=subculture` + `object_type=box` | `box_created` or `subculture_created` |
| `Box archived: ...`, `Box activated: ...`, `Box deactivated: ...`, `Box reactivated: ...`; `active->inactive`, `inactive->active`, or `pending_review->active/inactive`; historical qualification descriptions | Matching deactivation, reactivation, or qualification action only when the stored transition/status evidence supports it; otherwise generic. Mapped `Box archived:` transitions from July and August 2026 are hidden from both journals |
| `Box planned weekday updated: ...` or explicit `box_planned_weekday_updated` event | `box_planned_weekday_updated` |
| `import` + `box` + `Transfer imported from ...`; `transfer` + `box`; `transfer` + `transfer_envelope` | `box_transfer_imported`, `box_transfer_prepared`, or `transfer_source_package_created` |
| `import` + `historical_correction` with the fixed reassignment marker; database restore description plus a 64-character lowercase SHA-256; box-inventory initialization; measurement-import receipt | `historical_reassignment_receipt`, `historical_data_restored`, `box_inventory_initialized`, or `csv_measurement_import_accepted`; only the well-formed restore receives the legacy-import person label |
| Box donation proposal/cancellation and `export` + `measurements` | `box_donation_proposed`, `box_donation_cancelled`, and `weekly_measurement_exported` |
| Exact account descriptions `Member access created`, `Member access restored`, `Member access updated`, `Member invitation resent`, `Member team visibility updated`, the three Institution Responsable grant/revoke/relinquish labels, and `Password reset from the login page` | Matching member, manager-privilege, or `password_reset` action; restore maps to `member_access_restored` |
| `Thermal zone created/updated/deleted: ...`; `Manual temperature recorded...`; `Manual salinity recorded/updated...` | Matching location or manual-environment catalogue action when the object type agrees |
| `Probe created: ...`, `Probe sampling interval updated`, `iMinilide probe linked: ...` with replacement metadata | Matching probe-created, interval, link, replacement, or replaced action |
| Exact box-reader share creation, invitation delivery/reissue/acceptance, policy-update, and revocation descriptions | Matching `box_reader_share_*` action; `Shared Box data served` is technical and hidden |
| Taxonomy object/action pairs and `Species created/updated: ...`, `Strain created/updated: ...` descriptions for provenance, species, institution species, strain, and codes; `Species code assigned for species ...`; `Institutional species code changed`; `Institution species information enabled: ...` | Corresponding catalogue action when the stored pair or discriminator identifies it; information-enabled rows use `institution_species_enabled_on_strain_creation` when `source=institution_strain_creation` or a numeric `strain_id` identifies strain creation; `source=institution_species_edit` is the hidden `institution_species_enabled_on_edit` side effect, and older standalone associations remain admin-only as `institution_species_enabled_legacy`; early species and strain rows that stored only `object_id` resolve their name from that id inside the institution |
| `Failed login attempt`, `QR scan of ...`, `Box opened: ...`, and `Shared Box data served` | Technical catalogue code; never shown in either journal |
| Exact `Alert resolved: ...` for an `update` + `alert` row | `alert_resolved`; the alert message and internal alert ID are not projected |
| Exact `Weekly biological measurement CSV export`; exact `Organization created/updated/deleted`; exact `Box moved`; unmatched or ambiguous presentation prefixes | `weekly_measurement_exported` for the export pair; otherwise `legacy_generic` because the stored evidence does not establish a more specific catalogue action |

This PR adds the catalogue actions `member_access_restored` and
`alert_resolved`. The restored-member headline has new FR/EN/JA sentences whose
review status is `ai`; `alert_resolved` reuses the existing reviewed
`auditSummaryAlertResolved` sentence and deliberately omits the raw alert message.

The frontend also derives inline summaries from typed measurement, movement,
status, subculture, transfer, account, and environment details. Every exact and
prefix description recognized by `auditPresentation.ts` is covered by the table
above or the generic row; a recognized pattern without sufficient stored
writer evidence stays `legacy_generic`. In particular, bare legacy organization
created/updated/deleted rows without a declared catalogue code stay
`legacy_generic` (new creations written by `create_institution` carry the
declared `institution_created` catalogue code), and a bare `Box moved` has no
destination evidence. Raw English descriptions and raw alert messages are never
returned.

### Shapes found in the code history

Every writer that ever created `AuditLog` rows was traced with `git log -S` and
`-G` over the backend and deployment code, including removed campaign tooling
and raw SQL. No data migration ever wrote audit rows. The shapes that the
adapter did not classify before, and their mapping:

| Shape (`action` + `object_type`, discriminator) | Written by commits | Projection |
| --- | --- | --- |
| `update` + `box`, `operation` of the per-box identity campaigns (`urgent_species_20261015_v1`, `cla_sme_identity_20261027_v2`, `variant_species_boxes_20261103_v1`, `cla_box_1902_identity_20261103_v1`, `cla_box_1902_preservation_20261109_v2`) | `0116019c` to `1dc43ba7` (2026-10-15 to 2026-11-24) | `box_identity_corrected` |
| `update` + `box`, `Box identity corrected: ...`, `source=historical_import_2026` | `0f6fdabd` to `1dc43ba7` (2026-10-05 to 2026-11-24) | `box_identity_corrected` |
| `creation` + `box`, `Box created from historical import: ...`, `source=historical_import_2026` | `0f6fdabd` to `1dc43ba7` | `box_created` |
| `update` receipt, `kind=cla_box_1902_correction` (Python and SQL writers) or `kind=identity_reconciliation` | `c83f1a63`, `a841519a`, `48b07cc9` to `1dc43ba7` | `box_identity_correction_receipt` |
| `update` + `box` per measurement and `import` + `historical_correction` receipt, `operation=cca_eob_2026_five_measurement_reassignment_v1` | `451a4f38` to `e9210280` (2026-11-13 onward) | `historical_record_reassigned`, `historical_reassignment_receipt` |
| `archive` + `box`, `Box archived: ...` with a status change | `0909d071` to `00d8c1a5` (2026-07-16 to 2026-08-27) | `box_deactivated`, hidden from both journals for July and August 2026 |
| `creation` + `box`, `event=historical_movements_v1` (`Historical week-only movement reconstruction accepted`) | `13f9aa10` to `1dc43ba7` (2026-11-05 to 2026-11-24) | `historical_movement_reconstructed` (new) |
| `update` + `species`, `Species updated: ...` | `56cc9979` to `63eeb5b8` (2026-08-06 to 2026-11-24) | `species_reference_updated` (new) |
| `update` + `organization_species_code`, `Species code updated for species ...` | `ce4e66bb` to `c2a9e211` (2026-09-28 to 2026-11-18) | `institution_species_code_changed` |
| `update` + `organization_provenance_code`, `Country recorded for provenance code` | `c2a9e211` to `f4545aa5` (2026-11-18 to 2026-12-07) | `provenance_code_country_recorded` (new) |
| `event` `probe_location_assignment_created` or `probe_location_assignment_ended` | `4c8ad63d` (2026-12-15) onward | Matching catalogue action (declared code) |
| `metadata.catalogue_action` for password reset by e-mailed link, password link request, and session closing | `8dbffb3e` (2026-12-15) onward | Matching catalogue action, hidden from both journals as the catalogue declares |

These shapes stay `legacy_generic` with their `recorded_text`, because their
product meaning is not settled: organization created or updated, the PCA
identity unification box row and its `culture_identity_merge` receipt, the
identity and variant-species reference-preparation receipts, historical
temperature imports and reconfirmations, reviewed test-data cleanup, and the
`Historical 2026 import applied for ...` receipt. Comparison panels for
campaign identity rows show the unavailable comparison, because those rows store
their before and after values in a nested shape.

## Older rows

An older row must never be reduced to "Action recorded" when it holds
information. Two render-time fallbacks apply; both are computed on each request
from the stored projection and the audit row, so existing projection rows need
no refresh:

- **Known action, missing sentence fact.** When a catalogue action lacks a fact
  its sentence needs (for example a box that no longer resolves in the
  institution) and has no `fallback_sentence_key`, the row keeps its action
  code, group, `sentence_key`, and `facts`, and sets
  `sentence_facts_missing: true`. Clients then show the action's own label (the
  same label as the Type filter) instead of the sentence. Available facts are
  also returned in `details` under labelled fields (`global_code` when no box is
  shown, `species_name`, `strain_code`, `location` when it differs from the row
  location, `probe`, `person`, `note`); stored detail values keep precedence.
- **Unknown code or shape.** A `legacy_generic` row keeps the translated generic
  sentence and adds `recorded_text`, the stored `AuditLog.description` as one
  line: whitespace collapsed, control and format characters removed, every token
  containing `@` replaced by `***`, capped at 300 characters with a trailing
  ellipsis. It is `null` for every other row and when nothing remains. This is
  the same description the pre-History Administration audit view showed. The
  personal journal still lists only the user's own rows.

### Coverage report

`audit_journal_coverage` is a read-only command that reports how many rows each
fallback concerns. It computes projections in memory, never writes, and on
PostgreSQL runs in one `REPEATABLE READ, READ ONLY` transaction. It prints
counts, catalogue codes, `AuditLog.action` and `object_type` codes, missing fact
names, and metadata key names (top level and inside `valeurs`, `modifications`,
`before`, `after`). Object types and key names that do not look like code print
as `<other>`. It never prints a description, name, e-mail address, box code,
note, or database identifier; `all` aggregates every institution.

```sh
python manage.py audit_journal_coverage --organization all
python manage.py audit_journal_coverage --organization 123
```

The additive migration creates the projection table and its declared query
indexes, including the author-name index. **It performs no data backfill.** The
append-only `project_audit_journal` management command can pre-project existing
rows per institution after the migration:

```sh
python manage.py project_audit_journal
python manage.py project_audit_journal --organization-id 123
```

It processes missing rows in batches of 500 and is safe to rerun. Journal
requests continue to project new rows lazily; `ignore_conflicts` makes
concurrent projection attempts safe. Projection rows cannot be updated or
deleted through ordinary model calls, and old `AuditLog` rows are not
rewritten. After a deployment that changes the catalogue or this adapter,
`project_audit_journal --rebuild` recomputes the derived fields of existing
projection rows; see [audit journal maintenance](../operations/audit-journal-maintenance.md). Run this command only after the production
migration has completed through the separately reviewed production migration
procedure. This PR does not run a production migration or command.
