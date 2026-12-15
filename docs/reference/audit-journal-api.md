# Audit journal API

This additive API serves Administration History and the personal journal from a
privacy-filtered projection of `AuditLog`. Existing audit endpoints remain
unchanged. The catalogue supplies action codes, groups and translation keys;
clients render `sentence_key` with `facts`, and never receive raw metadata. Only
a row with no catalogue action carries its stored description, sanitised, as
`recorded_text` (see [Older rows](#older-rows)).

## Routes and scope

- `GET /api/accounts/audit-journal/`: the selected active institution, for an
  active institution administrator. Returns all admin-visible catalogue actions
  in that institution. `X-Organization-Id` is required by the existing active
  organization permission helpers.
- `GET /api/profile/journal/`: the selected active institution, for the
  authenticated user's own rows only. There is no Person filter. The active
  organization must be selected explicitly.

Authorization is resolved before the adapter runs. The adapter only selects
`AuditLog` rows in that institution, and additionally restricts personal
projection creation to `user_id = request.user.pk`. Box and location lookups,
target-person resolution, and author-name projection are institution-scoped.
Counts, people options, filters, and page results all derive from the authorized
visible queryset. Event-time location names stored with a scoped zone ID take
precedence; the current name of that same institution-scoped location is used
only when the audit row has no event-time name. Resolved locations are stored as
scalar snapshots, not foreign keys, so opening a journal does not change the
eligibility of deleting a never-used location. Technical actions remain
classified but have no journal visibility.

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
      "person": { "name": "Mina Member" },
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

`people` is included only by Administration History. In that endpoint only, an
eligible row can also include `editable_measurement`: the existing record-entry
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
| Historical reassignment operation or receipt object id `cca_eob_v2_20261016_v3` | `historical_record_reassigned` or `historical_reassignment_receipt` |
| Box DNA events `box_dna_validation_added`, `box_dna_validation_updated`, `box_dna_validation_revoked`; explicit planned-weekday or movement-correction event | Matching DNA, `box_planned_weekday_updated`, or `box_movement_corrected` action |
| `Box movement corrected: ...`; `Box moved to ...`; `Box moved on ...` | `box_movement_corrected` or `box_location_recorded`; exact bare `Box moved` is generic |
| `Box created manually: ...` or `Box created automatically: ...`; `action=subculture` + `object_type=box` | `box_created` or `subculture_created` |
| `Box archived: ...`, `Box activated: ...`, `Box deactivated: ...`, `Box reactivated: ...`; `active->inactive`, `inactive->active`, or `pending_review->active/inactive`; historical qualification descriptions | Matching deactivation, reactivation, or qualification action only when the stored transition/status evidence supports it; otherwise generic |
| `Box planned weekday updated: ...` or explicit `box_planned_weekday_updated` event | `box_planned_weekday_updated` |
| `import` + `box` + `Transfer imported from ...`; `transfer` + `box`; `transfer` + `transfer_envelope` | `box_transfer_imported`, `box_transfer_prepared`, or `transfer_source_package_created` |
| `import` + `historical_correction` with the fixed reassignment marker; database restore description plus a 64-character lowercase SHA-256; box-inventory initialization; measurement-import receipt | `historical_reassignment_receipt`, `historical_data_restored`, `box_inventory_initialized`, or `csv_measurement_import_accepted`; only the well-formed restore receives the legacy-import person label |
| Box donation proposal/cancellation and `export` + `measurements` | `box_donation_proposed`, `box_donation_cancelled`, and `weekly_measurement_exported` |
| Exact account descriptions `Member access created`, `Member access restored`, `Member access updated`, `Member invitation resent`, `Member team visibility updated`, the three Institution Responsable grant/revoke/relinquish labels, and `Password reset from the login page` | Matching member, manager-privilege, or `password_reset` action; restore maps to `member_access_restored` |
| `Thermal zone created/updated/deleted: ...`; `Manual temperature recorded...`; `Manual salinity recorded/updated...` | Matching location or manual-environment catalogue action when the object type agrees |
| `Probe created: ...`, `Probe sampling interval updated`, `iMinilide probe linked: ...` with replacement metadata | Matching probe-created, interval, link, replacement, or replaced action |
| Exact box-reader share creation, invitation delivery/reissue/acceptance, policy-update, and revocation descriptions | Matching `box_reader_share_*` action; `Shared Box data served` is technical and hidden |
| Taxonomy object/action pairs and `Species created/updated: ...`, `Strain created/updated: ...` descriptions for provenance, species, institution species, strain, and codes; `Species code assigned for species ...`; `Institutional species code changed`; `Institution species information enabled: ...` | Corresponding catalogue action when the stored pair or discriminator identifies it; information-enabled rows use `institution_species_enabled_on_strain_creation` when `source=institution_strain_creation` or a numeric `strain_id` is stored, otherwise `institution_species_enabled_on_edit`; unsupported species-reference updates are generic |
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
writer evidence stays `legacy_generic`. In particular, exact organization
created/updated/deleted descriptions have no matching catalogue action, and a
bare `Box moved` has no destination evidence. Raw English descriptions and raw
alert messages are never returned.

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
concurrent projection attempts safe. Projection rows are append-only, and old
`AuditLog` rows are not rewritten. Run this command only after the production
migration has completed through the separately reviewed production migration
procedure. This PR does not run a production migration or command.
