# Data health checks

`check_data_health` is a single read-only management command that verifies the
durable data invariants of the database and reports only when something is
wrong. It is meant to run unattended (nightly on the VM, wired to the systemd
alerting later); until that scheduling exists, run it manually.

```powershell
# All institutions (default)
uv run python manage.py check_data_health

# One institution only
uv run python manage.py check_data_health --organization-id 3

# Machine-readable report, at most 20 example ids per check
uv run python manage.py check_data_health --json --examples 20

# Category counts for triage (counts only, never values, names or notes)
uv run python manage.py check_data_health --breakdown

# Warn on record gaps from 12 missing weeks instead of the default 8
uv run python manage.py check_data_health --record-gap-weeks 12
```

Exit codes: `0` when no error check fails (warnings do not count), `1` when any
error check fails, `2` on an internal error (including an unknown
`--organization-id`).

## Severities

Each check has a severity:

- `error`: a broken invariant. A non-zero count fails the run (exit code `1`).
- `warning`: printed and included in `--json`, but never changes the exit
  code. Warnings cover the documented legacy movement set, plausibility
  signals, and box identity findings such as `identity_mismatch` and
  `box_without_global_id`.

**Legacy movements.** Migration `cultures.0013` stamped every movement written
before kinds existed as `kind=unclassified`, and the movement service always
writes an explicit kind, so `unclassified` identifies the legacy set. Their
provenance is never inferred afterwards and no audit row is written for them
after the fact, so the legacy part of each movement check is a warning:
`unclassified_movements`, `legacy_movement_without_audit` (unclassified rows
without an audit) and `legacy_weekly_movement_candidates` (weeks whose rows
are all unclassified). A classified movement without an audit
(`movement_without_audit`) and any week holding an ordinary movement
(`weekly_movement_candidates`) stay errors.

**Deleted test movements.** On October 5–16, 2026, test movements were entered
in production before the box histories were imported, and the product owner
later deleted them by hand. Their 74 audit entries are kept on purpose and the
movements are not recreated. Those exact audit ids
(`KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS` in `data_health_history.py`) are
reported by the warning `legacy_audit_dangling_movement_reference`. Any other
audit entry referencing a missing movement stays an error in
`audit_dangling_movement_reference`, including one for a surviving legacy
movement deleted later.

**Stored reconstructed movements.** `reconstructed_movement_references` checks
that each stored row has its institution's import receipt and that its box,
readings and resolved zones are in scope. `reconstructed_movement_period_snapshot`
warns when an active (non-removed) snapshotted pair no longer resolves to the
same box and zones, for example after an existing correction merges a period.
`reconstructed_movement_source_drift` warns when an imported institution's
stored rows' imported baselines differ from a fresh live projection (changed,
`stored_only`, or `projected_only`) after later source changes, without
repairing stored rows, treating review blockers as errors, or reporting
authorized Admin edits on stored movements as source drift. All three checks
report IDs and fixed labels only, never names or source text.

## Output

The text output prints one `FAIL <check>: count=N examples=...` line per failing
error check, one `WARN <check>: ...` line per non-zero warning check, and an
`active_boxes_without_global_id: count=N` line (also when the count is zero).
The one-line summary adds `N warning(s)` when there are any; a clean run prints
the active-box count and the `OK` summary, so the output can be emailed directly.
`--json` prints the full report: `schema_version`, `read_only`,
`database_read_only_transaction`, `scope`, one entry per check (`name`,
`severity`, `ok`, `count`, `examples`, plus per-check extras such as
`skipped_non_integer_values` on `audit_dangling_location_reference` and
`min_missing_weeks` on `weekly_record_gap`, and `active_boxes_without_global_id`
on `unlinked_box_identity`) and a `summary` block (`checks`,
`failing` error checks, `warnings`, and `status`: `FAILURES` when an error
check fails, else `OK`). `ok` is `false` whenever the count is non-zero,
warnings included. Each check reports a count and at most `--examples`
(default 10) example **ids**, never names or free text.

## Breakdown

`--breakdown` adds category counts for triage: a `BREAKDOWN <family>.<dimension>:
category=count, ...` line per dimension in text, and a `breakdown` object in
`--json`. It reports counts only, never values, names or notes, and runs inside
the same read-only snapshot as the checks, with the same institution scope.

| Family | Dimensions |
|---|---|
| `non_positive_location_period` | `by_length` (`zero`, `negative`); `by_movement_link` (period linked to a movement as origin or destination, or not); `by_movement_at_start` (a movement of the box at the period start, or not); `by_start_month` |
| `inactive_with_location` | `by_kind` (`pointer_only`, `open_period_only`, `pointer_and_open_period`) over inactive boxes; `open_period_by_start_month` |
| `weekly_movement_candidates` | `by_week` (Paris ISO Monday) and `by_kind_mix` (`with_ordinary`, `unclassified_only`), over both weekly candidate checks |
| `unclassified_movements` | `by_moved_at_month` |
| `movement_without_audit` | `by_kind` (all kinds, unclassified included); `classified_by_moved_at_month` |
| `measurement_null_vs_zero` | `null_strobila_by_origin`: every record with a `NULL` strobila count by origin; only `direct_entry` is an error |
| `weekly_record_gap` | `by_missing_weeks`: active gaps in buckets `4-7`, `8-12`, `13-26`, `>26` missing weeks, independent of `--record-gap-weeks` |

Months are `YYYY-MM` in the configured time zone (`Europe/Paris`).

On an internal error (exit code 2) the text output is the single message
`check_data_health internal error`; with `--json` the command prints
`{"read_only": true, "schema_version": 1, "status": "ERROR"}` (keys sorted), so a
machine consumer always gets a parseable, detail-free error object. Error details
are never printed, because they can contain operational or private data.

## Read-only guarantee

The command only issues `SELECT`s. All checks run inside one read-only
snapshot (`apps.cultures.data_health.run_data_health`): on PostgreSQL an
outermost run uses a single `REPEATABLE READ, READ ONLY` transaction, so an
accidental write would fail in the database. The command therefore works with a
read-only database role.

Where each layer is enforced and tested:

- The checks themselves only use ORM reads and `SELECT`s (no writes anywhere in
  `data_health*.py`).
- `test_command_writes_nothing` proves it at runtime: it wraps a full failing run
  of the command in a `connection.execute_wrapper` that records every SQL
  statement, asserts that no INSERT/UPDATE/DELETE/CREATE/ALTER/DROP/... statement
  was issued, and asserts the row counts of the main tables are unchanged.
- On PostgreSQL the read-only property is additionally enforced by the database
  itself: `_read_only_snapshot` (`apps.cultures/location_history_diagnostics.py`)
  opens the `REPEATABLE READ, READ ONLY` transaction whenever the command owns it
  (not nested in an existing transaction). The PostgreSQL CI job proves this with
  `ReadOnlySnapshotPostgresTests`: a write inside the snapshot raises a database
  error, and `run_data_health` reports `database_read_only_transaction: true`.

All aggregations happen in SQL (grouping, `EXISTS` subqueries, one recursive
CTE per graph, one uncorrelated anti-join for the audit reference, one `LAG`
window for record gaps); no check loops over a full table in Python, no check
issues one query per row, and example lists are bounded by `--examples`.
`weekly_record_gap` loads only the gap rows from SQL, then the lifecycle
transitions of those boxes in one query. `test_breakdown_writes_nothing`
applies the same no-write assertion to a `--breakdown` run.

## Checks and their sources

Every check comes from an existing command, a model constraint or `clean()`
rule, `docs/DECISIONS.md`, or `docs/reference`; no new business rule was
invented. Warning checks are marked *(warning)* in the table. Each check counts one documented unit (see the table), the same with
and without `--organization-id`. Institution-scoped checks accept
`--organization-id`; the taxonomy checks run in both modes with the scope applied
where the rows belong to an institution.

| Check | Unit (what `count` counts) | Verifies | Source |
|---|---|---|---|
| `active_box_without_location` | active boxes | active box with no current zone and no open period | boxes-lifecycle (creation/reactivation require a zone); location diagnostic `CURRENT_POINTER_MISMATCH`. An active box without a location is always an anomaly, including right after a `pending_review -> active` change (recorded in DECISIONS.md) |
| `box_location_pointer_inconsistency` | boxes (each counted once; `issues` lists every matching label) | pointer vs open periods vs status; a box matching several variants is counted once and lists all of them (`open_period_without_pointer`, `pointer_without_open_period`, `pointer_differs_from_open_periods`, `inactive_with_location`, `transferred_with_location`) | movement-week diagnostic `current_pointer_inconsistencies`; location diagnostic |
| `multiple_open_periods` | boxes | more than one open `BoxLocation` per box | location diagnostic `MULTIPLE_OPEN_PERIODS` |
| `overlapping_location_periods` | location periods | periods covering a common instant | location diagnostic `OVERLAPPING_PERIODS` |
| `non_positive_location_period` | location periods | closed period ending at or before its start | `BoxLocation.clean`; location diagnostic `NON_POSITIVE_DURATION` |
| `weekly_movement_candidates` | box-week groups (examples list the movement ids) | more than one ordinary/unclassified movement in one Europe/Paris ISO week, at least one of them ordinary | movement-week diagnostic; DECISIONS one ordinary movement per week; `unique_ordinary_box_movement_per_iso_week` |
| `legacy_weekly_movement_candidates` *(warning)* | box-week groups | the same, with every movement of the week unclassified (legacy) | as above; DECISIONS legacy movements are never reclassified |
| `unclassified_movements` *(warning)* | movements | movements with unknown provenance (the legacy set) | movement-week diagnostic `unclassified_movements`; DECISIONS legacy movements |
| `movement_week_key_mismatch` | movements | stored `iso_week_start` not the Paris Monday of `moved_at` | CHECK `box_movement_week_matches_moved_at`; movement-week diagnostic |
| `movement_foreign_period_link` | movements | movement linked to another box's period | movement-week diagnostic `movement_period_mismatches` |
| `movement_period_mismatch` | movements | linked period differs from the movement, or no unique exact period match | movement-week diagnostic; boxes-lifecycle period links |
| `measurement_week_duplicates` | weekly-slot measurement rows | more than one record per box and ISO week; the Box-creation bonus (`origin=box_creation`) never occupies the weekly slot, so a bonus and a regular record in one week are not a duplicate | `check_biological_measurement_duplicates`; DECISIONS; `unique_biological_measurement_per_box_week` |
| `measurement_null_vs_zero` | measurements | `direct_entry` record with `NULL` strobila instead of a real `0`; the box creation bonus record (`origin=box_creation`) keeps `NULL` ("not observed") and is not checked | zero invariant (measurements reference, `strobila_count` comment); DECISIONS bonus strobila |
| `weekly_record_gap` *(warning)* | gaps between two consecutive records | at least `--record-gap-weeks` (default 8) missing ISO weeks between consecutive canonical weekly records (bonus excluded) while the box was active for the whole gap; activity comes from the lifecycle audit transitions, as in weekly planning, never from the current status alone | DECISIONS record gap plausibility; [Overview weekly planning](../reference/overview.md#weekly-planning) |
| `foreign_zone_reference` | referencing rows (labeled per relation) | zone references into another institution (`Box`, `BoxLocation`, `BoxMovement`, `HistoricalBoxMovement`) | movement-week diagnostic `foreign_zone_relations`; `HistoricalBoxMovement.clean` |
| `reconstructed_movement_references` | stored reconstructed movements | stored row missing its institution's import receipt, or referencing a box, reading, or thermal zone outside scope | [Stored historical transitions](../reference/annexes/historical-movements.md#stored-historical-temperature-transitions) |
| `reconstructed_movement_period_snapshot` *(warning)* | stored reconstructed movements | active (non-removed) snapshotted location-period pair that no longer resolves to the same box and zones (for example after an authorized period merge) | [Stored historical transitions](../reference/annexes/historical-movements.md#stored-historical-temperature-transitions) |
| `reconstructed_movement_source_drift` *(warning)* | differing transitions (`changed`, `stored_only`, `projected_only`) | stored rows' imported baselines of an imported institution differ from a fresh live projection after later source edits; the check-only zone mapping reverses period changes from Admin edit receipts that have not been undone, while retaining later source changes; reports IDs and fixed labels only and never repairs | [Shared reader and institution cutover](../reference/annexes/historical-movements.md#shared-reader-and-institution-cutover) · [Editing stored historical transitions](../reference/annexes/historical-movements.md#editing-stored-historical-transitions) |
| `foreign_strain_reference` | boxes | box referencing a strain owned by another institution | `taxonomy.scoping.eligible_strains` |
| `measurement_foreign_reference` | measurements | environment source / `duplicate_of` / observer accounts crossing the institution boundary | `BiologicalMeasurement.clean` and `save()` validation |
| `lineage_cycle` | cycle start nodes (per graph) | cycles in `BoxLineage` and `PortableLineageEdge` | transfer v2 protocol cycle rejection; `box_aliases` cycle rejection |
| `merge_cycle` | boxes | cycles in the `merged_into` chain | `box_aliases.canonical_box_id` |
| `unlinked_box_identity` *(warning)* | donation identities (counts only, no examples; `active_boxes_without_global_id` adds the count of active boxes without a Global ID to both text and JSON output) | `GlobalBoxIdentity` without `box_identity`: legacy chains whose box had no Global ID or whose match was ambiguous; a scoped run counts chains with an episode in that institution | migration `cultures.0029_link_global_box_identities`; [donation identity link](../reference/imports-exports-transfers.md#whole-box-donations-between-institutions) |
| `identity_mismatch` *(warning)* | ownership episodes | an episode's Box and its donation chain have different Global IDs, including when exactly one is missing | `verify_ownership_chain` |
| `closed_episode_box_not_transferred` | unmerged Boxes | the latest ownership episode ended but the stored status is not `transferred`; every write on such a box is already refused as on a transferred box, and nothing is repaired | `apps.cultures.transferred_boxes` |
| `box_without_global_id` *(warning)* | unmerged Boxes | no Global ID, so newly printed labels still use numeric scan links | [Box identifiers](../reference/boxes-lifecycle.md#identifiers-local-id-and-global-id) |
| `movement_without_audit` | movements | classified movement with no same-institution audit referencing it | location diagnostic `MOVEMENT_WITHOUT_LINKED_AUDIT` |
| `legacy_movement_without_audit` *(warning)* | movements | unclassified (legacy) movement with no same-institution audit referencing it | as above; DECISIONS legacy movements |
| `audit_dangling_movement_reference` | audit entries | audit referencing a non-persisted movement id, except the known deleted test movements and references covered by a `box_movement_removed` deletion audit | location diagnostic `AUDITED_MOVEMENT_NOT_FOUND`; [erroneous movement removal](erroneous-movement-removal.md) |
| `legacy_audit_dangling_movement_reference` *(warning)* | audit entries | the same, restricted to the 74 known audit ids of deleted test movements | as above; DECISIONS deleted test movements |
| `audit_dangling_location_reference` | audit entries (plus `skipped_non_integer_values`: malformed array entries skipped) | audit `closed_location_ids` / `legacy_closed_location_ids` referencing non-persisted periods, except period IDs covered by a `box_movement_removed` or non-undone `reconstructed_movement_removed` deletion audit | location diagnostic `AUDITED_LOCATION_NOT_FOUND`; [erroneous movement removal](erroneous-movement-removal.md) |
| `planned_weekday_history_mismatch` *(warning)* | boxes | current `Box.planned_weekday` differs from the latest `BoxPlannedWeekdayChange` value, or a box has a day and no history row (for example a change written between migration `cultures.0027` and the deploy). Reports counts and box ids only; never repaired automatically. The time of the change can be recovered from its audit entry (`box_planned_weekday_updated`) | DM-026; [Overview weekly planning](../reference/overview.md#weekly-planning) |
| `box_global_code_duplicate` | boxes | duplicate `Box.global_code` | `unique` constraint; taxonomy diagnostic `BOX_GLOBAL_CODE_DUPLICATES` |
| `strain_species_code_duplicate` | strains | duplicate `(species, code)` strain | `unique_strain_per_species`; taxonomy diagnostic |
| `owned_strain_global_duplicate` | strains | duplicate `(organization, global_identity)` strain | `unique_owned_strain_per_global_identity`; taxonomy diagnostic |
| `global_identity_multiple_species` | strains | one global strain identity spanning several species | taxonomy diagnostic `GLOBAL_ID_MULTIPLE_SPECIES` |
| `local_identity_assignment_mismatch` | local identity assignments | local strain identity assignments of another institution or species | taxonomy diagnostic `LOCAL_AAA/BBB_INCONSISTENCY` |
| `probe_assignment_current_mismatch` | probes | current dated assignment is missing or disagrees with `Probe.thermal_zone` | December 14, 2026: readers continue to use the legacy pointer until later PRs |
| `probe_assignment_cross_institution` | assignments | probe and thermal location belong to different institutions | assignment model validation; cross-table equality cannot be expressed as a normal database CHECK constraint |
| `probe_assignment_overlap` | assignments | overlapping half-open intervals for the same probe-location pair | PostgreSQL GiST exclusion constraint `probe_assignment_no_pair_overlap` |

## Relation to the existing one-off commands

The command supersedes, for nightly use, the read-only diagnostics
`diagnose_box_location_history`, `diagnose_box_movement_weeks`,
`diagnose_global_strain_identity` and `check_biological_measurement_duplicates`
(and the archived `diagnose_scientific_anomalies`). Those commands are kept for
now: they stay useful for targeted, per-box or migration-readiness
investigations that the aggregated nightly report does not replace. The
one-off migration checks they contain (scan readiness, consolidation impact,
future-namespace collisions) are deliberately not part of `check_data_health`.
