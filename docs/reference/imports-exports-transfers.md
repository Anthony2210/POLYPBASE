# Imports and exports

## Scientific import: foundations and exact-date acceptance

At the historical milestone on 2026-10-14, canonical/CSV preparation (`measurements/canonical.py`, `csv_import.py`, contract 1.0) and the read-only Python planner (`import_planner.py`, plan 1.1) had been integrated without a service to apply plans. The current planner remains read-only, at version **1.3**. A separate service applies the restricted exact-date plans described below; it does not provide general bulk correction or onboarding. The actor's active Admin or Technician role and the selected institution are validated. Boxes are resolved by exact code within that institution.

- Statuses: `IGNORED`, `INVALID`, `UNKNOWN_BOX`, `CREATE`, `ALREADY_MATCHES`, `CONFLICT`, `BLOCKED`. A row with no scientific values is ignored and counted. If a payload is present, both required counts must be valid. Optional fields preserve absent, blank, NULL, and zero according to their contracts.
- Any duplicate box/week in the source blocks the import, even if identical. `ALREADY_MATCHES` does not rewrite values, dates, precision, or provenance. A plan or hash is not a reservation, permission to apply, or a transactional snapshot.
- A relevant transplant in the same week as a week-only record produces `week_subculture_chronology_conflict`, with evidence deduplicated by box/week. A partial parent transplant with a known occurrence is still relevant; a zero child allocation is known. Unknown legacy occurrences or allocations are not certified as safe.
- Product decision for the future service that applies plans: all or nothing, with no unresolved errors. If there is a conflict, enter the actual observation date within the week or cancel. Do not force the import or force it to keep week-only precision. Any resolution regenerates preparation and the plan.

The approved design uses separate services for routine entry, bulk correction (expected old value + audit), and onboarding, after shared preparation and review. Lab entry and import stay outside Administration; bulk correction and onboarding remain administrative. The exact-date service adds private storage of the original source in the database, a durable plan, idempotency and receipts, and revalidation under locks. Accepted sources, including batches that create nothing, are retained without expiry or automatic deletion. Inspection and preview retain no source.

The apply API and the `MeasurementImportEntry` / `MeasurementImportPanel` components implement explicit confirmation and atomic application of valid plans with exact-date CREATE, ALREADY_MATCHES, or IGNORED rows. These components are not mounted in the active React UI; their presence does not prove that users can access the workflow. The server parses the source and mapping again, checks fingerprints and permissions, locks the boxes, and revalidates the full **1.3** plan. Its baselines include `duplicate_of_id` and `environment_source_box_id`, in addition to the precision and provenance fields introduced in version 1.2. Only canonical records count toward occupancy of a scientific slot; duplicate evidence is not removed. `application_available` reflects whether the plan is ready, never a reservation. Authorized endpoints can retrieve the receipt and download the private source. Week-only CREATE rows and named observers remain blocked. Scope, storage, limits, and validation evidence: [`../measurement-csv-diagnostics.md`](../archive/sources-fusion/measurement-csv-diagnostics.md).

Detailed contracts: [`../canonical-measurement-csv.md`](../archive/sources-fusion/canonical-measurement-csv.md), [`../measurement-import-planner.md`](../archive/sources-fusion/measurement-import-planner.md). Do not extend these guarantees to the historical importers below.

## Normalized historical import

The `import_bdd_csv` command imports normalized CSVs from `data/tables/`. It runs in a transaction and offers `--dry-run`, which rolls back writes. Its `get_or_create` and `update_or_create` operations make reruns idempotent under the current keys. This legacy path can update a record's counts on the same conventional Monday. That is not the interactive POST contract and does not authorize overwrites by a future general-purpose import service. The conversion of `numero_souche_local` still uses `or None` after parsing and can lose X=0. This is confirmed technical debt and is not fixed here. A box whose `range.csv` rows place it in two zones in the same ISO week gets no location period and no current zone: the order within the week is unknown, so the command invents no timestamp, keeps the box pending review, counts it under `locations_refused_same_week_zones`, and reports its CSV box id and week.

Any reset is strictly limited to the boxes in the explicitly targeted institution and their affected relations. An institutional import must never modify or delete another institution's data, including through a cascade.

The input file is a normalized product, not raw historical data. The confirmed contract for the biological columns in `saisir_releve.csv` is:

- `0` and `"0"` are valid values;
- blank, missing, non-numeric, negative, `NaN`, or infinite values violate the contract;
- the error reports at least the row and field;
- the entire import stops and rolls back;
- raw data processing and anomaly tracking happen in the upstream normalization pipeline.

Do not apply this contract to another import without inspecting it. Never silently replace an invalid value with zero.

`initialize_box_inventory` is a separate command for reviewing the status of a historical batch. It requires an institution, defaults to simulation, checks the expected count and fingerprint, and then sets a marker to prevent implicit reinitialization. It is not a general rule for future imports.

## Archived one-off campaigns

The 2026 workbook import (manifest generation, import, targeted cleanup, and related deactivations) and the dedicated correction tools for CLA/SME, Box 1902, PCA, species, and historical temperatures are no longer available procedures. The dedicated CCA-EOB commands had already been removed. The normalized imports and exact-date import service above are separate from these campaigns.

To trace an operation, see the [archived records](../archive/README.md) or the [reference before removal](https://github.com/Anthony2210/POLYPBASE/blob/9e00e2c6e0eb581334f9238ce041a7d3d2fafb19/docs/reference/imports-exports-transfers.md#import-historique-2026-manifeste-revu). Dated procedures and validation results do not prove that an operation ran or establish a database's current state. Do not replay old plans.

## Time precision: current storage limit

The `0009_temporal_precision` foundation preserves all existing dates and ISO keys. Conventional Mondays remain `legacy_unverified`, whether they come from the old 2026 campaign or a normalized CSV import that is still available, including new records created through that importer. No date is automatically certified or converted. The Phase 4A observer and origin fields remain unchanged.

Canonical preparation can represent `iso_week` without `measured_on`, but the Phase 3 planner remains read-only. It can classify an unoccupied week as `CREATE` with the blocking issue `week_precision_persistence_required` (`ready=False`). The new field does not enable week-only storage: `measured_on` is still NOT NULL, and the precision constraint rejects `iso_week`. This foundation did not enable any new write contract. The current 1.3 plan and its baselines are described at the top of this document.

The first backend read changes now expose `week_start` (the ISO Monday date, used only as a key) separately from `measured_on`, prepare per-box latest-record ordering, and distinguish the presence of a record from the availability of its exact day in the inventory filter. At that milestone, the changes did not enable any week-only writes or modify the planner's 1.1 baseline or fingerprint, classification, or readiness. Version 1.1 is a historical reference, not the current version. The mixed timeline, ordering across boxes, freshness rules, frontend, and exports still need changes before activation.

Schema requirements, scientific resolution, import and correction contracts, and consumers are detailed in [`measurements-integrity.md`](measurements-temperatures-probes.md#exact-requirements-for-enabling-week-only-storage-in-the-future). A future ISO Monday key must never be shown as an actual observation day.

## Diagnostics before applying constraints

Before applying a uniqueness constraint to a database with historical data, run the read-only diagnostic command for that domain. For biological records, `check_biological_measurement_duplicates` groups by box and ISO week and reports the institution, box, ISO key/week, count, record IDs, and dates.

If a duplicate exists, do not apply the affected migration or automatically choose a record to keep. Resolving scientific data requires an explicit decision. General rules for pre-migration diagnostics are documented in [`development-deployment.md`](../archive/sources-fusion/context/development-deployment.md).

## Current exports

Endpoints under `/api/exports/` are scoped to the active institution and check permissions on the server. The current downloadable export is a weekly CSV: one row per ISO week, with polyp, ephyra, estimate-status, and temperature columns for each box.

Key contracts:

- Species, strain, zone, box, and period filters can be combined.
- A box with no record in the selected period and scope is excluded from the CSV and charts.
- A cell with no record stays blank; a recorded zero remains `0`. Immediately after each count column, the CSV includes `*_polypes_estime` and `*_ephyrules_estime`: `oui` means estimated, `non` means counted, and an empty cell means the legacy estimate status is unknown.
- The zone filter uses the historical location on the date of the record.
- For a stay in the active institution, temperature uses the daily aggregate when available, otherwise the zone setpoint. Do not present this fallback as an observed temperature.
- If the record used for the weekly cell falls in a foreign stay, keep the biological values and leave the temperature cell blank. Do not use the foreign daily aggregate, the foreign setpoint, or a neighboring local stay as a fallback. The aggregate preview omits those empty temperatures and still includes real local zeros.
- A legacy environment source box from another institution supplies neither a temperature nor a zone match. Keep its biological values in the export whenever the record is in the selection; do not substitute the canonical box's stay.
- In the weekly aggregate preview API, each count total is `null` when no numeric cell contributes; real zeros stay `0`. The point's `measurement_count` counts numeric polyp cells, including zeros. A child's quantitative initialization alone is not an exportable record.
- A week can hold a bonus initial count plus a regular record. The weekly CSV keeps one cell per box and week and is deterministic, never last-wins by date: the cell shows the regular record when one exists in that week, otherwise the bonus initial count. A regular record backdated earlier than the bonus in the same week still wins the cell.
- `include_other_zones` also includes records made in other zones for boxes that contributed records in the selected zone.
- Selection, generation, and audit remain tied to the active institution. Omitting `organizations` uses the active institution; an explicitly empty `organizations=` selects no boxes.

Export options keep authorized boxes selectable, but a foreign current zone is
returned as `thermal_zone_id: null`. The weekly CSV adds estimate-status columns
immediately after the corresponding count columns; imports do not set these flags.
For movement markers in the chart preview, use [unified box history](history-revisions.md#reading-the-history):
keep the recorded time for an authorized box, show only visible endpoints, and
leave a gap with no temperature or setpoint for a foreign stay.

The `DataExport` model defines several formats. A model choice does not prove that a format has an endpoint or a UI workflow. Announce support only after checking current consumers.

## Transfers between institutions

The v1 CSV workflow was removed; compatibility routes return `410`. The [old specification](../archive/sources-fusion/transferts_csv.md) describes the historical format, not an available workflow.

### Transfer v2 — foundations integrated through Phase 5

Phase 2B was integrated into `main` at commit `20adf0a` (`feat: add transfer v2 protocol foundation`). `TransferEnvelope` / `TransferItem` are stored with stable UUIDs, the discriminator `polypbase.transfer`, and exact version `2.0`. The internal service builds snapshots on the backend from an allowlist. The strict parser is transport-independent and makes no database lookups or writes. Each source strain must have a `GlobalStrainIdentity`. The package, items, and required audit entry are created in one transaction. The scope remains an internal Python service.

Since that delivery, the following have also been integrated: read-only destination resolver (3A), identity diagnostic (3B), canonical Organization + GlobalStrainIdentity cardinality (3C), internal X allocator (4), source portable lineage projection, and opt-in protocol 2.1 snapshots (5). The default remains 2.0. Identities and lineages grant no access to another institution's operational data. The resolver's observations reserve nothing.

Phase 6 delivers a global identity and a donation proposal, without destination acceptance or changes to source stock. See [donations between institutions](#whole-box-donations-between-institutions).

### Core scientific exchange contract (internal foundation, no workflow)

`measurements/scientific_snapshot.py` defines the pure `polypbase.scientific-snapshot` **1.0** contract (no Django): a server-side selector catalog, explicit validated selection, assembly limited to disclosed selectors, strict validation, and deterministic JSON. Field states: `value` (including `0`), `null`, `blank`, `absent`. Undisclosed information is omitted from the payload; `observations: []` means no observations. Time carries its actual precision (`exact_date`, `legacy_unverified`, `iso_week`). A week-only observation never emits a day or a Monday date. A later version adds keys without changing the meaning of existing ones. Unknown versions are rejected.

`cultures/scientific_projection.py` builds a read-only projection of a Box from the explicitly supplied source institution. It uses the existing read rule (active membership or technical superuser), treats out-of-institution, merged, and nonexistent boxes identically, and reads only canonical records and disclosed columns, with a constant query count. Scope (institution, merge status, existence) is always determined from the `cultures_box` row alone. Strain/Species/GlobalStrainIdentity and the strain eligibility check are read only if an `identity.*` selector is disclosed. Validation returns diagnostics, not exceptions, when JSON lists or objects appear where scalars are expected. No account, note, other Box, lineage, temperature, or row ID is read or emitted. A missing `GlobalStrainIdentity` stays `null` and is never created. No transactional snapshot is guaranteed. Authorization for [external sharing](organizations-permissions-sharing.md#external-read-only-sharing) is handled separately from this foundation.

## Tests to target

- Real zero versus a missing or invalid cell.
- Full rollback of an import that fails.
- Dry run with no persistence.
- Strict institution scope, using two institutions.
- Idempotency under the designated keys.
- Empty export versus a `0` value.
- Combined filters and historical location.
- `include_other_zones` enabled and disabled.
- Permissions and `AuditLog`.

Entry points: `backend/apps/cultures/management/commands/`, `backend/apps/exports/`, and `frontend/src/components/ExportsView.tsx`.

## Whole-box donations between institutions

**Status.** The proposal and pre-reception step backend (`pending`, `accepted`, `given`/`shipped`, `refused`, `cancelled`, `not_received`) and the box page's donation history reader are implemented. Reception (receiver box creation/reuse and ownership episode handoff), post-donation access, species/provenance at reception, and the new UI screens are not implemented yet. See [DECISIONS.md](../DECISIONS.md).

**Identity and codes.** A box has two codes: a permanent global identity used by the box page link and QR code, and a local code in each institution's naming scheme. This is a decided change, not current behavior: today the link uses the local ID (`Box.global_code`). The global-identity link will work at every holder, with each institution seeing only what it is allowed to see. Old `/boxes/<local ID>` links will keep working. `GlobalBoxIdentity` represents the same biological box across local representations. A donated box keeps the same box page and identity: it changes institution and local code and keeps its full history, with no starting count entered. If it returns, new data appear on the same box page and it takes back its former local code, which stays reserved while the box is away. Data model direction: one box row per institution, all linked by the permanent identity; the box page assembles the history slices each viewer may see, and on return the former row is reused. Do not change `Box.organization` to simulate a transition. A transplant is a different box, not a new ownership episode.

**Ownership episodes (current).** `BoxOwnershipEpisode` records each holding period of a chain: sequence, institution, the institution's own box row (`local_box`), start, end, and arrival provenance. Each institution holds a chain through one row: a return appends a new episode on that institution's former row, so the row, its local code, and its history stay as they were, and a second row in the same institution is refused (`box_representation_not_reused`). A row never changes institution and serves one chain only; at most one episode per chain and per row is current. A new holder's row must carry the chain's Global ID, and a chain left unlinked by migration `0029` cannot change institution. An arrival cites either a Transfer v2 item or the donation proposal that carried the box (`arrival_proposal`, at most one arrival per proposal, matching the chain, destination, and previous episode); the previous episode ends exactly when the next one starts. `cultures/box_ownership.py` provides the internal service (`append_ownership_episode`, `former_representation`); it has no route, audit, or status change yet, and the box statuses, proposal states, and reception workflow above are still to be implemented. Migration `cultures.0034_ownership_episode_row_reuse` changes only the schema; its rollback is refused once a row has been reused or a proposal cited. `verify_ownership_chain` reports `representation_not_reused` for a chain with two rows in one institution.

**Identity link (current).** Each `GlobalBoxIdentity` (donation chain) points to the operational Global ID of its box (`box_identity` → `BoxGlobalIdentity.global_id`, one-to-one, set once at creation). Enrollment links it in the same transaction and refuses a box without a Global ID (`box_global_identity_required`, 409); it never allocates a Global ID, so the allocation rule in [Boxes](boxes-lifecycle.md) is unchanged. A second chain for the same Global ID is refused. Migration `cultures.0029_link_global_box_identities` links only unique matches: chains whose box has no Global ID, chains without an episode, and ambiguous matches stay unlinked, and `check_data_health` counts them (`unlinked_box_identity`). Existing UUIDs are never rewritten. The link identifies; it never grants access to another institution's box row.

**Proposal.** In **Administration > Sending and receiving**, a source Admin proposes donating an entire active box to another eligible institution, choosing the handover mode (`in_person` or `shipped`; optional in the API while the legacy screen is unchanged). The preflight writes nothing. Sending requires confirmation of the history (`history_verified: true`, `history_sha256`) and a `request_id` for identical replay. The server revalidates identity, eligibility, and current history. The details shown to the recipient contain no records, notes, person names, foreign locations, history fingerprint, or local box ID. If the box's history, stock, or movements change while a proposal is pending, acceptance is refused until the sender rechecks (`POST /api/box-donations/<proposal_id>/reverify/`).

**Statuses and handover (current; reception is PR 7).** Steps: proposed (`pending`) -> `accepted` -> `given` (in person) or `shipped` -> `received` (PR 7), with final ends `refused`, `cancelled`, and `not_received`. At most one open proposal (`pending`, `accepted`, `given`, `shipped`) may exist per `GlobalBoxIdentity`. The receiving institution's Admin accepts or refuses before handover; refusal after handover is not available. While `accepted`, the box remains `active` and in stock at the sender with records and movements allowed. The sender declares `given` or `shipped` with a handover date (`handed_over_on`: not in the future in Europe/Paris, not before the last canonical record, movement, current location start, box entry date, or a transplant made from the box); from then on the box becomes `transferred` with no current location, open location periods close, laboratory writes are refused, and `sender_history_end` bounds the sender's history to `handed_over_on` before reception. The sender may cancel until reception; cancelling or marking `not_received` after handover returns the box to `active` in a sender-chosen active location (recording a `REACTIVATION` movement without consuming the weekly ordinary movement slot). Every transition checks `expected_revision`, acquires locks in the documented order, supports idempotent replay via `request_id` (`BoxDonationTransitionReceipt`), and writes one catalogue-validated audit action for the owning institution. Reception (receiver date, box creation/reuse, ownership episode handoff) remains to be implemented in PR 7.

**Visibility on the box page.** On the box page of a donated box, the receiving institution sees all records, movements, and temperatures (temperature matters as much as counts), but not notes or authors. Locations of another institution are shown as "location name (institution name)". This applies only on the box page of a donated box; location masking is unchanged everywhere else. It partly replaces the December 3, 2026 rule that foreign temperatures are never shown.

**Box page API (PR 8).** `GET /api/boxes/<box_id>/donation-history/`
uses the local box ID in the authenticated, explicitly selected institution. The
ordinary detail, Overview, history editor, temperature routes, sharing and exports
keep their existing contracts and masking. The box page will fetch this endpoint
separately; reception must commit the receiving row, the ownership handoff and
any proposal receipt state together before it can return history.

The reader verifies the chain linked to the requested row's permanent identity:
contiguous episodes, matching institutions and representations, and a single
last, open episode for the requested row in the active institution. A pending
transfer on a `transferred` row does not grant history access. An arrival citing
a donation proposal must match the preceding episode and cite a received proposal.
A valid local row without eligible history returns `200 {"slices": []}`, including
for a former holder or an unresolved or inconsistent chain. A row outside the
active institution returns `404`. Knowing a global ID, a proposal ID or a share
URL does not grant access.

The response contains ordered **earlier** slices identified by `sequence`, not
foreign row IDs. `is_local` marks an earlier tenure on the current institution's
own row after a return. Keep ordinary detail for local editing and do not append
`is_local` records to its local record list. Slices use explicit allow-lists for
canonical scientific records, recorded movements, occupancy and recorded
temperatures. Location labels (`name`, `institution_name`) are allowed only for
the institution of that slice. Notes, observations and authors are always marked
`not_shared` in `disclosure`, regardless of whether they exist. DNA, account,
audit and probe data are not included.

Instants use half-open ownership windows (start inclusive, end exclusive). An
unknown origin start stays `null`. The sender's declared handover can cut off
readings before the next episode starts. Daily temperatures are UTC zone-day
aggregates supported by recorded occupancy; a historical temperature keeps its
ISO week and is included only when that week fits in one slice. No values are
synthesized between periods or attributed to an ambiguous episode.

**Access after a donation.** The former holder keeps access to the data from before the donation and can request access to records made later. The current holder accepts once and can revoke. In a chain A -> B -> C, the current holder sees the full history; access granted by B to A does not cover records made at C, so A asks C. A share link opened by the sender keeps working after the donation, but shows nothing after the end of the sender's history.

**Species and provenance at reception.** The receiver sees the species from before the first donation and the current species. It picks one of the two, another of its own species, or creates a species; "unknown" is allowed. Strain: create a new strain or attach to a known strain. Nothing is remembered between donations. On return, if the species or strain was changed at the other institution, the receiver is shown the change and chooses to keep its own classification or adopt the change; the choice is audited with before and after values. Implementation must first check whether this changes past records or per-strain statistics, and must ask before going further if it does. Provenance: each institution enters the code it wants and may tick "unknown" (country, location; species on the taxonomy side). An old provenance code that cannot be split stays usable as is. A country may have several provenance codes.

**Exports (deferred).** For the first version, the receiver's exports and weekly CSV do not include history from before reception. To revisit later.

**Earlier limit (superseded).** The destination cannot accept the proposal or create a local representation. No ownership, stock, record, or movement is transferred. The source box remains operational. The source can cancel only through the API, with `expected_revision`. See the [routes](api.md) and the [separate sharing contract](organizations-permissions-sharing.md#external-read-only-sharing). **Superseded by the December 7, 2026 donation decisions above** for acceptance, reception, and ownership.

**Earlier confidentiality note (superseded).** Confidentiality for a future completed donation remains undecided. The #116 movement read rule does not decide what a donation recipient may see. **Superseded by the December 7, 2026 donation decisions above.**
