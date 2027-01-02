# Boxes, lifecycle, and locations

## Identifiers: Local ID and Global ID

Despite its technical name, `Box.global_code` is the institution's **Local ID** (the `AAA-BBB-X.YYY` code). It is neither renamed nor changed. The **Global ID** is a permanent UUID that identifies the same physical Box across institutions: the `BoxGlobalIdentity` registry (unique `global_id`) and the nullable `Box.global_identity` foreign key (`global_id` column). Several institutional records can reference the same identity. The database allows at most one live record (`merged_into IS NULL`) per institution and identity.

- Allocation: only `create_automatic_box` and `create_subculture` allocate a Global ID. Each child receives a new identity. Reassigning Species/Strain does not change the Global ID. Historical imports, Transfer v1, and other technical creation paths leave it `NULL`.
- Permanence: once assigned, the Global ID cannot be changed or cleared (`Box.save()` + SQL triggers); the registry is immutable.
- `NULL` means “not initialized,” never “a different physical Box.” Migration `cultures.0022_box_global_identity` initializes only Boxes whose creation by the application is proven (automatic creation receipt or quantitative transplant allocation), excluding merges and Transfer v1 imports. Historical Boxes remain `NULL` until their physical continuity is established (e.g. SME → SSP candidates, merges, transfers).
- Page links use `/boxes/global/<uuid>` and new QR codes encode `/bac/<uuid>/`. Both use `BoxGlobalIdentity.global_id`, not the donation chain's UUID or the institution's Local ID, so the URLs do not change between holders. The page resolver (`GET /api/boxes/global/<uuid>/`) and browser scan (`POST /api/boxes/global/<uuid>/scan/`) resolve the unmerged Box row in the active institution only. A retired Global ID follows explicit same-institution merges to the surviving row. Unknown, out-of-scope, and unresolved identities get the same `404`. The scan records the existing scan audit only after successful resolution.
- `global_id` is read-only in list and detail responses. Boxes without an assigned Global ID retain their Local ID page URL and numeric QR target; opening the page or printing a label never allocates one. `check_data_health` reports unmerged boxes without a Global ID as a warning and separately warns when an ownership episode's Box and donation chain disagree on the Global ID.
- Old `/bac/<numeric id>/`, `/boxes/<numeric id>`, and `/boxes/<code>` links remain supported. An exact current or historical Local ID takes precedence over the numeric page fallback. Numeric and Local ID resolution still follow authorized merge aliases.
- Transfers v1/v2: out of scope; no identity propagation is implemented. **Superseded by the [December 7, 2026 donation decisions](imports-exports-transfers.md#whole-box-donations-between-institutions)** for a completed donation.
- Local ID history: `BoxLocalIdAlias` stores multiple confirmed former codes without renaming Boxes or replacing `previous_global_code`. Exact lookup, search, and audit links follow explicit merges within the active institution; conflicts fail closed. `local_code` remains a non-unique legacy/source label, not the operational Local ID. Contract, migration `0023_box_local_id_alias`, protected rollback, and validation limits: [`../box-local-id-history.md`](../archive/sources-fusion/box-local-id-history.md).

**Donation scope (December 7, 2026 decision).** Permanent links are implemented independently of the remaining donation decisions. They resolve a holder's existing representation; they do not combine history across institutions or change transfer, return, or Local ID reservation rules. See [DECISIONS.md](../DECISIONS.md) and [donations](imports-exports-transfers.md#whole-box-donations-between-institutions).

## Label box collection

`GET /api/boxes/?view=labels` uses the ordinary collection's active-institution read scope, filters, ordering, and pagination. It returns only box IDs, codes and status, institution ID, species ID and scientific name, strain code and localized display name, and the visible current location's ID and name. Foreign strain names and foreign locations remain masked. The default `/api/boxes/` response is unchanged.

Fetch all pages without a status filter: only active boxes can be added from the Labels view, but a previously selected inactive box remains printable if it is still within scope. The Labels view, PDF print, and SVG export use the same QR image from the existing protected route. Only the encoded scan URL changes; label geometry and text are unchanged.

Each box in the label collection also exposes `to_print` and `to_print_reason`. A box needs a new print when it has no confirmed print, or when the text printed since its last confirmation changed: Local ID, species name, or localized strain name. The QR destination is deliberately excluded, so initializing or changing the permanent QR identity alone does not request a reprint. The reason is prioritized as `new_box`, `code_changed`, `species_changed`, then `strain_name_changed`.

The UI cannot verify the printer's output. After print preparation succeeds and the browser print dialog closes, the user confirms all labels, chooses the labels that printed, or declines. `POST /api/boxes/labels/printed/` accepts a request UUID and a distinct set of box IDs; the server rechecks write permission and active-institution scope, stores the last confirmation time, user, and per-field text fingerprint, and writes one catalogue-backed audit row with the confirmed count. Repeating the same request UUID and payload is idempotent. An empty confirmed set records a zero-count confirmation but changes no box state. Failed or cancelled print preparation never submits a confirmation.

## Boxes and statuses

`Box` is the main culture unit. Its `global_code` is unique in the database. Django enforces the rules below, mainly through the services in `backend/apps/cultures/services.py`. Views and the frontend must not reimplement them.

| Status | Meaning and current transitions |
|---|---|
| `pending_review` | A box from historical data, labeled “À vérifier” (“Pending”). A review can set it to `active` or `inactive`; the normal workflow does not return it to this state. |
| `active` | A box being tracked. Normal manual creation requires an active zone in the same institution. |
| `inactive` | Tracking has stopped. No new records are accepted; an authorized user can still correct an existing historical record. |
| `transferred` | The box left the institution through a donation. Its history here is read-only: see [Transferred boxes](#transferred-boxes). No route sets this status yet. |

Do not infer status from location alone or from the latest record date. Inventory suggestions are guidance, never automatic transitions.

## Deactivation, status review, and reactivation

Deactivating an active box requires the reason specified by the model. It closes current location periods, clears the `Box.thermal_zone` pointer, and preserves history. When reviewing a historical box and setting it to `inactive`, the reviewer can explicitly indicate that the reason and end date were not recorded, without inventing a comment, reason, or date.

Reactivating an inactive box requires an explicitly selected active zone in the same institution. This opens a new location period; the old location is never restored automatically.

Historical status review from `pending_review -> active` exceptionally allows a box with no location. This exception does not apply to normal manual creation or reactivation. Such a box must remain identifiable as active with no location until one is assigned explicitly.

### Inactive-status repairs

`plan_inactive_status_repair` previews one exact inactive audit in the active
institution. `apply_inactive_status_repair` takes the same selection and the
preview fingerprint. The service revalidates the Admin and the plan under the
local ID registry, box, movement, and location-period locks, in that order.
Existing historical writers share the registry and box lock. The transaction
writes the changed state and one `box_inactive_status_repaired` receipt; it does
not change existing audit rows. The receipt is visible in the journals and box
Modifications, but is not a journal correction.

The preview returns the exact before/after box, period, movement, and audit
changes. A same-location repair joins the periods and relinks the next movement
when its endpoints are proven. Only the origin link and revision change; the
receipt records the link before and after. A different-location repair retains
the original reactivation timestamp and author, proves the next departure by
the same rule, and refuses an occupied Paris ISO week. The repaired qualification
starts on the recorded Paris date, with the period stored from UTC midnight so
UTC daily temperatures do not show the location on the previous date. A corrected
stop date is the last tracked day, inclusive; the period closes at the following
Paris midnight.

#### Repair routes

Three routes expose the service; the box Details tab uses them (see
[Repair screen](#repair-screen)). Each requires the
`X-Organization-Id` header, looks the box up in that institution first (another
institution's box, or a merged source box, is `404`), then requires an Admin of
it or a platform superuser (`403 inactive_repair_forbidden`) before any repair
query. Responses are `no-store`.

- `GET /api/boxes/<box_id>/inactive-status-repairs/` lists the box's lifecycle
  events that have a repair today: `audit_id`, `transition`, Paris `date`, and
  `operations` (`cancel_deactivation`, `cancel_pair`, `qualify_active`,
  `extend_to_date`). Each option is a full service plan, so this is a separate
  read and not part of the box detail or lists, which keep their query budgets.
  The probe uses today for `extend_to_date` (the latest end meets the fewest
  records and transplants) and any active location for `qualify_active`; the
  preview of the exact date or location still decides.
- `GET .../inactive-status-repairs/preview/?stop_audit_id=&operation=` with
  `end_on` (`YYYY-MM-DD`) for `extend_to_date` or `zone_id` for
  `qualify_active` writes nothing, audits and session included. It returns the
  `fingerprint` and an explanation: `status.before` and `status.after` (status,
  location, `deactivated_on`, stop reason), `events` (each lifecycle audit
  `removed` or `changed`, with its instant), `periods` (`changed`, `removed` or
  `created`, with location and instants), and `movements` (the reactivation
  `removed` or `reclassified`, and the next departure `relinked` or
  `unchanged`, with its unchanged date, locations and note). After
  `extend_to_date`, `deactivated_on` is the last tracked day and the period
  ends at the following Paris midnight. Locations are named only inside the
  institution.
- `POST .../inactive-status-repairs/apply/` takes the same selection as JSON
  integers and the `expected_fingerprint`, and returns `receipt_id`,
  `operation`, `stop_audit_id`, `fingerprint` and `replayed`. A changed history
  returns `409 inactive_repair_stale`. The same caller repeating an applied
  request gets `200` with `replayed: true` and the original receipt; nothing is
  written again. Another admin repeating it gets `409 inactive_repair_stale`.

Refusals return `code` and `detail`, plus the blocking fact with its date when
there is one:

| Code | Status | Facts |
|---|---|---|
| `inactive_repair_invalid` | 400 | Missing or malformed selection or fingerprint. |
| `inactive_repair_zone_invalid` | 400 | None: the location is never echoed. |
| `inactive_repair_end_invalid` | 400 | `stopped_on`, `latest_end_on` |
| `box_transferred` | 409 | None. |
| `inactive_repair_merged`, `inactive_repair_unproven`, `inactive_repair_stale` | 409 | None. |
| `inactive_repair_pair_required` | 409 | `blocking_event` (`audit_id`, `transition`, `date`) |
| `inactive_repair_movement_conflict` | 409 | `blocking_movement` (`id`, `kind`, `date`) |
| `box_movement_week_conflict` | 409 | `conflicting_movement_id`, `iso_week_start`, `iso_year`, `iso_week`, `blocking_movement` |
| `inactive_repair_historical_movement` | 409 | `blocking_historical_movement` (`id`, `iso_year`, `iso_week`, `week_start`) |
| `inactive_repair_record_conflict` | 409 | `blocking_record` (`id`, `date`, `week_start`, `temporal_precision`) |
| `inactive_repair_transplant_conflict` | 409 | `blocking_transplant` (`id`, `date`) |

#### Repair screen

Only an Admin on desktop sees it. The list is read only while the Details tab
is open; a loading or failed list offers no repair and never blocks Details. A
deactivation row, or a "classified inactive" row, gets "Correct this
deactivation" in its menu only when the list names its audit. The classified
row is otherwise hidden, as before, and disappears once repaired.

The dialog asks one question per case: stopped then restarted (`cancel_pair`),
still inactive (`cancel_deactivation` or `extend_to_date`, chosen by the
Admin), or classified inactive (`qualify_active`, with a required location
that is never preselected). Its `StatusTimeline` bars show order, not
duration. Every date, location and timeline comes from the preview of the
exact selection; a change point without a proven date gets no mark. Apply
sends that preview's fingerprint. A stale answer says the history changed and
reloads the preview; the Admin applies again. When a preview is stale, the
event can no longer be repaired: the dialog keeps only that reason and a
Close button. After
success, the box detail, lists, locations, Details, chart and Journal tab are
refreshed.

## Transferred boxes

A transferred box has no current location (a database constraint, emulated by triggers on SQLite) and its history at the sender ends on the given or shipped date. Migration `cultures.0036_box_transferred_status` refuses a rollback while a transferred row exists.

- Every write is refused, historical corrections included, with `409` and `{"code": "box_transferred"}`: records, record and movement corrections, past movement insertion, movement removal, moves, lifecycle actions, planned weekday, subculture, DNA validation, label confirmation, CSV import, donation and the Django admin. The guard in `apps.cultures.transferred_boxes` runs under the Box row lock and also refuses a box whose latest ownership episode has ended.
- Reads keep the history: the box is out of stock and out of active counts, listed last in the inventory, shown in search only under All, excluded from the labels to print, and has no missing record weeks. A reader share of it never shows anything after the end of the sender's history.
- A species code change or a strain species reassignment treats it as an inactive box.

## Current and historical locations

- `Box.thermal_zone` points to the current location.
- `BoxLocation` stores each location period. A historical end may be unknown.
- `BoxMovement` represents a recorded event, its kind and provenance, and its author. An unestablished legacy kind does not prove that an ordinary move occurred.
- An inactive box has no current location but may have a last historical location that can be displayed.
- Moving, deactivating, or reactivating a box must never overwrite earlier periods.

The current location and the last historical location are distinct. Interfaces and exports must use the one that answers the question and must not present history as current state.

Box lists, administration inventory, and subculture lineage children return a
null current zone when it belongs to another institution. Inventory exposes only
the latest location period in the box's own institution, if one exists.

Under the #116 read contract, `BoxMovement.from_thermal_zone` and
`BoxMovement.to_thermal_zone` are independently nullable in the response. For an
authorized box, a foreign endpoint is returned as `null` without removing the
movement or changing `moved_at`. A nullable destination in the response does not
make the stored destination optional or change write validation. See
[box history](history-revisions.md#reading-the-history) for the disclosure rules.

Reactivation, individual qualification, first-location assignment, moves, and
subculture resolve a supplied destination ID only among active locations in the
box's institution (the parent box's institution for subculture), as scoped by
the active request context. A nonexistent, inactive, or foreign destination
returns the same localized `400` body under `thermal_zone_id`, nested under the
child index for subculture, without echoing the ID. This also applies to Admins
with access to both institutions and Django superusers. Qualification still
accepts an omitted or `null` destination when its existing rules allow it.

## Location deletion

The deletion preview counts only active boxes in the active institution and
uses `occupied` for current box references in that institution. A legacy box
reference from another institution instead blocks
deletion with the generic `history` reason, without identifying that box or
institution. `DELETE` repeats the safeguards under lock and independently
refuses to delete or clear any referencing rows, even outside the active
institution. A refusal leaves the location, references, and audit unchanged.

## Concurrent moves

Moving a box is transactional. The service locks the box and its open periods, then updates the current pointer, period, movement, and audit consistently.

The intent contract uses `expected_thermal_zone_id`:

- Missing field: invalid request, because the client did not provide the state on which its intent is based.
- `null`: an explicit assertion that the box has no current location.
- An ID: the zone the client believes is the current location.

If the state changed between display and confirmation, the API returns `409` with code `box_location_changed`. The frontend must not report success; it reloads the box and zones. This mechanism complements locking and does not replace permission or institution checks.

## Movement kinds and the weekly limit

`BoxMovement.kind` distinguishes `ordinary` (a move between two zones), `initial_location` (the first location for an active box with no location, including via `move/` from `null`), `qualification`, `reactivation`, and `unclassified`. `unclassified` means “provenance not established.” It applies to all rows before migration `0013` and is the default for technical creation without an explicit kind. An ORM or SQL write can supply a kind, but is not by itself evidence of provenance or an authorized workflow. No kind is inferred after the fact.

At most one `ordinary` movement is allowed per box and Europe/Paris ISO week (Monday–Sunday). `iso_week_start` is derived from `moved_at` in `save()`. Since `0014`, a database `CHECK` enforces that it matches the Monday of `moved_at` in Europe/Paris. A partial unique constraint protects the final state and the box lock serializes writes. A second ordinary movement returns `409 box_movement_week_conflict` without mutation (`conflicting_movement_id`, `iso_week_start`, `iso_year`, `iso_week`); `box_location_changed` still takes precedence. Manual creation, transplants, deactivation, and lifecycle movement kinds do not use this slot. Neither do `unclassified` movements.

`QuerySet.update()` and `bulk_update()` through the normal manager reject `moved_at`, `kind`, and `iso_week_start`. `bulk_create()` does not compute the key: the caller must supply a consistent key for `ordinary`, or the database rejects the write. The PostgreSQL `CHECK` and uniqueness constraint also cover upserts, fixtures (`save_base(raw=True)`), the base manager, and direct SQL writes. These paths bypass the service and do not guarantee permissions, period links, or audits. They do not replace the service. `ignore_conflicts=True` can skip an invalid row on SQLite; on PostgreSQL it does not hide a `CHECK` failure. `0014` repairs no data and fails if an inconsistent ordinary row already exists. `ParisMovementWeekStart` is retained for migration serialization.

New movements reference the periods they wrote (`origin_location`, `destination_location`). An ambiguous origin stays `NULL`. There is no bulk backfill of historical links; past insertion can persist exact links on the one next movement it rewrites.

## Correcting a movement

`PATCH /api/boxes/<box_id>/movements/<id>/` (service `movement_corrections.correct_box_movement`) requires `expected_revision` and at least one of `notes`, `moved_at`, `date`, or `to_thermal_zone_id`. Active Admins and Technicians in the institution may correct movements, without a time limit or original-author restriction. The original ID, kind, and author are retained. Every correction increments `revision` and adds an `AuditLog` (`event: box_movement_correction`) with before and after values, affected periods, and any change to the current zone. No movement is created, deleted, or merged. The correction response and audit mask foreign zone identities. A masked response is not a request to clear the destination: an omitted destination leaves the stored zone unchanged, and an explicit `null` destination is invalid.

- Notes: always correctable, including for `unclassified`. Only a proven copy in the destination period is updated to match.
- Date: only for `ordinary` movements with consistent links. `moved_at` stays within the movement's original Europe/Paris ISO week (Monday 00:00 to Sunday 23:59:59, `400 movement_date_outside_week`). It must be strictly between the start of the origin period and the end of the destination period, never in the future, with no other movement or overlapping period. `iso_week_start` remains consistent.
- Another week: active institution Admins only (`403 movement_week_correction_forbidden`, rechecked under the box lock). Send a local ISO `date` (`YYYY-MM-DD`) instead of `moved_at`; the movement is stored at noon Europe/Paris. The date must fall in another ISO week (`400 movement_date_same_week`) and follows the past insertion bounds: never in the future (`400 movement_date_in_future`), not before the first box record (`movement_before_creation`), not on an inactive date (`movement_box_inactive`) or across a lifecycle event (`movement_lifecycle_barrier`), no other movement of any kind in that week, including one with unestablished provenance (`box_movement_week_conflict` with `conflicting_movement_id`), and no reconstructed evidence on either linked period (`movement_historical_evidence`). The movement stays between its previous and next movements and is never reordered: `movement_chronology_conflict` then carries `blocking_movement` (`id`, `kind`, Paris `date`). Both linked periods, `iso_week_start`, the movement `revision`, and the box `movement_history_revision` advance together; the audit is the same `box_movement_correction` with `changed_fields: ["moved_at"]`. A legacy movement without recorded period links keeps `movement_period_link_missing`. The history readers replay the correction and keep the evidence of the movement and of its neighbours.
- Destination: only for the terminal movement (open and current destination period, active box, no later movement). It updates the period and the current pointer. Allowed for `ordinary`, `initial_location`, `qualification`, `reactivation`, and `unclassified` with a recorded, consistent destination-period link. A legacy movement without a link (`has_destination_link` false) is limited to notes. No link is reconstructed.
- The API exposes `has_origin_link` / `has_destination_link` (booleans, not IDs) so the UI does not offer fields it knows will be rejected.

`409` rejections: `box_movement_changed`, `box_movement_week_conflict`, `movement_provenance_unresolved`, `movement_date_not_correctable`, `movement_period_link_missing`, `movement_period_mismatch`, `movement_period_overlap`, `movement_chronology_conflict`, `movement_not_terminal`, and for another week `movement_before_creation`, `movement_box_inactive`, `movement_lifecycle_barrier`, `movement_lifecycle_unproven`, `movement_historical_evidence`. `400` rejections: validation, `movement_same_zone`, `movement_date_in_future`, `movement_date_outside_week`, `movement_date_same_week`, `movement_correction_no_change`. The generic Django admin is read-only for `BoxMovement` and `BoxLocation`, and `Box.thermal_zone` cannot be edited there for an existing box.

## Inserting a past movement

`POST /api/boxes/<box_id>/movements/` is available only to active institution
admins. Send a local ISO `date` (`YYYY-MM-DD`), `to_thermal_zone_id`, optional
`notes`, and `expected_revision` from the Box detail's `movement_history_revision`.
The response is the refreshed Box detail plus `current_location_changed`.
An inaccessible box or destination returns `404`; technicians and viewers
receive `403` for a box in their active institution.

The date is stored at noon Europe/Paris. A recorded movement of any kind in
that ISO week, including one with unestablished provenance, blocks insertion.
Both the date and the affected period must have sufficient lifecycle evidence.
The transaction has three possible outcomes:

- Before a proven next movement: split the period, replace the next movement's
  departure and origin link, and leave its date, destination zone, and current
  box location unchanged. An absent link can be proved only by a unique period
  in the same box and zone ending (origin) or starting (destination) exactly
  at the next movement's stored instant. Refuse mismatches, ambiguity, unknown
  ends, and non-positive periods. An inconsistent stored link is never replaced
  by a fallback match. The operation stores both links on the rewritten
  movement and audits the stored, proven, and resulting links.
- In the active open period without a later movement: open the destination
  period and update the current zone. The response flag is `true` only here.
- In the inactive box's last closed period: keep the exact audited deactivation
  endpoint on the destination period, with no change to the status or pointer.
  The insertion receipt records this endpoint's provenance; no return is inferred.

Conflicts return `409` with a stable `code`. A stale token is
`box_movement_history_changed`, with `expected_revision` and `current_revision`.
An occupied week is `box_movement_week_conflict`, with the conflicting movement
and ISO week. `movement_same_destination_as_next` returns `next_movement`
(`id`, `date`, `destination`) without writing. Other codes distinguish future
or pre-creation dates, inactive or unproven lifecycle, lifecycle barriers,
unproven period boundaries, protected historical evidence, and invalid location
transitions. The token is opaque and can advance more than once per transaction.
The insertion, period split, and linked departure change are recorded in an
immutable audit receipt; older audits are not updated.

The Box detail's `can_insert_movement` says whether the signed-in user may
insert a past movement into that box: `true` for an active institution Admin
(or the platform superuser override), also on an inactive box, and `false` for
other roles, an inactive account, and a merged or transferred box. It reuses
`can_edit_box_details` with the active role already read for the detail, with
no extra query. The service still checks the right under the box lock.

### Adding a missed record or movement

The box Details tab shows the weeks without a record as quiet grey rows at
their place in time, from the server's
[missing weeks](overview.md#missing-measurement-weeks-api) only: each run of
consecutive weeks is one row with its date range ("{start} au {end}"), "Pas de
relevé" for one week or "{count} semaines sans relevé", and "Ajouter" at the
right. The browser never recomputes who may fill a week: a row appears for a
week with `can_fill`, and an `admin_only` week only on desktop. The current
week is left to the weekly record form. The rows follow the date order, take
pagination slots, are not counted as shown records, and disappear while a
search or any filter (event, author, year) is active.

A reconstructed historical movement, known only between the records of two
weeks, shows in the Details date column the range from the Monday of the first
week to the Sunday of the last ("10 au 23 août 2026", across months and years
too); no single day is invented. "Déplacement" carries a small grey "date
estimée" with the route below it, in place of "Déplacement historique
reconstruit". Screen readers still read the full "Réalisé entre les relevés
des semaines …" sentence. Row order, the year filter and search are unchanged
(search never read the date or that label). Day ranges, these and the
missing weeks' alike, never widen the Date column: past its width they wrap
between their two dates. The chart, exports and Emplacements are unchanged.

"Ajouter" with a plus sits at the right end of the Details tab's "Rechercher
et filtrer" header, on the row of the title and the count. Its menu offers
"Relevé oublié" when a week can be filled and "Déplacement oublié" when
`can_insert_movement` is true on desktop. With one choice it opens that dialog
directly and its accessible name says which ("Ajouter un relevé", "Ajouter un
déplacement"); with none it is absent. It appears with the missing weeks
answer, so it does not change under the pointer. The filter row holds only the
filters.

Both dialogs are 520 px box dialogs (`--dialog-width-missed-entry`) with the
box code under the title:

- **Ajouter un relevé.** The row to fill sits between its newer and older
  records, which show their date and counts in the data colours. The date is
  limited to the chosen gap, or to every allowed week from the button, and never
  after the server's day or before `entered_on`. Polyps and ephyrae are both
  required: an empty count is refused and never sent as `0`, and `0` is saved
  as `0`. Salinity stays empty unless typed (`null`). Estimates and observation
  follow the weekly form. Server refusals show at their field: a filled week,
  a future date, a date before creation, an inactive date and a week too old
  at the date; a transferred box and a lost right for the whole form.
- **Ajouter un déplacement.** Date, destination (active locations of the
  institution, other than the box location at that date) and note. Compact
  `StatusTimeline` bars "Avant" and "Après" follow the fields. After the last
  movement of an active box the dialog says "La boîte sera maintenant dans
  {location}." The save sends `expected_revision` from
  `movement_history_revision`. When the server answers
  `movement_same_destination_as_next`, the dialog becomes "Avancer le
  déplacement ?": the next movement's date is struck out and "Avancer" sends
  the existing correction (`PATCH` with the movement `revision` and the new
  `date` only). "Annuler" returns to the form with the typed values.

A lost answer rereads the box and compares it with what was sent: the dialog
closes when the record (same day, counts, estimates, salinity, observation and,
when known, the signed-in author), the inserted movement (day and destination)
or the advanced date is there. Otherwise it keeps the typed values and says
nothing was saved; a week filled by another record says the week now has one.
It never sends a second write by itself. When that reread fails, the result
stays unknown, even if a field is edited: Save and Avancer stay off until
"Recharger" reads the box, which then settles the result the same way. A retry
after a lost movement answer that wrote nothing resends the same request. A changed movement history rereads the box and asks to check the
bars before saving again. After a save, the chart, Details, header, last record
card and Journal tab follow the refreshed box.

## Removing a movement

An institution Admin (or the platform superuser override) can remove a wrong
movement, however old. The box Details tab uses the routes (see
[Removal screen](#removal-screen)). The service is
`admin_movement_removals`; the operator command for round trips is unchanged
([erroneous movement removal](../operations/erroneous-movement-removal.md)).

- `GET /api/boxes/<box_id>/movements/<id>/removal/preview/` writes nothing,
  audits and session included.
- `POST /api/boxes/<box_id>/movements/<id>/removal/apply/` takes
  `expected_fingerprint` from the preview and an optional `reason` (at most 240
  characters, empty when omitted). It returns `box_id`, `movement_ids`,
  `audit_ids`, `fingerprint`, `current_location_changed` and `replayed`.

Both require the `X-Organization-Id` header (`403` without it). A box of another
institution, a merged box, or a movement of another box is `404`; another role
is `403 movement_removal_forbidden`, rechecked under the box lock. Responses are
`no-store`.

Only `ordinary` and `unclassified` movements can be removed: never an initial
location, a qualification, a reactivation (a donation return is one), or a
reconstructed `HistoricalBoxMovement`. Every link is proven with the exact
rule used by past insertion: a recorded link must match, and a missing one only
by the unique period of the same box and zone ending or starting at the
movement's instant. No period is guessed.

The removed movement went from X to Y. The period in X is kept and extended over
the period in Y, which is deleted, so the box stays in X until the next boundary:

- With a next movement from Y, its origin becomes X and its links point at the
  kept period; its date, destination, author and note are unchanged and its
  `revision` advances. The preview shows it as `next_movement` with
  `effect: origin_changed`.
- If that next movement goes back to X, it would become a move from X to X: the
  server removes both together (`removed_together: true`, the second with role
  `return_to_same_location`) and relinks the movement after them
  (`effect: relinked`).
- Without a next movement, the current location returns to X
  (`current_location.changed: true`); X must still be an active location
  (`movement_destination_inactive`).
- If the box's final deactivation closed the period in Y, the kept period takes
  that exact end (`deactivation_kept`), as for an insertion into the last closed
  period. A deactivation followed by a reactivation is a barrier.

The preview also lists `removed_movements` (role, kind, date, locations, note)
and `periods` (`changed` or `removed`, with location and instants). Locations
are named only inside the institution.

Apply locks the Local ID registry, the Box, its movements, then its periods, as
every movement writer does, and rebuilds the plan. A changed history, including
a movement already removed by someone else, is `409 movement_removal_stale`. The
same Admin repeating an applied request gets `200` with `replayed: true` and the
original receipts; nothing is written again. The box `movement_history_revision`
advances.

Each removed movement gets its own `box_movement_removed` receipt (actor,
reason, snapshot, period changes, fingerprint). The last receipt also records
the kept period, the next departure change, the kept deactivation end and any
current location change, and every receipt lists the exact audit IDs that name
a deleted period but stay true (the next departure's receipts, the
deactivation). Records, measurements and older audits are never changed. The
removed movement disappears from Details, the chart, temperatures, planning and
zone history, which follow the corrected periods; it stays in the journal and
the box Journal tab.

Refusals return `code` and `detail`, plus the blocking fact and its date:

| Code | Status | Facts |
|---|---|---|
| `movement_removal_invalid` | 400 | None: malformed fingerprint or reason. |
| `movement_removal_forbidden` | 403 | None. |
| `box_transferred` | 409 | None. |
| `movement_removal_kind`, `movement_removal_pair_kind` | 409 | `blocking_movement` (`id`, `kind`, Paris `date`) |
| `movement_period_unproven` | 409 | `blocking_movement` |
| `movement_lifecycle_barrier` | 409 | `blocking_event` (`audit_id`, `transition`, `date`) or `blocking_movement` |
| `movement_lifecycle_unproven` | 409 | None. |
| `movement_historical_evidence` | 409 | `blocking_historical_movement` (`id`, `iso_year`, `iso_week`, `week_start`) |
| `movement_removal_reference_unproven` | 409 | `blocking_event` when a lifecycle audit names a merged period |
| `movement_removal_location_hidden` | 409 | None: another institution's location is never named. |
| `movement_destination_inactive` | 409 | `location` (`id`, `name`) |
| `movement_removal_stale` | 409 | None. |

#### Removal screen

Only an Admin on desktop sees it. In Details, the "⋮" menu of a recorded
`ordinary` or `unclassified` movement row offers "Supprimer le déplacement";
no other row gets it, and the inactive-status repair stays on lifecycle rows.
The dialog is a compact box dialog (`--dialog-width-movement`) with the box
code under its title, "Supprimer ce déplacement ?" or "Supprimer ces {count}
déplacements ?" when the server removes a return together with it
(`removed_together`). It reads the preview first and shows two compact
`StatusTimeline` bars, "Avant" and "Après", limited to the locations around
the removed movements: each bar names its location, removed dates are struck
out and announced as removed, and a name cut short, also after a resize, opens
a tooltip above the dialog on hover or keyboard focus. Every location and date
under "Après", and the count in the title once a preview is loaded, comes from
the preview. Then come the optional one-line reason and one note: the records do
not change. Cancel has the initial focus; the buttons are "Annuler" and
"Supprimer". A refusal is titled "Suppression impossible": every refusal code
has one short sentence with the blocking date, location or kind when the API
gives them, and leaves only Close. A stale apply asks to reload the preview; the dialog never
forces. An apply without a readable answer from Django (no response, timeout,
`5xx`, or an answer that is not the receipt) has an unknown result, never a
failure: the dialog reads the box again and finishes as a success when the
movement is gone. That box read is published and settles the result alone; a
failed locations read beside it recovers on its own. The box sheet keeps each request in memory per
institution, box and movement from before it is sent until it is settled by
a receipt, a readable refusal or a box read without the movement, even when
that answer arrives after the dialog is gone. The box sheet, not the dialog, completes a confirmed removal, once and only while it is still the open request; focus moves to Details only if the dialog was open. A retry, even after closing and
reopening the dialog, sends the same fingerprint and reason, which the server replays
without writing twice. Until Django settles that request, the dialog is in
retry mode: it shows the plan the request was built from, offers Retry and
reads no fresh preview, and says only that the result is unknown; a stale answer forgets the request and asks to reload
the preview. After success, the box detail, locations, Details,
chart and Journal tab are refreshed and focus moves to the Details tab; the
box detail is published even when the locations read fails, which then
recovers on its own.

## Historical movements at Aquarium de Paris

This product decision applies only to institution 1 and observations strictly before 2026-10-05: the temperature in historical tracking identifies the location, and a change between two consecutive reliable observations establishes a movement. `historical_location_transitions.py` makes this a read-only projection, with no `BoxMovement`, `BoxLocation`, receipt, audit, or timestamp. The zone is resolved only if exactly one `ThermalZone` in the institution has that setpoint; otherwise only the temperature category is retained. A transition without an existing representation adds an exit and an entry sharing the same `transition_id` to location history, outside the weekly bars. Both sides are sorted by the destination observation's week, a positioning convention never shown as a date. A zone query reconstructs only Boxes whose sequence includes that setpoint and another value. A matching movement, receipt, or pair of periods prevents double counting; any contradiction is retained in the backend. The UI shows new history rows only for established, unblocked transitions with both locations resolved. Temperature changes without a matching location, insufficient evidence, planner candidates, and technical period boundaries add neither a row in Box > Details nor a generic uncertainty banner. Recorded movements and already accepted reconstructions are kept with their existing actions. Unresolved source evidence does not hide them. Location lists, totals, and links continue to count only the sides added by the read model, without inventing an exact date.

The [stored transition import](annexes/historical-movements.md#stored-historical-temperature-transitions) supersedes the decision not to persist this projection. Every transition reader goes through one shared read-only reader (`reconstructed_movement_reader.py`) that switches per institution on the presence of `ReconstructedMovementImport`: institutions with a receipt read only their stored `ReconstructedBoxMovement` rows (so later source reading changes do not alter movements, while `check_data_health` warns on drift without repairing it), and institutions without a receipt keep running the live projection with identical output. Neither the import nor the readers write to `BoxMovement`, `HistoricalBoxMovement`, or location periods.

## History display and inline correction

The chart distinguishes `movement` (persisted `BoxMovement`) from `location_change` (a boundary inferred from `BoxLocation`). Location history shows period entries and exits without claiming that each one was a physical move. On the box sheet, Details lists canonical records, movement history, and subcultures together. Search and filters run on the already-loaded box detail and history responses; the interface renders 24 events at a time. Observations remain searchable when closed and open from the row's observation button. The movement row action opens the correction dialog only when both the history event and the box sheet allow correction; closing it returns the focus to the row's menu button. The box sheet offers correction for the latest eligible persisted movement. An Admin on desktop is also offered every ordinary movement whose date the API could correct (`has_origin_link` and `has_destination_link`); an older movement offers no destination field. The dialog, the same compact box dialog as the removal, always shows compact "Avant" and "Après" `StatusTimeline` bars: "Après" follows the entered day and the destination that Save sends, and the recorded day is struck out only once the day changes; an empty, impossible or refused day never reaches them. There is no server preview, so the save still validates and its refusal, with the blocking date when the API gives one, stays in the dialog. Below come a destination select when the destination can be corrected, then "Date" and "Heure" side by side, kept as two values, then a two-line note; when only the note can be corrected, the recorded date is plain text. The labels add "(Paris)" only on a device in another time zone, because values are always entered in Paris time. For an Admin on desktop, a day in the same Paris ISO week keeps the in-week `moved_at` correction with its time, and a day in another week hides the time field in place and sends `date` alone. Technicians, tablets and phones stay within the recorded week of the latest movement. A field error is one red sentence under its field; a refusal, a conflict or a lost right is one sentence above the buttons. Offering, opening and saving share one rule: every movement but the latest one overall, whatever its kind, needs an Admin on desktop, and a draft of the latest movement is reviewed again once a newer movement exists. If an open draft of an older movement, or of a day in another week, loses that right (tablet width, role or institution), its fields and text stay, Save waits with one sentence, and Cancel stays available. A redacted endpoint does not hide the recorded event or its timestamp. "Enregistrer" is disabled while the normalized values have not changed, and "Annuler" stays available; tablets and phones keep the hold-to-save control. A revision conflict requires an explicit reload and review. The backend remains authoritative: not all period links are exposed to the UI.

The editor uses Paris time and rejects a changed time that is ambiguous or nonexistent during a DST transition. An unchanged value retains the original instant. UTC chart details and filters based on browser-local days follow a separate contract; there is no decision to unify all time zones. The historical UTC/Paris marker issue was put on hold. It does not lead to any reclassification or historical correction.

## Transplants and lineages

`SubcultureEvent` describes a transplant from a parent box. `BoxLineage` keeps the parent-child relationship, including relationships created by this workflow. Lineage history must survive status and location changes.

New transplants are entered at the actual time of the operation, with a server timestamp. Each child allocation is either an explicit integer (including zero), `null`, or omitted. If all are known, the before/allocated/after snapshot is exact. Otherwise the total allocated and the after value are `null`: no quantitative change is applied to the parent, and its previous authoritative state remains current. The parent must always have a known count. The sum of known allocations cannot exceed it, even for a partial entry. Children with known allocations get their individual initial state; no scientific initial state is invented for the others. The service locks the parent, checks and increments its revision even for a partial entry (invalidating the intent, not making a state transition), and stores the before snapshot, ordered immutable allocations, boxes, locations, lineages, the children's bonus records, and audit in one transaction. Unknown is never zero. Older events stay unchanged; no history is reconstructed.

The server assigns child codes: `BoxCodeNamespace` reserves consecutive suffixes above the known maximum for the actual prefix, without filling gaps. Other ordinary code writes use the same lock through `Box.save()`. This counter is separate from the strain counter.

A child with a known allocated count receives that count as a **bonus record** (`origin=box_creation`, dated the transplant day, `0` included, audited like the creation bonus) in the same transaction; the child's timeline shows it as the first point instead of a separate initialization entry, and no reader double counts the allocation and the bonus. Like the creation bonus it never takes the weekly slot, never validates the week, and never resolves an anomaly, so a regular record can be entered for the child from the transplant day on. A child with a `null` or omitted allocation gets no record. Existing transplants are not rewritten. Later corrections remain allowed without recalculating snapshots. If the parent reaches zero, only then does the UI offer optional deactivation, using the existing permissions and lifecycle service in a separate transaction.

The box detail response exposes `incoming_subcultures` separately from `biological_timeline`. The Details table shows a same-institution source operation even when a bonus record already supplies the child's initial chart point. The amount comes from the immutable allocation, not from a later or corrected record. Unknown legacy allocations remain unknown.

Each child takes the parent's [planned weekday](#planned-weekday) by default. Sending `copy_planned_weekday: false` for a child leaves its day empty. The parent is never changed, and no weekday audit is written for the children.

The detailed contract, inspected consumers, and concurrency strategy are in [`../../backend/QUANTITATIVE_SUBCULTURE.md`](annexes/quantitative-subculture.md).

### Family read for the box sheet

`GET /api/boxes/<id>/lineage/` (`lineage_graph.build_lineage_graph`) returns the whole connected family of an authorized box, sisters included, following only stored `BoxLineage` rows whose two boxes belong to the active institution. Traversal (`family_traversal`) is breadth-first from the open box and stops at `max_nodes` (250) with `truncated: true`, so the nearest boxes are kept. The query count is fixed whatever the family size: one scoped query reads the link pairs, the traversal runs in memory, then bulk queries load links, record dates, and allocations.

Each node keeps its earlier fields and adds `thermal_zone_id`, `first_record_on`, `last_record_on`, and `deactivated_on`. A zone of another institution is masked to `null`. Each edge adds `allocated_polyps`, the immutable allocation of that very event, `0` included; a legacy event or a `historical_import` link without an event reports `null`, never zero.

`GET /api/boxes/<id>/lineage/charts/?box_ids=…` (`family_charts.build_family_charts`) returns, for 1 to 48 boxes of that same visible family, the Overview chart batch projection over each box's whole history, whatever its status: canonical measurements (`0` kept, missing weeks absent), locations, movements, historical transitions, lifecycle events, temperature periods, historical readings, setpoints, and the shared `temperatures_by_zone` series. It reuses `overview_temperature_stays` and `overview_chart_temperatures`, so zones of another institution are masked exactly as on the Overview. A requested id outside the family returns `400` and reads nothing. `average_temperature_c` is the mean of the measured daily averages during the box's own stays, never a setpoint or a week-precision reading; it is `null` when no day was measured. `location_setpoint_c` is the current setpoint of the box's location (the current location of an active box, the last own stay of any other box), as a decimal string with `0` kept; it is `null` without a location or setpoint, and when that location belongs to another institution, in which case no earlier location stands in. It is display only and never enters the mean. The query count is fixed for any batch size.

The box sheet "Parenté" tab (`FamilyTimeline.tsx`, order and kinship in `utils/familyTimeline.ts`) shows this family. "Un graphique par boîte" draws one Overview-style card per box with the real `BiologicalTrendChart`, sharing one period control, one legend, and one count scale computed from the displayed boxes and period. Cards are ordered mother, open box, sisters, daughters, then other relatives; the first 6 show, then a button reveals the rest. The header line states the polyps received and the transplant date, "Repiquée le" when the count is unknown, "Lien retrouvé et confirmé" for a recovered link, or "Mère inconnue", followed by the deactivation date for an inactive box. Selecting a transplant diamond outlines its mother and every daughter of that date and greys the others; any click elsewhere, Escape, or the same diamond clears it. "Courbes superposées" aligns each displayed box on its first record for polyps, ephyrae, or temperature, breaks curves across inactive periods, and lists the boxes in the inventory table style. A box without links shows "Aucune famille connue pour cette boîte".

Each chart batch result also returns `subcultures`: one row per stored mother event with `id`, `effective_date`, `state_sequence`, `polyp_count_before`, and `polyp_count_after`, from the same snapshots as the box's biological timeline. Measurements include `state_sequence` to order same-day records and events. Snapshots belong to the requested mother, not to the loaded daughters; unknown values stay `null` and zero stays zero.

The individual cards draw each known after-count and use the shared dashed bridge only when both counts are known. A day's diamond still selects the mother and daughters together. When more than one operation occurred that day, the separate plotted points carry their own readings; the grouped diamond does not combine them into one count change. The shared scale includes the plotted snapshot counts in the selected period. Overlaid curves and their table still use only their existing inputs.

Do not infer parentage from similar codes. Date-based lineage suggestions are allowed only as unconfirmed guidance for an Admin to review: a suggestion is never a recorded `BoxLineage` link.

### Date-based lineage suggestions

`GET /api/admin/lineage-suggestions/` is an Admin-only, read-only route scoped to the active institution. It suggests candidate mothers for unmerged boxes that have canonical records and no recorded parent in `BoxLineage`. It writes nothing, never uses box numbers or code ordering as evidence, and never names another institution or its locations.

- Comparisons use ISO weeks (`week_start`) of canonical biological records (`BiologicalMeasurement.objects.canonical()`) strictly inside one institution and one strain.
- Initial counts (`origin=box_creation` bonus records) are canonical records and participate in first and last record bounds; when a box has both a bonus record and a regular record in the same ISO week, the bonus record is ordered first and the regular record is ordered last.
- Transferred boxes keep their local canonical history in the sending institution: an unlinked transferred box is still evaluated as a child, and a transferred box whose last record falls in the window counts as stopped in this institution.
- Records with week-only precision (`temporal_precision=legacy_unverified`) are included on equal footing with `exact_date` records because comparisons use ISO weeks only; each endpoint reports its `temporal_precision`.
- A box whose first record matches the earliest record week of its strain is reported as `no_earlier_box` and is never guessed.
- Candidates for a later child are earlier boxes of the same strain (`first_week < child.first_week`) that would not create a `BoxLineage` cycle and either stopped within `SUGGESTION_WINDOW_WEEKS_BEFORE` (4) weeks before to `SUGGESTION_WINDOW_WEEKS_AFTER` (1) week after the child's first record, or continue beyond that window. An `active` box whose last record falls in the window has not stopped in the laboratory and is marked as `is_continuing: true`.
- A child is `probable` only when exactly one candidate stopped in the window, it is a candidate for this child only, no earlier box of the strain continues, the mother's last `polyp_count` is strictly above `0`, and the child's first `polyp_count` is not above it. A last count of `0` is a real scientific value and yields `to_check` with `mother_last_count_zero`, never missing data. Every other child with at least one candidate is `to_check` with explicit reason codes (`no_stopped_candidate`, `multiple_stopped_candidates`, `continuing_candidates`, `shared_candidate`, `mother_last_count_zero`, `child_first_count_above_mother`).
- Supports `level`, `species`, and `strain` filters, `limit`/`offset` pagination, stable ordering independent of box numbers, and per-level `totals`. Responses are `no-store`.

### Transfers between institutions

See [identities and donations in Transfer v2](imports-exports-transfers.md#whole-box-donations-between-institutions).

## Rules for changes

- Validate institution, permission, status, and zone on the server.
- Reuse the lifecycle and movement services.
- Preserve location periods, movements, authors, and audits.
- Do not implicitly restore an old zone.
- Test allowed and rejected transitions, objects from two institutions, and failures midway through an operation.
- For a concurrent change, verify behavior on isolated QA PostgreSQL. SQLite is not enough to draw conclusions about locks.

## Automatic creation of an ordinary box

`POST /api/boxes/automatic/` retains the Admin/Technician permissions and requires an active institution, an eligible strain, an active zone in the same institution, and an entry date. The client supplies no code or number: `allocate_box_codes` reserves a code in the existing namespace. Allocation, the active box, its initial period and record, audits, and the idempotency receipt are atomic. `initial_polyp_count` (required integer ≥ 0; blank is never 0) creates a single record with `origin=box_creation`, dated `entered_on`, with ephyra count `0` (product decision), strobila count and salinity `NULL`, and the authenticated actor as the known observer. The operation also requires permission to enter records (active Admin/Technician), so a superuser without that role is rejected (`403`, no writes). A partial unique constraint allows at most one `box_creation` record per box. Since migration `measurements.0020_bonus_record_week_slot`, that record is a **bonus record**: it does not occupy the box's one-record-per-ISO-week slot, so a regular record can be entered the same day or any later day of that week, and the bonus alone never validates the week or resolves an anomaly; it still shows in the record history and the box chart as the first point, labelled as the initial count. Replaying a key does not create a second record. No movement, parentage, or biological identity is invented, and no historical record is reclassified. Users never choose the box number or full code: the old manual-code `POST /api/boxes/` was removed (`405` for all accounts) and `/api/boxes/` is read-only. Import, transfer, normalization, and transplant workflows remain separate and unchanged.

The code follows `AAA-BBB-X.YYY`. A new allocation requires `Strain.code` in `AAA-BBB-X` format and no contradiction with the recorded strain number, origin code, institutional species code, or local identity (`box_identity.py`). Otherwise the request returns `400` without writing. This checks consistency of the stored code, not biological identity. A local assignment from another institution is never evidence, even with the same code; it makes the code unusable. The prefix remains `Strain.code`, shared with transplant creation. No historical code is rewritten. `GET /api/boxes/automatic/strains/` exposes eligible strains and the components read from their code, read-only, never the next number. The selector shows only usable identities.

The form durably registers an intent through `/api/boxes/automatic/intents/`, then executes it through `/intents/execute/`. The UUID, actor, institution, immutable normalized parameters, and independent recovery secret are bound together. The secret hash is globally unique. Identical registration is idempotent; a different intent is rejected. Execution uses only the stored parameters and revalidates permissions and eligibility under the existing locks. Allocation, box, location, audit, and result are atomic. A rejection under the business rules is durable; an unexpected failure leaves the intent resumable. An intact v2 envelope resumes the same registration even if the first never arrived. Bare or mismatched UUIDs stay in GET-only inspection, with no mutation or unlocking on `unknown`/`pending`. Historical resolution cannot cancel a protected receipt. Migration `0017` introduces intent storage. UI workflow limits are described in the [frontend reference](frontend.md#ordinary-box-creation).

## DNA validation of box identity — V1

DNA validation is integrated in the code (PR #19, then added to box creation). DNA evidence is an asserted fact about the identity of **this box**, independent of its status (`active`, `inactive`, `pending_review`). It is not inferred from the species or strain and is not passed on to children or the lineage. The “Nouvelle boîte” form accepts optional evidence (“Preuve ADN (facultatif),” to the right of the initial polyp count). `dna_evidence_url` then becomes part of the creation intent and is validated by the same URL rule. `add_dna_validation_to_new_box` writes the row and its `box_dna_validation_added` audit in the same transaction as the box, under the same Admin/Technician authority. Without evidence, the key is absent and the intent keeps its previous shape. This has no effect on records, alerts, exports, QR codes, inventory, or charts.

- `BoxDnaValidation` (additive migration `cultures.0019_box_dna_validation`) stores the URL, authors, dates, revision, and revocation. A partial unique constraint allows at most one active row per box. Removing evidence revokes the row; adding evidence later creates another row. ORM deletion methods are blocked and foreign keys protect the authors and box. This does not protect against privileged technical SQL.
- A URL is required: leading and trailing whitespace is trimmed, at most 2,000 characters, HTTP/HTTPS only. The server stores the URL without ever fetching it. The link is user-provided evidence, not automatic certification of its contents.
- The detail response exposes `dna_validation: null | {id, evidence_url, created_by, created_at, revision}` (`created_by` is a human-readable identity label) and the server capability `can_edit_dna_validation`. Writes require active Admin/Technician membership in the active institution, including for superusers. A read-only user gets `403`; an authorized actor cannot find a box outside the active institution (`404`).
- `POST /api/boxes/<id>/dna-validation/` creates evidence (`201`); an active duplicate returns `409 dna_validation_exists`. `PATCH` on the same path requires the URL and `expected_revision`. Removal uses `POST /api/boxes/<id>/dna-validation/revoke/` with `expected_revision` (`204`). Absent or replaced state, or a stale revision: `409 dna_validation_changed`. An identical edit after normalization: `400`. Revisions increase across all rows for a box, including revocations, so a stale intent never targets replacement evidence.
- `dna_validation.mutate_dna_validation` locks the institution with `FOR NO KEY UPDATE`, then the box, revalidates permission, and writes the data and audit in one transaction. The institution lock coordinates membership changes without blocking foreign-key checks for audits of a concurrent move. An audit failure rolls back the mutation. Events: `box_dna_validation_added`, `box_dna_validation_updated`, `box_dna_validation_revoked`, with before and after snapshots and attribution to the institution and actor.
- `DnaValidationBadge` displays a shield with a question mark or check next to the local box code. The tooltip and accessible name identify the state. Readers get a non-interactive icon. With `can_edit_dna_validation`, the badge opens the existing editor directly, prefilled when evidence exists. The editor keeps the evidence link, attribution, and date together. Removal still uses `ConfirmActionModal` and the revision observed when the editor opened. The link displays its domain with an external-link icon and its full URL in `title`, and opens with `target="_blank" rel="noopener noreferrer"`.
- The add/edit modal reuses the shared classes `box-dialog-backdrop`, `box-dialog`, `box-dialog-heading`, `box-dialog-form`, `box-dialog-body`, and `box-dialog-actions`. The cross, “Annuler,” and Escape close it when no request is in progress. There is no URL error on open or while typing. It appears when a changed invalid field loses focus, or on invalid submission (returning focus to the field). Typing again clears the error. If `relatedTarget` is the submit button, blur leaves validation and field focus to submit directly, without a `focusRequest` effect or delay. Previously, inserting the error on blur moved “Enregistrer” between `mousedown` and `mouseup` and prevented submission. Current frontend/browser results supplied by the user are recorded in the QA README.
- `App.tsx` still coordinates mutations through the existing API client. The badge is not updated optimistically: reload after success. A `409` blocks further attempts until an explicit reload, without replaying the write. `AuditTimeline` shows business summaries and before → after links in Actions and in Administration history.

Historical results and limits: [`../qa/box-dna-validation/README.md`](../archive/rapports/qa-box-dna-validation.md). Screenshots and `report.json` remain outside the repository. The 382 historical checks use fixtures of the real `BoxPage` with a mocked API, not end-to-end Django QA.

## Planned weekday

`Box.planned_weekday` is the day of the week planned for the box's weekly record, as an ISO number: `1` = Monday through `7` = Sunday. It is empty (`null`) by default, which means no day is planned. No migration assigns days. A database check accepts only `null` or `1` to `7`.

- Reading: the box list, box detail, and Overview payloads expose `planned_weekday` read-only to every member of the institution.
- Writing: `PATCH /api/boxes/<box_id>/planned-weekday/` with `{"planned_weekday": 1..7 | null}`. Only an active Admin of the box's institution may set or clear it, with the same checks as the other admin box actions. A Technician or a read-only user gets `403`; a box of another institution or a merged box gets `404`. Other values, strings, and booleans get `400`. The rule does not depend on the box status: active, inactive, and pending boxes can be edited.
- For a write with the current Overview counters and per-box planning status, append `?return=planning`. It returns `200` with the institution's planning-only snapshot and no chart history.
- For a write without loading box detail, append `?return=minimal` to the single-box PATCH. A successful write returns `204` with no body and uses the same validation, permission, and audit rules.
- Bulk writing: `POST /api/boxes/planned-weekday/bulk/` with `{"box_ids": [101, 102], "planned_weekday": 3}` (or `null` to clear). The same admin and box eligibility rules apply. The batch must contain 1–500 distinct IDs. An unknown, foreign, or merged ID rejects the entire batch with `404`; invalid payloads get `400`. Success echoes both fields with `200`. Updates and audit entries are atomic across the batch.
- History: each real change, and each value a transplant child inherits, also writes a dated `BoxPlannedWeekdayChange` row in the same transaction. Weekly planning uses it so a change never rewrites a past obligation; see [Overview weekly planning](overview.md#weekly-planning).
- Audit: each real change writes an `AuditLog` (`event: box_planned_weekday_updated`) whose `modifications.planned_weekday` stores the before and after values. It appears in the box history like other box field changes. Saving the same value writes nothing. The Django admin shows the field read-only.
- Transplants: see [Transplants and lineages](#transplants-and-lineages).
- Rollback: reversing migration `cultures.0026_box_planned_weekday` is refused while any box has a planned weekday. The error gives the number of boxes. The audit log records explicit edits only: a value a child inherited on transplant has no audit event of its own, so the log cannot rebuild every assignment. Export the current assignments before clearing them for a rollback. Like `0022` and `0023`, it is a protected migration in `config/rollback_preflight.py`: a rollback plan that also unapplies other migrations is refused even when every value is empty, so `0026` must be rolled back on its own first. `cultures.0027_box_planned_weekday_change` (the dated history) is protected as well: its rollback is refused once any dated change exists, and with only backfilled rows it must be rolled back on its own before `0026`. Similarly, `measurements.0020_bonus_record_week_slot` is protected: its rollback is refused while any box week holds both a bonus initial count and a regular record.

## Box details

An Admin can edit three descriptive details of an existing box: `notes`, `volume_liters`, and `entered_on`. Creation sets them; the box detail exposes them read-only, with the server capabilities `can_edit_details` and `can_edit_entered_on`.

- Writing: `PATCH /api/boxes/<box_id>/details/` (service `box_details.update_box_details`) with any subset of the three fields and, in `expected`, the previous value of each edited field and of no other: `{"volume_liters": "0", "expected": {"volume_liters": null}}`. Any other field, at the top level or in `expected`, is refused (`400`). Box eligibility is that of the planned weekday: `404` for another institution's box or a merged box, any other status accepted except transferred: a transferred box is refused after the Box lock with `409`, `code: box_transferred`, like every other write, and reads `can_edit_details: false`. One rule, `box_details.can_edit_box_details`, decides both the write and `can_edit_details`: an active institution and an active Admin membership, or a superuser (`403` otherwise). The write checks it again after the Box lock is taken.
- Values (decisions of December 23, 2026): `notes` is trimmed like the creation notes; blank clears it. `volume_liters` uses the creation field (at most 3 digits before and 2 after the decimal point); `null` or an empty string means unknown and is never 0, and `0` is a real volume (`-0` is stored as `0.00`). A negative volume is refused with `400`, `code: box_volume_negative`, on this edit and at box creation (also as `error_code` on a creation intent); a stored negative value is not rewritten and stays a valid `expected` value. `entered_on` can be corrected but not cleared. The entry date of a box created by a transplant (it has a `SubcultureAllocation`) is the transplant date and cannot be edited: `400`, `code: box_entered_on_set_by_transplant`, with `transplant_on`; its notes and volume stay editable, and `can_edit_entered_on` is false. `can_edit_entered_on` is `can_edit_details` minus that case; for an Admin it costs one allocation read on the detail.
- Entry date bounds, each `400` with a stable `code` and the blocking date, checked in this order under the Box lock: not after today's date in the institution's `Organization.time_zone` (`box_entered_on_in_future`, as at creation); not after the earliest biological record, duplicates included (`box_entered_on_after_first_measurement`, `first_measurement_on`); not after the Europe/Paris day of the earliest recorded `BoxMovement` of the box, `initial_location` movements included (`box_entered_on_after_movement`, `first_movement_on`; movement dates stay on Europe/Paris for now); not after the Sunday of the earliest ISO week of a reviewed week-only reconstruction, `HistoricalBoxMovement` (`box_entered_on_after_historical_movement`, `first_historical_movement_week_end`); not after the earliest transplant made from the box, its `SubcultureEvent.event_date` (`box_entered_on_after_subculture`, `first_subculture_on`). A removed movement no longer exists and does not count; the initial location period is not a movement. A field whose value does not change is not checked.
- Concurrency: the expected values and the bounds are read under the registry and Box locks, which measurement, movement, and transplant writers also take. A mismatch returns `409` with `code: box_details_changed`, the mismatched `fields`, and the `current` values of the three details. Nothing is written.
- Other writers: once a box exists, these three fields are read-only in the Django admin, and a full `Box.save()` never writes them (as for `planned_weekday`), so a stale instance cannot revert an audited edit. Writers that name them in `update_fields` still write them.
- Audit: a real change writes one `AuditLog` (`event: box_details_updated`, catalogue action of the same code) whose `modifications` hold `avant`/`apres` for the changed fields only, under the creation audit keys `note`, `volume_litres`, and `date_entree`. An empty volume or entry date is `null`, distinct from `"0.00"`. Saving identical values writes nothing. Both journals and the box `modifications` list show the before and after values; a note that is not safe to display is omitted from the journal details, not from the audit. The action is not a correction in the journal filters. Past audits, measurements, locations, movements, and lineage are not modified.
- Out of scope: changing `entered_on` does not move the initial location period, movements, or transplant dates.

## Entry points

- Models: `backend/apps/cultures/models.py`.
- Services: `backend/apps/cultures/services.py`.
- API and serializers: `backend/apps/cultures/api_views.py`, `backend/apps/cultures/serializers.py`.
- Move UI: `frontend/src/components/MoveBoxModal.tsx`; correction from movement history: `MovementCorrectionEditor.tsx`, coordinated in `App.tsx`.
- Planned weekday UI: the box header displays the day as text for non-admins. The admin select in `frontend/src/components/PlannedWeekdaySelect.tsx` saves immediately through `BoxPage.tsx` and `App.tsx`, and falls back to the last server value on failure; transplant checkbox in `SubcultureModal.tsx`. Weekday names come from the locale via `Intl` (`utils/weekday.ts`).
- Read-only location history diagnostic: `diagnose_box_location_history` (`backend/apps/cultures/location_history_diagnostics.py`). It reports facts without repairing data or inferring movements.
- Per-institution read-only diagnostic for weekly candidates, unestablished provenance, movement-to-period links, multiple open periods, pointers, and out-of-institution zones: `diagnose_box_movement_weeks` (`backend/apps/cultures/movement_week_diagnostics.py`).
- Movement correction: `backend/apps/cultures/movement_corrections.py`.
- [Inventory and status review](#inventory-and-status-review).
- Records accepted by status: [`measurements-integrity.md`](measurements-temperatures-probes.md).
- [Imports, exports, and transfers](imports-exports-transfers.md).

## Inventory and status review

The administrative inventory is scoped to the active institution. The paginated list supports search and filters without inferring status from a missing record. A box awaiting review is not ready for normal tracking: the explicit action records the required fields and preserves historical facts. Bulk actions check every box and its eligibility on the server. Selection does not grant permission. A partial load is neither an empty list nor a complete result. The tracking preview loads on demand.

For ordinary creation, Django chooses the global code in a transaction; React neither predicts nor reserves the number. Strain identity and the institution's AAA are used in the current workflow without rewriting historical identifiers. The direct compatibility route and the intent workflow are not interchangeable protocols. Do not bypass a pending intent by creating a second box.
