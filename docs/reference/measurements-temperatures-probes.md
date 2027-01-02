# Measurements and scientific integrity

## Exact-date CSV import

The import service in `measurements/import_apply.py` reuses the box lock,
`save()` for allocating sequences, and the weekly constraint, without applying
interactive-entry defaults. Migration `0010_measurement_import_receipt` allows
NULL for `culture_status`, `needs_attention`, and `notes` to preserve unknowns
in imported data. It does not rewrite existing rows. Routine entry keeps its
defaults and still rejects explicit NULL. The source, canonical states, plan
1.3, result, and audits are kept in an immutable private receipt in the same
transaction. `user` is the import actor; the original observer remains
NULL/not_recorded. No iso_week storage or conversion of precision is enabled.
Current contract: [`../measurement-csv-diagnostics.md`](imports-exports-transfers.md).
The current plan adds `duplicate_of_id` and `environment_source_box_id` to the record baselines, in addition to the precision and provenance fields introduced in version 1.2. The planner remains read-only; the separate import service is limited to exact dates. References below to a “future service that applies plans” and versions 1.1/1.2 describe earlier stages, not an absence of this restricted acceptance today.

## Zero invariant

`0` is a real scientific value. No record means no row; a missing optional value stays `null`. No serializer, filter, chart, import, export, or frontend fallback may replace `0` with a blank or turn a blank into `0`.

`BiologicalMeasurement.strobila_count` accepts `NULL`, meaning “not measured” for historical records whose source did not measure strobilae (2026 import). `0` remains a real value, and existing zeros are never rewritten. Routine entry is unchanged (default `0`; the API and form reject `null`). The box creation bonus record also keeps `NULL` (“not observed”): the initial count observes polyps only and never stores a `0` strobila count. The dashboard total is `null` if there are records but no known values.

A `0/0` record therefore exists and is distinct from no record. Test both cases explicitly, including updates to zero and aggregation.

## Biological records

`BiologicalMeasurement` associates a box and a date with counts of polyps, ephyrae, and strobilae, optional salinity, a culture status, an attention flag, notes, and an author. Nullable `polyp_count_estimated` and `ephyrae_count_estimated` distinguish estimated values (`true`) from counted values (`false`); old rows remain `null` because their method is unknown. A flag is only meaningful with its count. Interactive writes default omitted flags to `false`; an estimate cannot be saved without its count. A transplant child bonus record does not ask whether its allocated count is estimated, so both estimate flags remain `null` (unknown).

The database guarantees at most one **regular canonical record** per box and ISO week. The `unique_biological_measurement_per_box_week` constraint on `(box, week_start)` applies only to rows where `duplicate_of IS NULL` and `origin <> 'box_creation'` (migrations `0014_measurement_canonical_evidence` and `0020_bonus_record_week_slot`). Duplicate evidence linked by `duplicate_of` is kept read-only and is not a second canonical record. The `origin=box_creation` row (box creation or transplant allocation) is a **bonus record**: it never occupies the week's slot, so a regular record can be entered the same day or any later day of that week, and the bonus alone never validates the week (weekly planning, anomalies). It still appears in the record history and the box chart as the first point, labelled as the initial count. The default, base, and reverse managers include it. Scientific readers must select `.canonical()`, including through `box.biological_measurements.canonical()`, before calculating, selecting the latest record, or exporting; the weekly-slot readers use `.weekly_slot()` (canonical minus bonus). This filtering must not hide evidence in audits or reviewed operations.

The interactive POST follows these rules:

1. Open a transaction and lock the box.
2. Create the regular canonical record and return `201` if the week's slot is free; a bonus record in that week does not block it.
3. Return `409 measurement_week_conflict` without mutation if a regular canonical record already exists in the week, including on the same date or for `0/0`.
4. Write the audit in the same transaction, without generating or synchronizing alerts.

Two concurrent creations are thus serialized under the same rule as two sequential operations: one final canonical record and a conflict for the second. The conditional database constraint on `(box, week_start)` remains the final protection against two canonical records. Keeping duplicate evidence does not weaken it. `save()` computes the key from the date. There is not yet a dedicated Monday/date CHECK for bulk or SQL paths that bypass it. These paths do not guarantee permission, auditing, or scientific consistency of the key. Correct an existing record only through the designated PATCH.

An inactive box rejects new records (`400` with `code: "measurement_box_inactive"`). An authorized user can correct an existing historical record. Check status under lock at write time, not just in the UI.

The `check_biological_measurement_duplicates` command runs a read-only diagnostic before a constraint is applied to an existing database. It groups regular canonical records by box and ISO week (bonus `box_creation` rows are excluded: a bonus plus a regular record in one week is valid since migration `0020`) and lists the institution, box, ISO key/week, count, and affected record IDs and dates. It never chooses which scientific data to keep.

## Record observer and origin

The backend foundation distinguishes scientific attribution from the last actor to write the record:

- `user` keeps its historical contract: the creation actor, then the actor of the last ordinary correction. `user_identity` is unchanged; ENTRY/UPDATE audits identify their respective actors.
- `observer_status` is `known`, `not_recorded`, or `legacy_unestablished`. `original_observer` is an optional account reference, separate from `user`.
- `origin` is `direct_entry`, `file_import`, `box_creation`, or `legacy_unclassified`. `box_creation` (migration `0019_box_creation_initial_origin`, after `0018_box_1902_preservation`) explicitly identifies the initial polyp count entered when an ordinary box is created, and since the bonus-record change also the allocated polyp count of a transplant child (same transaction and audit as the transplant): observer `known`, precision `exact_date`, at most one per box (partial constraint), and never assigned to an imported or existing record. Since migration `0020_bonus_record_week_slot` this record is a bonus record that never occupies the weekly slot and never completes the week. The record appears in the box Details table; the chart popover identifies it as an initial count. `import_format` is blank outside file imports; only `csv` is currently defined. `imported_by` is an optional account reference, never an implicit observer.

The ordinary POST captures the authenticated account once as the known observer and sets the origin to `direct_entry`. PATCH preserves these fields, including for a legacy record or a deleted observer account. Provenance fields are not on the ordinary write allowlist. Client values are ignored, just as for the older non-editable identity fields. This foundation adds no observer picker, attribution endpoint, or service to apply imports.

Migration `0008_observer_origin` only adds fields and constraints. All existing records remain `legacy_unestablished` / `legacy_unclassified`, with null accounts and a blank format. The migration never copies `user`, rereads a source, or calls the current `save()`. Historical CSV/2026, v1 transfer, seed, and admin paths keep these defaults for new rows. Those paths do not automatically prove origin or observer. The fields are not editable in generated forms or admin.

New or replaced account references are checked against membership in the box's institution in `clean()` and `save()`. The ordinary service still requires an authorized active role. An unchanged historical reference does not block a correction if the membership has since disappeared. Technical writes through `QuerySet.update()`, `bulk_create()`, or SQL bypass this Python relationship check. Any future import service must therefore enforce institution scope and permissions explicitly.

### Read contract and identity retention

The existing serializer adds `observer_status`, `origin`, `import_format`, `original_observer_identity`, `original_observer_display`, `imported_by_identity`, and `imported_by_display`. Identities come from live accounts. Display reuses first name + uppercase last name, then falls back to email, never the technical username. No additional account ID or personal snapshot is exposed or stored.

Deleting an account sets its references to NULL without changing attribution status, origin, or scientific revision. `known` with a NULL reference means attribution was established but the account is no longer available, **not** that an external name was stored. Do not implicitly reclassify it as `not_recorded` or legacy. This foundation retains no name or email after deletion.

For the future frontend, `not_recorded` corresponds to “Observateur non renseigné” / “Observer not recorded”. The “Importé par” line is reserved for `origin=file_import` and uses the format actually stored. It is absent for `direct_entry`. Do not infer CSV origin from an old date or missing account. How to display `legacy_unestablished` and `known` without an account remains open; no frontend presentation is changed here.

Storing external observer names and snapshots of deleted accounts awaits an explicit product policy for personal data retention. No fake accounts are created. A service to apply imports and its reliable source metadata remain outside this foundation's scope. The existing planner keeps its versioned contract: its old `MeasurementBaseline.observer_id` still means `measurement.user_id`, not the new scientific observer. Changing that contract is a separate task.

## Time precision foundation (week-only storage not enabled)

`temporal_precision` is a non-editable backend field exposed read-only by the record serializer:

- `legacy_unverified`: a date is stored, but this foundation did not establish it as the actual observation date. This status proves neither an incorrect date nor week-only precision. It includes existing rows, even `direct_entry` rows, and technical creations or imports outside the ordinary service.
- `exact_date`: the ordinary creation service received an explicit, validated observation date. This is an entry contract, not independent verification that the date is scientifically accurate.

The additive migration `0009_temporal_precision`, after `0008_observer_origin`, sets the default `legacy_unverified` without inferring anything from weekday, origin, author, or observer. It uses no `RunPython` or calls to the current `save()`. Dates, ISO keys, IDs, counts, zeros, NULLs, sequences, timestamps, box revisions, audits, and transplant snapshots are preserved. Even a synthetic 2026 Monday is neither certified nor converted.

The ordinary POST still requires `measured_on` and sets `exact_date` on the server. The precision field is not on the write allowlist; client values are ignored as with provenance fields. A partial or empty PATCH, or one that explicitly corrects the date, preserves existing precision, observer, and origin. **Open product question:** is an explicit correction of a legacy date enough to establish an exact observation, and with what evidence and permissions? No implicit change in precision or conversion endpoint is added.

`measured_on` remains NOT NULL. This foundation does not change `week_start`, the ISO calculation in `save()`, scientific ordering, resolver priority, or audits. The current `(box, week_start)` uniqueness rule applies only to canonical records, as described above. The `measurement_temporal_precision_supported` constraint allows only the two values above, even outside Python validation: `iso_week` is rejected even with a fabricated Monday. This phase preserves how legacy dates are interpreted at runtime and does not resolve their uncertainty retroactively.

### First read changes for time precision compatibility

The shared `cultures.BiologicalMeasurementSerializer` now exposes `week_start` read-only, in the same `YYYY-MM-DD` ISO date format as `measured_on`. This Monday is solely an **ISO week key**, never a substitute observation day. `measured_on`, `temporal_precision`, scientific values, and existing identities and provenance stay unchanged. List, detail, record history, inventory, and dashboard responses that use this serializer get the additional field without extra related-object loading.

All responses using this serializer return `null` for both `environment_source_box` and `environment_locations` when the source is missing or belongs to another institution. A visible source without recorded, visible periods still returns its ID and an empty list of periods.

The serializer can already represent an unsaved object with `measured_on=None`: a record remains an object with an ID, values, and week key, distinct from `latest_measurement=null` (no record). This does **not** change input validation: POST and PATCH still reject an explicit null date. The `iso_week` test fixture is never saved.

Per-box reads (list/detail/inventory prefetches, record GETs, serializer fallbacks, and the latest recorded biological salinity) sort by `-week_start`, then `-created_at`, then `-pk`. For readers filtered with `.canonical()`, canonical `(box, week_start)` uniqueness and current key calculation guarantee the same latest record for current valid data, including at ISO year boundaries. Technical sort keys do not establish an observation chronology. `current_polyp_state` sources and their priorities, and snapshots, are unchanged.

The inventory's “sans relevé” filter, shared with bulk selection, uses a box-correlated `Exists` rather than checking if the latest record date is null. Zero is still present; an unknown strobila count stays `null`. Age and historical creation rules still use existing dates, with no new threshold or substitute Monday.

**Consumers that still need changes before any week-only storage:**

- `cultures/biological_timeline.py` still calls `measured_on.isoformat()` and sorts records and transplants together by effective date. Substituting Monday would impose an undecided within-week priority; this read path is intentionally unchanged.
- The dashboard sorts latest records **across multiple boxes** by date. Weekly uniqueness per box does not allow this sort to be replaced without changing the current within-week order.
- `cultures/polyp_state.py`, scientific resolution and transplant snapshots, Actions/audit, history/overview, forms/admin, and write services still require actual dates.
- Inventory age and the first record date for the historical cohort need an explicit rule for unknown dates. No age or biological creation date is inferred from `week_start`.
- Planner 1.1 keeps `MeasurementBaseline.measured_on` required and keeps its current fingerprint. The parser, classifications, and readiness are unchanged.
- Frontend types and consumers still expect non-null dates (history, inventory, entry, sorting, charts, labels). Exports and transfers remain to be examined separately.

These changes do not alter the schema, constraints, `save()`, or writes: `iso_week` still **cannot be stored**.

### Foundation for comparing scientific time intervals (not enabled)

`measurements/scientific_time.py` provides `ObservationTime`, an immutable, pure representation of precision, `measured_on`, and the `week_start` key, with ISO year/week. `from_measurement()` reads only these scalar fields, with no query or mutation when they are already loaded. Week-only objects used in tests are never saved. Inconsistent combinations are rejected without inferring precision.

`compare_operation_day()` expresses **the observation relative to the confirmed operation's local day** (not the reverse):

- Exact or legacy date: `before`, `after`, or `same_day`. The last preserves the existing date-based eligibility rule `measured_on >= operation_day` without proving within-day order.
- Week only: the possible interval runs from Monday through Sunday inclusive. `before` if its Sunday precedes the operation; `after` if its Monday follows the operation; otherwise `unresolved`, including at both ends.
- Unconfirmed occurrence: pass `None`; the result is `unresolved`. A legacy event date does not, by itself, confirm that the event occurred.

These bounds describe uncertainty, never an actual observation date. Counts (including zero), technical sequences, `created_at`, and import timestamps do not resolve an overlap. The comparison does not select a source: a chronologically later record must still meet the existing consumption and sequence rules. Corrections, immutable sequences, and snapshots stay unchanged.

**What blocks resolver integration:** `current_polyp_state` currently exposes either a count usable for a transplant or `None` when no eligible absolute source exists. It cannot distinguish a present observation whose chronology is unresolved. Filtering that observation out could wrongly make an older result authoritative. Returning its count would let it be spent; returning `None` alone would conflate ambiguity and absence. The transplant service, aggregates, and API and frontend consumers must adopt an explicit status before integration. No biological fallback is introduced here. The SQL resolver and its bounded prefetches stay unchanged.

Before allowing NULL dates, adapt filtering, evidence selection, and fallback together. The `measured_on >= operation_day` filter would exclude NULLs, and the current descending sort puts them first on PostgreSQL but last on SQLite. Explicit NULL placement is not a decision about scientific priority. A prefetch limited to one source must not discard evidence of ambiguity.

**Requirement for the future reverse guard:** if a week-only record already exists when a transplant is requested, reuse the interval comparison under the box lock, capturing the occurrence and local day once before any write or code reservation. The import path must check the same compatibility under that lock, not just in the planner. No new rejection is enabled. The product must decide how to handle an overlapping operation and its resolution workflow. An overlapping import already requires an exact date and cannot be forced.

Distinguish occurrence from quantitative source. A partial parent transplant has a documented occurrence but no absolute transition. A zero child allocation is known; a NULL allocation is not. A legacy event with no confirmed occurrence gives no certain operation date. No conflict in the planner's current filters therefore does not certify that all incomplete histories are safe. How to handle these histories conservatively before activation, and the contract for unresolved states and aggregates, still need decisions, without reconstructing history.

### Internal discovery of evidence for an observation (not integrated)

`cultures/scientific_evidence.py` provides `discover_observation_evidence(box=..., organization_id=..., observation=ObservationTime(...), source_sequence=None)`. The institution is the active context authorized by the calling backend. The function rechecks that the stored Box belongs to it and filters child relationships on both institutions. This is not a user permissions API.

The immutable result contains **factual summaries**, not an exhaustive set of events or a new stock state:

- Confirmed complete or partial parent operations, grouped by the time relationship of the observation to the operation.
- Known child initialization, including zero, or unknown allocation (`NULL`), from the explicit allocation relationship, never from similar codes.
- Legacy parent or child operations without a confirmed occurrence: unknown operation day and `unresolved` relationship, without using their `event_date`.
- Consumption barriers only for complete operations and known initializations that are confirmed. Each summary exposes their count, maximum barrier sequence, and number that consumed the supplied sequence (`source_sequence <= barrier_sequence`). The last stays `None` if the observation sequence is unknown. Zero only means none of these barriers consumed it, not that the source is eligible.

SQL partitions events using the `ObservationTime` bounds; returned relationships use `compare_operation_day()`. The exposed day bounds are for operations in the group, not a reconstructed observation day. Any week/operation overlap, including Monday and Sunday, remains chronologically unresolved regardless of consumption facts. A consumed ambiguity stays visible without blocking or choosing a newer authoritative source.

Discovery makes three queries: scope check, SQL parent aggregate, and one-to-one child allocation. It covers every event for the Box in at most seven parent groups and one child summary, without an arbitrary cutoff or loading records. Result volume and query count are bounded. Work for the aggregate remains proportional to that Box's history. Exhaustive test references are limited to small, isolated histories.

No calls are added to the resolver, serializers, totals, writes, or imports. This read alone provides no lock or concurrent snapshot guarantee. Future integration needs its own transactional contract and decisions on open resolution questions. Weekly constraints, corrections, sequences, snapshots, and the inability to store `iso_week` all remain unchanged.

### Internal resolution of a week-only proposal (not integrated)

`cultures/scientific_resolution.py` adds `resolve_week_observation_state(box=..., organization_id=..., measurement=...)`. It handles **one unsaved `iso_week` proposal** in a free week, compared with already stored dated sources. It reuses factual discovery and the existing date-based resolver. It does not reconstruct history or retroactively certify legacy occurrences. The supplied institution must still have been authorized by the server caller. No public consumer, aggregate, import, or write service calls it.

- An absolute count of zero is known. A proposed `NULL` count is invalid, not zero. Unknown child allocations do not become initializations.
- A consumed proposal never becomes eligible again. A later complete transition establishes an absolute after value; an observation entirely before the latest barrier does not replace it.
- An observation entirely after the latest barrier also needs a known, higher source sequence. An unknown sequence stays unknown, with `unresolved` and the internal reason `unknown_source_sequence`. No biological order is inferred from the sequence.
- A still-relevant overlap, including on Monday or Sunday, remains `unresolved`. Partial operations, unknown allocations, and legacy occurrences are not quantitative barriers. Overlaps and unknown occurrences in these cases are handled conservatively. This does not define a policy for accepting or rejecting writes.
- An eligible stored record from a strictly later week wins over the older proposal, even if it is ambiguous: the proposal cannot outrank that record under the existing biological priority rules. An older count is never selected by ignoring a still-relevant, unresolved newer proposal.

The internal contract remains `known / no_eligible_source / unresolved`. The public interface still rejects any unresolved state. The selected proposal has internal provenance `week_observation` with an ISO key, without inventing a day, ID, or timestamp. An occupied week is rejected as incompatible input to this hypothetical comparison, with no new write guard or replacement or correction rule.

Discovery takes three queries, the week check takes one, and the date-based fallback takes at most three: **at most seven queries**, regardless of the number of operations, or four if the fallback was already prefetched. SQL summaries stay bounded without truncation. The SQL cost of aggregation still depends on the Box's history. Public prefetches do not change. Objects and prefetched data must be fresh. The read guarantees neither a lock nor a concurrent snapshot. Do not call it in a loop over a list of boxes.

**Intentional limit:** no batch resolution of synthetic proposals and no general reconstruction of mixed history. Product policy for overlaps involving partial or unknown operations or legacy data, their resolution, and reverse guards still needs approval before integration. No schema, snapshot, audit, permission, API, or import service is changed. `iso_week` still cannot be stored.

### Exact requirements for enabling week-only storage in the future

A future `iso_week` row must have `measured_on=NULL` and an explicit ISO week key (`week_start`, with Monday used only as a key, never as an observation date). The display might read “Semaine 40 · 2026”, without inventing a day. This representation **cannot be stored** in this phase.

Before enabling it:

1. Change `measured_on` nullability, the precision choices, and the precision constraint. Enforce allowed exact/legacy/week combinations and validate ISO keys. Decouple `save()`/`week_start_for()` from a required date while preserving weekly uniqueness. Define precision transitions and their audit without inference or automatic historical conversion.
2. Integrate interval comparison after deciding the unresolved-state contract and the reverse guard. Implement scientific resolution for observations known only by week, particularly before or after a transplant within the same week. Adapt `cultures/polyp_state.py`, its queries and prefetches, and transplant calculations and snapshots without imposing arbitrary priority.
3. Complete the first read changes described above. Corrections, history/timeline, cross-box sorting, inventory freshness and historical creation, Actions/audit, and forms/admin still use a required date. The additive contract and latest-record ordering per box do not suffice to enable storage.
4. Adapt frontend types and consumers (entry, dates, sorting, charts, inventory, labels) and exports (periods, historical location, daily temperature). Define rules for weeks that overlap a period boundary or a movement rather than choosing Monday.
5. Version the planner baselines and fingerprints if needed. The baseline at this stage requires a date and does not include precision. Define legacy/exact/week comparisons and an authorized, institution-scoped, locked, atomic, audited service to apply imports that preserves missing/NULL/0 and Phase 4A provenance. Review historical imports and transfers separately without reinterpreting their existing conventions.
6. Validate migrations, constraints, transactions, and concurrency on isolated disposable PostgreSQL, then validate consumers and time boundaries. Remove the `week_precision_persistence_required` planner block only when everything is ready.

The foundation and first read changes do not meet these remaining requirements. No changes to the UI, charts, exports, or historical imports are enabled.

## Current state and quantitative transplants

`latest_measurement` remains the latest ordinary record and retains its freshness and ISO week rules. `current_polyp_state` is separate: the server resolves an absolute observation, the absolute result of a parent transplant, or a child's absolute initial allocation. It never subtracts all historical allocations from the latest record.

A quantitative transplant creates no parent `BiologicalMeasurement` and no fictitious ephyra or strobila count. Its child allocation is stored separately in `SubcultureAllocation`; the child timeline's initial-count bonus measurement copies that allocation, but both estimate flags are `NULL` because the transplant allocation workflow has no estimate input. It can coexist with an ordinary record in the same week for both parent and children. Ordinary writes and transplants share the box lock and a source sequence. Opaque revisions invalidate stale intents. Correcting an old record does not rewrite the snapshot or allocations of an accepted transplant. Typed history distinguishes editable records from non-editable transplant events.

A partial transplant (at least one child allocation `null` or omitted) keeps the known before value but has `null` for total and after. Its revision invalidates intents without a scientific transition. All resolver paths, including record-priority subqueries and prefetches, ignore these events as parent sources and unknown allocations as child initializations. History keeps the partial event without a quantitative after point. A child with an unknown allocation gets no invented initialization entry. Zero remains a known initialization. Weekly and correction rules stay unchanged.

See [`boxes-lifecycle-locations.md`](boxes-lifecycle.md) and [`../../backend/QUANTITATIVE_SUBCULTURE.md`](annexes/quantitative-subculture.md) for transplant and resolver details. The proposed order of remaining stages (explicit contract, guard, consumers, schema, planner, then services that apply plans) and review evidence are tracked in [`../../POLYPBASE_CURRENT_STATE.md`](../archive/etat-historique-2026-10-14_2026-11-16.md), without enabling any undecided business rule.

## Manual location salinity

`POST /api/thermal-zones/<id>/salinity/` creates a reading, and
`PATCH /api/thermal-zones/<id>/salinity/<measurement_id>/` corrects one.
`PATCH` on the create route and `POST` on the detail route return `405`,
regardless of the identifiers. Salinity history and write permissions are unchanged.

## Temperatures

`TemperatureMeasurement` stores an individual timestamped measurement from a `Probe`. It is unique by probe and timestamp. `DailyTemperature` stores a daily aggregate for a zone and is unique by `(thermal_zone, date)`.

### Dated probe-location assignments (December 14, 2026)

`ProbeLocationAssignment` records a probe's service at a thermal location as a half-open interval `[valid_from, valid_to)`. An unset end is open. A probe can serve multiple locations at once, but only within its institution. Intervals for the same probe-location pair cannot overlap; PostgreSQL enforces this with a GiST exclusion constraint (including `btree_gist` for scalar equality). Intervals for different locations may overlap. The database cannot safely express the institution equality across the probe and location foreign-key joins with an ordinary row constraint; model validation and the nightly data-health check enforce and detect it.

Each row keeps `created_at`, nullable `created_by` for inferred legacy rows, and `inferred`. Both assignment foreign keys use `PROTECT`. `Probe.thermal_zone` remains the probe's physical location and is not the source of service membership. Current assignment intervals now drive monitoring, latest readings, manual-entry blocking, silent-probe alerts, and new daily aggregates. A location's daily mean gives every contributing probe equal weight, regardless of its reading count. Zone series and effective-temperature sources select raw readings only while an assignment is valid and condensed buckets by the bucket's assignment slice. Legacy unassigned buckets are available only when that location is the probe's sole source; if a corresponding assigned slice exists for the period, the legacy copy is not counted. Daily recomputation follows the same rule and includes legacy buckets overlapping the local day.

Only institution admins may add or end assignments. These writes are atomic, institution-scoped, row-locked, audited, and server-timed: the first assignment to a location starts at its creation time; every later add, end, or replacement starts/ends at the time of the change. The first start is resolved from the location creation audit, then the earliest reliable daily-temperature or box-location evidence. If no reliable evidence exists, the write is refused. API clients cannot submit an effective timestamp. A first assignment fills probe-derived history from raw readings and condensed buckets since location creation, but never overwrites manual or historical daily rows. A condensed bucket whose period begins before location creation is excluded whole; filling begins with the first bucket starting at or after creation. Shared probe data is used for each served location. New condensed data keeps assignment attribution so readings on opposite sides of an assignment change remain separate.

The additive bucket-attribution migration adds the nullable foreign key as `NOT VALID`, creates a separate lookup index on the new assignment column concurrently, validates the foreign key in a separate step, creates replacement partial unique indexes concurrently, then removes the old unique constraint. It preserves legacy buckets with no assignment attribution; the first-assignment history fill can copy those buckets into the new assignment slices. The old application can continue writing unassigned buckets between migration and deployment. The schema changes do not rewrite or delete existing bucket or daily-temperature rows. Migration 0023 refuses reversal while any assignment-attributed bucket exists, because dropping the attribution would discard slice history; reverse it only after those slices have been removed through an explicitly approved recovery procedure. This is designed for the ordinary migration broker; production execution and lock duration still require the normal approved migration plan and have not been verified here.

`Probe.location` is free text describing the probe's physical placement, not an assignment.

Manual entry adds a value to the daily aggregate. It does not create an individual row per entry. The API locks the `ThermalZone`, an existing synchronization point even before the first aggregate, then locks the `DailyTemperature` row if it exists. Two concurrent first entries or two concurrent updates are therefore serialized.

Mean, minimum, maximum, and count must represent all accepted entries. The aggregate and audit are in the same transaction. An audit error rolls back the operation. Do not change precision rules or turn entries into individual history without a business decision.

The models accept several probe types. Their presence does not prove that automatic ingestion via a connected service works; check the routes and services. See the [iMinilide contract](#iminilide-probe-collection-october-29-2026-decision) below.

### Box records chart (product decision, November 28, 2026)

The box records chart (`BiologicalTrendChart.tsx`, also used by the Overview and the export preview) plots the box temperature from `GET /api/boxes/<id>/temperatures/`: the `DailyTemperature` of each zone on the days a recorded `BoxLocation` of the box (or of a merged identity) covers. A day is a probe-derived or manual daily aggregate (`computed_from_probes`); it is never created for a period. Week-only `HistoricalTemperatureReading` values come from the historical endpoint; since the setpoint-fill decision they follow the same probe-curve style as the daily series, and their tooltip keeps the ISO week number and the measured period, because they are not observed days.

- Daily temperatures keep the green temperature color and are drawn like the probe curves: a line between real readings, no marker per day, and the light min/max band (`probe-series-band`) between two comparable days whose minimum and maximum are both known. An unknown extreme is never read as zero. A lone day keeps a small dot, as a single probe reading does, and a real `0 °C` keeps a visible dot because it can sit on the axis line. Hover and focus show the dot of the active reading; every reading stays a keyboard-focusable control with its tooltip. The tooltip and accessible label show the date and the daily value at one localized decimal, followed inline by the range in parentheses only when both bounds are known; the location line is removed. A coincident daily and weekly reading keeps one dot at the shared anchor.
- Every parenthesized min–max range is rendered at the smaller `--chart-tooltip-detail-size` token through the shared `chart-temperature-range` class, in the box chart and the probe chart alike. No temperature value hard-codes a font size.
- **Record period temperature (November 30, 2026 product decision, computed on the server).** The record tooltip (polyps/ephyrae point) adds the temperature of the period between the previous record and this record: `15,2 °C (14,9 – 15,6 °C)` — the mean of the daily means, the minimum of the daily minima, the maximum of the daily maxima, all through the shared one-decimal locale formatter. The period runs from the day after the previous record to the record day, inclusive; the first record starts at the box creation date, or the seven days before it when that date is unknown or later than the record. The box's own temperature series is used (it already follows the box through location moves); a week-only historical value counts, as its own mean, minimum, and maximum, only when no daily value exists in the period. A record without temperature data in its period shows no temperature line: missing is never zero, while a real `0 °C` is. The line never appears on subculture events, which are not records. The Overview never extends its daily temperature load back to the first record: the server computes every record's period and returns `period_temperature` (`mean_c`, `min_c`, `max_c`, decimal strings; `start`, `end`, inclusive ISO dates; `null` when the period has no data) with each canonical record of the box detail timeline, the Overview measurement points, the records history, and the write responses. The rules live in `backend/apps/cultures/record_period_temperature.py`, which reuses the temperature-history series logic and answers a whole page in a fixed number of queries, never one per record; the frontend only reads the field (`formatPeriodTemperature`, `utils/chartBiology.ts`). Every surface counts the same samples: one per zone-day covered by the box's recorded occupancy (or a merged identity's), exactly like the temperature-history series — overlapping occupancy periods in one zone never re-count a day, while two zones covering the same day keep one sample each.
- The single temperature series resolves supported display coverage before placing markers or drawing its solid step line. Week-only readings keep their original ISO-week precision and tooltip dates. The server attributes each confirmed historical week to the stay occupied on its associated record day and can return half-open `display_starts_at` and `display_ends_at` overrides in UTC. These are geometry bounds, not observation timestamps. They stop the origin at a known move even if its weekly anchor would fall later. Where supported values touch, the line changes at the actual move instant, aligned with its recorded marker. Equal values do not create a vertical step. No line or min/max band bridges unsupported coverage, and no band crosses a move.
- A manual daily aggregate replaces the historical or setpoint value only where its day is supported. Supported weekly coverage resumes afterward, and no weekly marker is placed on the replaced part of the day. Probe-derived daily aggregates retain their dates and range, and isolated probe readings remain dots. Competing daily observations that cannot be separated by recorded occupancy remain individually inspectable; the line does not choose between them.
- **Manual values join the curve (December 7, 2026 decision).** A manual daily value is part of the curve, and its tooltip shows that day's temperature. When days without data separate it from its neighbour, the line holds the earlier value up to the next one, with no min/max band. This applies only within one recorded stay of the same zone, with no deactivation between, and when both ends are before the zone's first probe-derived day. The daily API flags `probe_started` for that purpose. A probe outage after probes started and a stay in another institution remain gaps (`bridgesToManualValue`, `frontend/src/utils/temperatureGeometry.ts`).
- **Zone setpoint fill (box detail and Overview, not export preview).** `GET /api/boxes/<id>/temperature-setpoints/` returns display-only ISO-week points clipped to each eligible stay. The points use the location's **current** `ThermalZone.target_temperature_c`, including `0`; the server does not reconstruct past setpoints from the audit log. Each point keeps `source_kind: "zone_setpoint"` even though its tooltip is identical to the historical weekly tooltip (« Mesuré pour la période : » with the clipped dates). No database writes, evidence models, exports, or polyp and ephyra series change.
  - **December 7, 2026 decision.** Fill covers every eligible day of the stay except the confirmed historical weeks attributed to that stay, so a gap between two historical weeks shows the stay's setpoint. Across a reconstructed historical move (the same transitions the chart draws as historical movement markers), the fill uses the origin location's setpoint until the marker day, then the destination location's setpoint. After the destination week, the reconstructed location keeps its setpoint until the next reconstructed move or the next recorded location change, never the recorded stay's setpoint. A switch applies only within the recorded stay that contains its marker day (`backend/apps/cultures/temperature_setpoints.py`). The part of a stay before its first historical week is a historical gap and shows the stay's setpoint. An origin week does not block eligible destination fill after the move. The start of a foreign stay caps earlier local coverage even when local occupancy overlaps or is open-ended. A foreign stay supplies no setpoint or historical value; its zone is not exposed. A location can fill only **before its first-ever probe-derived day**, regardless of when the box arrived. If the location has never had a probe-derived day, fill can continue through its occupancy bound, at most through today. A probe outage remains a gap, including when a box arrives during it.
  - A known move divides eligible setpoint coverage at the recorded instant, including when two moves occur on the same UTC day. Setpoint intervals can share a calendar day while their half-open display bounds do not overlap. For an unknown end, fill still stops at the last canonical box measurement within the stay (or the recorded start day if there is none); a record on the next stay's start day cannot extend the earlier unknown stay. Fill never extends past a known deactivation. An inactive box can retain fill for a known closed final stay, but not for an open or unknown final stay.
  - If the setpoint request fails, the chart keeps the measured series with no user-facing error and logs a console warning.
- In box detail, the Overview, and the export preview, the left count axis starts at the real `0` and its top follows the largest polyp or ephyra count plotted in the window (`countAxisMaximum`, at least 4, with whole-number ticks). Hiding a series does not rescale it. The fixed 0–1000 scale and its overflow markers are removed. The right temperature axis keeps its 0–40 °C scale, extended only for outliers.
- **Transient tooltips (November 30, 2026 product decision; reading label rework, December 30, 2026).** The click-to-pin behavior and its close button remain removed on both charts. On the shared box records chart (`BiologicalTrendChart.tsx`: box page, Overview, Parenté, and export preview), the large 320 px overlay card is replaced by a compact portaled reading label placed above the plot without shifting the layout. When the full label does not fit above, it moves below the time axis and may overlap the legend. If neither position fits, only the first line is shown at the top of the visible chart; only this fallback may cover the curves. A small clearance is required before returning to a preferred position, so a small scroll does not toggle the label. The slider date bubble is suppressed while the reading is visible; the slider keeps its accessible date. A thin vertical guide runs down to the axis and the read points are emphasised.
  - **Content:** Records show one line with the bold date, polyps, ephyrae, the server-computed period temperature, and salinity when recorded, each value in its series color (keeping `*` estimate marks, initial-count wording, unknown-value meaning, and `0` as a real value); a grey second line with location and author; and the observation clamped to two lines. Movements (`Déplacement du {date}` / `{origin} → {destination}`), subcultures (`Repiquage du {date}` plus `{before} → {after} polypes` when both are known, then `{count} vers {code}` per daughter without inventing missing counts), deactivations, reactivations, and historical moves use the same compact two-line form. A day without a record shows the date and temperature with its inline range in `.chart-temperature-range`. Small cards (Overview, Parenté, preview) show the first line only. Everything omitted from the visible label (record period temperature range and wording, compact metadata, exact event times) stays available to screen readers.
  - **Interaction:** Mouse movement reads the nearest record or event anywhere in the plot without requiring aim (hovering a temperature point on a day without a record reads that temperature). Touch slides sideways to read the chart while vertical swipes keep scrolling the page (`touch-action: pan-y`), and a tap elsewhere hides the label. Scrolling repositions an existing reading. Keyboard arrows, Home/End, focus, blur, and Escape stay unchanged. In Parenté, subculture diamonds still select and a selected diamond still shows no label.
- **Subculture drawing (December 30, 2026 product decision).** Subculture diamonds sit in a small dedicated lane above the plot, added only when the chart plots a subculture; the two non-overlapping rows and touch targets for close diamonds in Parenté stay intact. On a parent subculture, the solid polyp curve stops at the count before the subculture and starts again at the count after it, joined at the event date by a thin dashed line in the polyp color only when both counts are known (`0` is known; an unknown before or after count draws no dashed line). The count after and a daughter's first count are drawn as ordinary polyp points (hollow circles, no square, no thick drop line, and no extra vertical event line down to the axis). The legend uses a small hollow diamond for `Repiquage`.

Regression coverage: `frontend/scripts/test-chart-readability.mjs`, `test-historical-temperature.mjs`, `test-temperature-setpoints.mjs`, `test-biological-timeline.mjs`, and `test-overview-history.mjs`, the Vitest suites `frontend/src/utils/chartBiology.test.ts`, `frontend/src/components/BiologicalTrendChart.test.tsx`, and `frontend/src/components/ProbeSeriesChart.test.tsx`, the server-side period rules in `backend/apps/cultures/test_record_period_temperature.py`, and the setpoint endpoint contract in `backend/apps/cultures/test_box_temperature_setpoints.py`.

### Four-hour thermal monitoring (decision `thermal-control-4h`, November 17, 2026)

The location sheet header reads `GET /api/thermal-zones/<id>/?include_thermal_monitoring=1` for the same four-hour mean, server-rounded deviation, and level as the Locations cards. This opt-in response omits the sparkline and is served with `Cache-Control: no-store`; the default detail response is unchanged. The separate **Probe readings** chart, its latest-reading line, and its setpoint reference remain unchanged.

The sheet gets its per-probe timestamps from `GET /api/thermal-zones/<id>/probe-assignments/`. Each current assignment includes its ID and effective bounds and, when available in the active institution, the probe's physical location as `placed_in`, independent of the other locations it serves. Institution administrators on desktop use the existing add and end endpoints. The fixed four-hour and separate `thermal-control` endpoint contracts below are unchanged.

- `GET /api/thermal-zones/<id>/thermal-monitoring/` is served with `Cache-Control: no-store` and sets inclusive bounds `[timezone.now() − 4 h, timezone.now()]` on the server. The zone and its probes are filtered by the active institution and current assignment intervals; readings before an assignment's start are excluded. All probe types and inactive probe history are allowed. One read of `TemperatureMeasurement` supplies both the series and the summary metrics returned by the API. No daily aggregates or condensed buckets are read. Future observations are excluded. Crossing midnight does not change the calculation.
- For each contributing probe i, `m_i = sum of observations from i in the window / number of those observations`; the `Mean = sum(m_i) / number of contributing probes` metric applies the existing equal-weight rule for probes to the whole period. A probe that reports more often does not get more weight. One probe is enough; probes with no observations do not contribute. Irregular sampling can still bias a probe's own mean. This is neither a time-weighted mean nor an estimate of unobserved intervals.
- The difference is the same unrounded mean minus the setpoint, with its sign. Without a setpoint, it is `null`. The extremes are the actual minimum and maximum observations across all probes in the same window. Calculations use Decimal and are rounded to two decimal places for the API (`ROUND_HALF_UP`). Zero and negative values are preserved. Missing means `null`, never zero.
- With no raw observations in the window, the metrics are `null`; a known setpoint is still returned. Manual daily aggregates and condensed buckets do not contribute. Late arrivals are selected by `measured_at`, not by import time.

Regression coverage for the fixed-window API: `backend/apps/measurements/test_thermal_monitoring.py`.

### Institution temperature deviation levels (product decision, December 14, 2026)

Each institution stores two thresholds on `Organization`: `temperature_watch_threshold_c` (default `0.5`) and `temperature_out_threshold_c` (default `1.5`), in °C with one decimal place. Both defaults are also database defaults (`db_default`), so the release running before deployment can still create an institution. PostgreSQL checks keep the first strictly positive and the second strictly above the first. A location's level compares its displayed deviation, `abs(4-hour mean − target)` rounded half up to one decimal (decision of December 15, 2026), with them: **Normal** up to the first threshold included, **À surveiller** (Watch) up to the second included, **Hors limite** (Out of range) beyond. The displayed value and its level therefore always agree: with a `0.5` threshold, `0.54` shows `0.5` and is Normal, `0.55` shows `0.6` and is À surveiller, whatever the sign of the difference. Without a 4-hour mean or a target there is no level; a `0 °C` mean or target is a value.

- `apps.measurements.temperature_deviation.deviation_level(mean, setpoint, thresholds)` is the only implementation of that rule. It returns `normal`, `watch`, `out` or `None`, accepts `Decimal` or `int` only (binary floats would move the boundaries), takes the difference at the same 60-digit precision as the four-hour mean and rounds it once with `ROUND_HALF_UP`. `rounded_deviation(mean, setpoint)` returns that rounded value, so a screen that shows the deviation must display it rather than round on its own. `TemperatureThresholds.for_organization()` reads the thresholds of an already authorized institution. No screen shows a level yet; the home screen will call this function.
- `GET /api/institution/settings/` returns both thresholds as decimal strings and `can_edit` for every active member of the explicitly selected institution (`X-Organization-Id` is required). `PUT` replaces both and is reserved to that institution's administrators. Validation returns `{"code": "invalid_temperature_thresholds", "errors": {field: code}}` with `required`, `invalid`, `not_positive`, `too_precise`, `too_large` (above `99.9`) or `not_above_watch`.
- A change locks the institution row and writes one `institution_temperature_thresholds_updated` audit row with the old and new values in the same transaction. An unchanged submission writes nothing.
- The level colors are fixed and are not themeable: `--color-data-temperature-normal` (green), `--color-data-temperature-watch` (amber), `--color-data-temperature-out` (brick red). A level is always written next to its color.
- The Administration tab shows `Écart à la consigne` as a single row in the `Températures` card. Each level shows its limit and a colored illustrative curve against a dashed setpoint. The save bar appears only while values differ from their saved state; leaving the tab with edits asks for confirmation. Inputs show the interface language's decimal separator (`0,5` in French) and accept a comma or a dot; the API always uses a dot.

Regression coverage: `backend/apps/measurements/test_temperature_deviation.py`, `backend/apps/organizations/test_temperature_thresholds.py`, `frontend/src/utils/temperatureThresholds.test.ts` and `frontend/src/components/InstitutionSettingsAdminSection.test.tsx`.

### Recent thermal control (explicit decision `thermal-last-reading`, November 4, 2026)

Recent thermal control is separate from daily statistics. It uses probes currently assigned to the zone and belonging to the same institution, regardless of probe type, without requiring configured iMinilide collection. A latest observation earlier than the current assignment start is ignored.

- For each probe, select the latest reading by the actual measurement time: `TemperatureMeasurement.measured_at` for raw data, `ProbeTemperatureBucket.last_measured_at` for condensed buckets. Neither import order nor a bucket's theoretical start or end is a measurement time. A latest reading in the future is excluded without falling back to an earlier one.
- The server evaluates freshness. Age must be between zero and `3 × Probe.sampling_interval_seconds`, inclusive. The interval is stored per probe, defaults to 60 seconds, and accepts only 60, 600, or 900 seconds. Configure it with `backend/apps/measurements/management/commands/set_probe_sampling_interval.py`: it requires an active Django superuser, explicit institution and zone, the exact ID and code of one probe, and a reason. It simulates by default and writes with `--apply`. Locks are taken in institution → zone → probe order. The change and before/after audit share a transaction, with no audit if nothing changes. Procedure: [`../sondes/probe_sampling_interval.md`](#per-probe-sampling-interval). No product privilege, dedicated API, or admin control is added. A changed interval takes effect at the next evaluation; this field does not reconfigure cloud collection.
- Each included probe contributes exactly one latest known temperature, with equal weight in the arithmetic mean. There is no weighting by number of measurements or averaging of bucket means. `0` and negative temperatures remain measurements. An invalid interval, no reading, or a latest reading that is future, stale, or unknown does not contribute. If no probe is included, the temperature is `null`, never zero.
- Condensation now keeps `last_temperature_c` with its exact `last_measured_at`. During a merge, only a later time replaces the pair. Incompatible values at the same time make the value unknown. The same caution applies to conflicts between raw data and buckets or between buckets at the latest time. A historical `null` stays unknown. Do not reconstruct it from a mean, minimum, maximum, or older reading.
- `GET /api/thermal-zones/<id>/thermal-control/` returns an uncached summary authorized in the active institution. `ThermalZoneSerializer.thermal_control` exposes the same contract, including in the zone list. It includes `evaluated_at`, `temperature_c`, the number of included probes, their earliest and latest measurement times (`oldest_measured_at`, `newest_measured_at`), the earliest expiry (`expires_at`), and exclusion counts. This is a read-only calculation and does not rewrite aggregates.

The location detail page does not display this recent mean or a daily thermal summary. The daily mean and its difference from setpoint (`mean − setpoint`) are unchanged as calculations. A daily aggregate is not a current temperature and must not be labeled with a recent measurement timestamp.

Targeted regression coverage for this API contract: `backend/apps/measurements/test_thermal_control.py` and `backend/apps/measurements/test_probe_persistence.py`.

### iMinilide probe collection (October 29, 2026 decision)

Only iMinilide ingestion is implemented. `collect_iminilide` collects from the iminilide.com cloud for a `Probe` of type `iminilide` with `external_serial` and `external_channel` set (service `probe_collection.py`, client `iminilide.py`). Operating procedure: [`../sondes/collecte_iminilide.md`](../operations/deployment-operations.md#exploitation-des-sondes-iminilide).

- Each minute reading is a `TemperatureMeasurement` (`source="iminilide"`). Uniqueness by probe and timestamp prevents duplicates. A missing value is skipped and never converted to `0`; `0` remains a measurement. A value outside the manufacturer's range (-100 to 250 °C) is skipped and counted.
- Cloud timestamps are local times without offsets. Response order disambiguates the repeated hour when clocks go back. Ambiguous timestamps without an observable jump backward are skipped and counted, never guessed.
- `DailyTemperature.computed_from_probes = True` marks a day recalculated from measurements from probes assigned to the zone during that day (G and D together), including assignment-attributed buckets. Collection never rewrites a day with a manual or historical value (`False`). Manual entry on a probe-derived day sets it back to `False` and freezes it. Recalculation locks the zone and then the day, in the same order as manual entry.
- After `PROBE_READING_RETENTION_DAYS` (14 days), minute readings are condensed into `ProbeTemperatureBucket` (min, mean, max, count, and exact sum per 15 minutes), then deleted. Condensation is intentional and irreversible. With `collect_iminilide --serial`, only probes successfully collected in that run are condensed, even if they returned no new readings. If none succeeded, no readings are condensed. Without `--serial`, the existing sweep still includes all eligible probes, including inactive probes and probes whose collection failed. `--skip-condense` disables condensation in either mode. Daily aggregates account for buckets. The required `last_measured_at` field preserves the exact latest measurement time, including during merges. A bucket's theoretical start or end never replaces it. `last_temperature_c` keeps the temperature at that instant if known. Historical buckets stay `null` without reconstruction (see the recent thermal control contract above).
- A zone with a currently assigned active collected probe blocks manual entry only when a latest reading at or after that assignment's start exists and its age is at most `PROBE_MANUAL_FALLBACK_HOURS` (6 hours by default). With no stored reading or after the threshold is strictly exceeded, authorized users can use manual fallback. After checking permissions, the API rechecks this under the zone lock and returns `409` when manual entry is unavailable. `ThermalZoneSerializer.probe_monitoring` exposes this state.
- `GET /api/thermal-zones/<id>/probe-readings/?start=&end=` returns series per probe in the active institution: minute resolution up to 2 days, 15-minute resolution up to 31 days, and hourly beyond that (366 days maximum), with `sampling_interval_seconds` per probe. The read takes no lock. Both storage tiers are read in a single SQL statement and thus a single snapshot, so no reading is duplicated or missed during condensation. The calculation of historical bounds (`first_reading_at`, `last_reading_at`) was removed from this response. `group_sources=1` keeps the same resolution but merges each condensed group into one source (exact sum, count, min, max, and latest time). No individual raw reading is sent at resolutions coarser than one minute. On PostgreSQL, the same SQL statement groups the minute readings (`GROUP BY` on the epoch-aligned UTC period, exact `SUM`/`COUNT`/`MIN`/`MAX` in `numeric`, and `MAX(measured_at)`), then merges them with whole buckets as before. The response matches the Python reference (`test_probe_aggregation.py`), with one row per period and probe rather than per reading. Display resolution is the least common multiple of the requested resolution and the resolutions of stored buckets read. A bucket aligned to the epoch at its own resolution therefore fits wholly within one period. It is never split or assigned based only on its start period. There is no second read, so concurrent condensation cannot mix two snapshots. SQLite and ungrouped responses keep the Python path. SQLite does not validate this PostgreSQL variant.
- In the chart rework, the location detail page shows one combined probe chart inline, defaulting to a rolling 24 hours (`ZoneProbeCharts.tsx`, `ProbeSeriesChart.tsx`, `utils/probePeriod.ts`). The chart draws its setpoint from `target_temperature_c` in the same `probe-readings` response as the curves, never from the zone list. The initial 24-hour response can also supply the initial probe status; that status then refreshes independently of the chart window. The segmented control offers 24 hours, 7 days, 30 days, and a custom range. The custom range opens an anchored popover (`useAnchoredPopover`) with initial focus on the panel rather than an input. Exact bounds and the browser time zone remain available to screen readers and in the custom range tooltip.
- Each probe keeps its own measurement times, with no interpolation or time synchronization. At minute resolution, the curve breaks at gaps greater than three times the probe interval. This display rule is separate from latest-reading freshness. A condensed response plots bucket means and a min–max band, not invented observations. The chart stays neutral: no thermal tolerance is defined (`ThermalAnomaly.max_deviation_c` describes a recorded anomaly, not a threshold). The chart's empty and error states are separate from the server's manual-entry decision.
- **Probe reading label (December 31, 2026 product decision).** The probe chart shares the box chart's label styles and placement watcher: a thin guide anchors a compact label above the plot, or below the time axis if it does not fit. If neither position fits in the viewport, the label falls back to the top of the visible chart. When the readings need more room than a compact summary, the fallback shows the time and the number of series not shown. There is no layout shift. The label keeps the short local date and time or bucket interval, followed by each visible series' color, name, and measurement (with its min–max range for a bucket), or “No reading” in a gap. It shows at most four series and states how many are not shown; expanded screen reader detail still includes every visible series, the full timestamps and bucket statistics, and the difference from setpoint for raw readings. Mouse hover reads the nearest actual observation within the probe cadence, or the interval or gap under the pointer. The server average always uses the period under the pointer, not a neighboring raw reading's period. Touch slides sideways to read, leaves vertical page scrolling available, and dismisses on a tap elsewhere. Mouse drag still selects a zoom period, and keyboard navigation and zoom are unchanged.
- **Cross-probe mean (November 10, 2026 product decision).** The server returns `probe_average`, one mean per period, with equal weight for each contributing probe. For each period P and probe i, `mean_i(P) = sum of valid observations from i in P / their count` (a stored bucket contributes its exact sum and count, never its rounded mean). `zone_mean(P) = mean of mean_i(P)` over contributing probes. A point is shown only when at least two distinct probes contribute. `0` and negative values are measurements; missing data is never zero and nothing is interpolated. Periods use the same resolution and bounds as the series. A partial period includes only readings within the request, and a stored bucket remains whole. The frontend plots a thick, solid mean curve in a color made by blending probe colors in OKLab (darkened for readability, `averageSeriesColor`), keeps individual probe curves and the setpoint, and never recalculates the mean. Since November 11, 2026 (product decision), neither the legend nor the visible reading label shows the contributing probe count or average period bounds. Only the screen reader announcement keeps them. Contract and tests: `test_probe_average.py`, `test_probe_snapshot.py`.
- Automatic collection does not create an `AuditLog` entry per reading. Linking a probe (`link_iminilide_probe`) is audited.

On location detail, manual entry belongs in the **Probe readings** block. Show it only to users authorized to write when `probe_monitoring.manual_entry_available` is true: with no connected (active collected) probe, with an active collected probe but no stored reading, or with a stale reading as determined by the server. With no connected probe, the block shows a short empty message and no chart or setpoint. When connected probes stop sending data, the authorized fallback shows a short message and the same text button as the no-probe state. An empty selected period is not a reason to enable entry; the manual POST still rechecks eligibility and can return `409` if readings have resumed.

Regression references: `backend/apps/measurements/test_probe_collection.py` covers server eligibility and the `409` guard. Frontend regression checks belong with `frontend/scripts/test-probe-chart.mjs` (chart behavior), `test-probe-interactions.mjs` (status refresh, probe interactions, and the manual-entry fallback with its permission and server grant), `test-zone-trend-fallback.mjs` (the stale, no-probe and never-sent fallback states and the polling grant), and `test-zone-detail.mjs` (location layout).

#### Historical assignment and replacement

A `Probe` with at least one `TemperatureMeasurement` or `ProbeTemperatureBucket`
can no longer change thermal zones. `clean()`, `save()`, and the linking command
reject the move. Code, placement, and active status remain editable. A probe
without history can still change zones. Do not bypass these checks with bulk or
SQL writes.

An external channel is unique only for its active probe. Several inactive
versions can coexist. The code is unique per institution across all probes,
active or not. The database constraint prevents reactivating an old version while
another is active on the channel.

`link_iminilide_probe --replace` deactivates the old active probe and creates a
new probe with a new unique code in the same institution. Historical minute
readings, buckets, and aggregates stay in the old zone, without copying or
reassignment. The old probe's `UPDATE` audit (`replacement_probe_id`) and the
new probe's `CREATION` audit (`replaced_probe_id`) share the replacement
transaction. An audit failure or code collision rolls back everything.

With no active probe, `--replace` uses the latest inactive one as the predecessor.
Normal mode does not reactivate an inactive probe with history in order to move
it; it creates a new probe. The command cannot reuse a channel from another
institution, even if inactive, or a zone from another institution.

#### Per-channel cutoff when resuming collection

`collection_start()` uses the latest time across the channel's minute readings
and bucket `last_measured_at` values, including from older probes, within the
cloud catch-up window. The lookback needed when clocks go back never permits
historical data to be imported into another probe. `store_readings()` strictly
excludes any time at or before the historical maximum of the **other** probes on
the channel, regardless of the requested window or what the cloud returns.
Duplicates for the current probe keep their usual handling, including repair of
an incomplete daily aggregate.

The cutoff remains exact after condensation, multiple replacements, or a
deactivation followed by manual creation on the same channel. The minute after
the last reading can arrive in the new zone even before the end of the old
bucket. A latest temperature of `0` is real and establishes the same cutoff.
Other channels do not contribute to this maximum.

Regression coverage for the model, command, audits, rollback, strict resumption,
and condensation is in `backend/apps/measurements/test_probe_replacement.py`.
PostgreSQL concurrency tests remain in their dedicated module.

## Factual presentation and removal of alerts

Alerts are no longer active. Counts, temperatures, aggregates, and setpoint differences remain measured or calculated facts, without inferred operational or biological warnings. A drop in polyps, a zero value, missing salinity, or a temperature difference does not trigger an alert. A setpoint is not an alert threshold.

Dropping alerts does not remove entry validation, permissions, or auditing of records and measurements. `AuditLog` and Actions are preserved. Historical `Alert` storage remains dormant, including its migrations and data, pending a separate, explicitly authorized, non-destructive decision. See [`product-architecture.md`](../archive/sources-fusion/context/product-architecture.md).

## Observations and notes

`Observation` is a dated, typed model with notes and an author. It can be managed in Django admin and is used in some demo data and tests, but no dedicated DRF route is currently declared. The notes on a biological record are not `Observation` objects.

Do not display or filter a “latest observation” on the assumption that the API supplies it. Check the actual workflow first. In particular, the Inventory must not use this model as an indicator without a dedicated feature.

## Transactional integrity

For any record or measurement write, examine these together:

- Target object and date.
- Permission and the institution of the box, zone, or probe.
- Scientific validation.
- Uniqueness rules and database constraints.
- Locked objects and lock order.
- Permitted side effects, without generating or synchronizing alerts.
- `AuditLog` and the API response.
- Rollback on failure.

A constraint protects the final state but does not by itself provide a consistent API response. A lock does not replace a constraint when the invariant must hold outside the endpoint. Reproduce concurrency findings on isolated QA PostgreSQL under the relevant engine.

## Tests to preserve

- Positive values, `0`, `0/0`, absence, and updates to zero.
- Creation followed by correction on the same day.
- Direct constraint enforcement outside the API.
- Concurrent operations on PostgreSQL.
- Rejection of objects from another institution.
- Box status allowing or blocking a write.
- Rollback if writing the audit fails.
- No alert generation, synchronization, or resolution during record creation and correction or temperature entry.
- Preservation of historical `Alert` data and `AuditLog` entries without treating them as active alerts.
- Accuracy of temperature mean, min, max, and count.

## Entry points

- Models: `backend/apps/measurements/models.py`.
- Endpoints and serializers used by boxes: `backend/apps/cultures/api_views.py`, `backend/apps/cultures/serializers.py`.
- Concurrency tests: `test_*_concurrency.py` modules in `backend/apps/cultures/`.
- Display and entry: box detail and chart components in `frontend/src/components/`.
- Import/export contract: [`imports-exports.md`](imports-exports-transfers.md).

## Write services

Shared services validate the actor, box, and institution, lock the box before the record, and write the audit in the same transaction. A correction does not replace the observer with the person making the correction or turn legacy precision into a certified date. A POST for an occupied week rejects the operation rather than correcting implicitly. Do not apply this contract to historical importers.

## Per-probe sampling interval

`sampling_interval_seconds` is the reference sampling interval for each probe. It is separate from the timer frequency, condensed bucket width, and chart window. It helps interpret spacing in the series without creating points. See [iMinilide operations](../operations/deployment-operations.md#exploitation-des-sondes-iminilide) for configuration.

The dedicated command accepts only 60, 600, or 900 seconds. It requires an active Django superuser, consistent institution, zone, and probe IDs, the exact probe code, and a reason. Without `--apply` it simulates. With authorization and `--apply`, it changes only the interval and audits the change atomically. An identical value causes no writes. It does not change the hardware sampling interval, existing readings, or active status of the probe.
