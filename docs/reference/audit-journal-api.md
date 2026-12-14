# Audit journal API

This additive API serves Administration History and the personal journal from a
privacy-filtered projection of `AuditLog`. Existing audit endpoints remain
unchanged. The catalogue supplies action codes, groups and translation keys;
clients render `sentence_key` with `facts`, and never receive the stored English
description or raw metadata.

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
visible queryset. Resolved locations are stored as institution-scoped name
snapshots, not foreign keys, so opening a journal does not change the eligibility
of deleting a never-used location. Technical actions remain classified but have no journal
visibility.

## Query parameters

| Parameter | Meaning |
| --- | --- |
| `search` | Up to 200 characters. Terms are ANDed; searches safe projected facts and notes, authorized box current/former codes, species, location, and full author name. |
| `type` | Comma-separated catalogue action codes, including `legacy_generic`. |
| `person` | Full author name, Administration only. |
| `shortcut` | `all` (default), `all_except_recorded_measurements`, or `corrections_only`. |
| `period` | `7d` (default), `30d`, `this_month`, `all`, or `custom`. |
| `from`, `to` | Required ISO dates for `period=custom`, inclusive in the supplied display zone. |
| `timezone` | IANA display time zone used for day boundaries; defaults to `UTC`. |
| `limit`, `offset` | Bounded pagination, parsed by the existing audit pagination helper. |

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
      "proof_link": null
    }
  ],
  "limit": 50,
  "offset": 0,
  "total_count": 1,
  "has_more": false,
  "next_offset": null,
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

`people` is included only by Administration History. For unavailable correction
evidence, `comparison` is
`{"available": false, "label_key": "auditComparisonUnavailable"}`. Missing
authors use `{"label_key": "auditPersonUnknownAuthor"}`; only an explicit,
verified legacy restore gets `auditPersonLegacyImport`. Neither payload contains
an internal identifier, email, raw description, or raw metadata. A DNA proof
link is present only if `project_dna_proof_link` confirms the same HTTPS URL is
still the active proof for the institution-scoped box.

## Legacy adapter and migration

The adapter is frozen for this PR: it classifies rows from stable action,
object-type, event, transition, operation, and narrowly defined existing
writer-description patterns. It never returns raw descriptions. Recognized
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
| Exact account descriptions `Member access created`, `Member access updated`, `Member invitation resent`, `Member team visibility updated`, the three Institution Responsable grant/revoke/relinquish labels, and `Password reset from the login page` | Matching member, manager-privilege, or `password_reset` action; `Member access restored` is generic |
| `Thermal zone created/updated/deleted: ...`; `Manual temperature recorded...`; `Manual salinity recorded/updated...` | Matching location or manual-environment catalogue action when the object type agrees |
| `Probe created: ...`, `Probe sampling interval updated`, `iMinilide probe linked: ...` with replacement metadata | Matching probe-created, interval, link, replacement, or replaced action |
| Exact box-reader share creation, invitation delivery/reissue/acceptance, policy-update, and revocation descriptions | Matching `box_reader_share_*` action; `Shared Box data served` is technical and hidden |
| Taxonomy object/action pairs and `Species created/updated: ...`, `Strain created/updated: ...` descriptions for provenance, species, institution species, strain, and codes; `Species code assigned for species ...`; `Institutional species code changed`; `Institution species information enabled: ...` | Corresponding catalogue action when the stored pair or discriminator identifies it; information-enabled rows use `institution_species_enabled_on_strain_creation` when `source=institution_strain_creation` or a numeric `strain_id` is stored, otherwise `institution_species_enabled_on_edit`; unsupported species-reference updates are generic |
| `Failed login attempt`, `QR scan of ...`, `Box opened: ...`, and `Shared Box data served` | Technical catalogue code; never shown in either journal |
| Exact `Weekly biological measurement CSV export`; `Alert resolved: ...`; exact `Organization created/updated/deleted`; exact `Box moved`; unmatched or ambiguous presentation prefixes | `weekly_measurement_exported` for the export pair; otherwise `legacy_generic` |

The frontend also derives inline summaries from typed measurement, movement,
status, subculture, transfer, account, and environment details. The adapter uses
only the allowlisted stored fields described above; any recognized presentation
pattern lacking a supported writer discriminator deliberately maps to
`legacy_generic`. Raw English descriptions are never returned.

The additive migration creates the projection table and its declared query
indexes, including the author-name index. **It performs no data backfill.** On
first authorized
journal access, missing rows are classified and inserted in bounded batches;
`ignore_conflicts` makes concurrent first requests safe. Projection rows are
append-only, and old `AuditLog` rows are not rewritten. This PR does not run a
production migration. Production migration remains a separate, reviewed
procedure.
