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
```

Exit codes: `0` when every check is clean, `1` when any check fails, `2` on an
internal error (including an unknown `--organization-id`).

## Output

The text output prints one `FAIL <check>: count=N examples=...` line per failing
check plus a one-line summary; a clean run prints only the `OK` summary line, so
the output can be emailed directly. `--json` prints the full report:
`schema_version`, `read_only`, `scope`, one entry per check (`name`, `ok`,
`count`, `examples`) and a `summary` block. Each check reports a count and at
most `--examples` (default 10) example **ids** — never names or free text.

## Read-only guarantee

The command only issues `SELECT`s. All checks run inside one read-only
snapshot (`apps.cultures.data_health.run_data_health`): on PostgreSQL an
outermost run uses a single `REPEATABLE READ, READ ONLY` transaction, so an
accidental write would fail in the database. The command therefore works with a
read-only database role. `apps.cultures.test_data_health` proves the no-write
behavior by recording every SQL statement issued during a failing run.

All aggregations happen in SQL (grouping, `EXISTS` subqueries, one recursive
CTE per graph); no check loops over a full table in Python, and example lists
are bounded by `--examples`.

## Checks and their sources

Every check comes from an existing command, a model constraint or `clean()`
rule, `docs/DECISIONS.md`, or `docs/reference`; no new business rule was
invented. Institution-scoped checks accept `--organization-id`; the taxonomy
checks run in both modes with the scope applied where the rows belong to an
institution.

| Check | Verifies | Source |
|---|---|---|
| `active_box_without_location` | active box with no current zone and no open period | boxes-lifecycle (creation/reactivation require a zone); location diagnostic `CURRENT_POINTER_MISMATCH`. The documented `pending_review -> active` exception stays reportable |
| `box_location_pointer_inconsistency` | pointer vs open periods vs status (`open_period_without_pointer`, `pointer_without_open_period`, `pointer_differs_from_open_periods`, `inactive_with_location`) | movement-week diagnostic `current_pointer_inconsistencies`; location diagnostic |
| `multiple_open_periods` | more than one open `BoxLocation` per box | location diagnostic `MULTIPLE_OPEN_PERIODS` |
| `overlapping_location_periods` | periods covering a common instant | location diagnostic `OVERLAPPING_PERIODS` |
| `non_positive_location_period` | closed period ending at or before its start | `BoxLocation.clean`; location diagnostic `NON_POSITIVE_DURATION` |
| `weekly_movement_candidates` | more than one ordinary/unclassified movement in one Europe/Paris ISO week | movement-week diagnostic; DECISIONS one ordinary movement per week; `unique_ordinary_box_movement_per_iso_week` |
| `unclassified_movements` | movements with unknown provenance | movement-week diagnostic `unclassified_movements` |
| `movement_week_key_mismatch` | stored `iso_week_start` not the Paris Monday of `moved_at` | CHECK `box_movement_week_matches_moved_at`; movement-week diagnostic |
| `movement_foreign_period_link` | movement linked to another box's period | movement-week diagnostic `movement_period_mismatches` |
| `movement_period_mismatch` | linked period differs from the movement, or no unique exact period match | movement-week diagnostic; boxes-lifecycle period links |
| `measurement_week_duplicates` | more than one canonical record per box and ISO week | `check_biological_measurement_duplicates`; DECISIONS; `unique_biological_measurement_per_box_week` |
| `measurement_null_vs_zero` | live-entry record with `NULL` strobila instead of a real `0` | zero invariant (measurements reference, `strobila_count` comment) |
| `foreign_zone_reference` | zone references into another institution (`Box`, `BoxLocation`, `BoxMovement`, `HistoricalBoxMovement`) | movement-week diagnostic `foreign_zone_relations`; `HistoricalBoxMovement.clean` |
| `foreign_strain_reference` | box referencing a strain owned by another institution | `taxonomy.scoping.eligible_strains` |
| `measurement_foreign_reference` | environment source / `duplicate_of` / observer accounts crossing the institution boundary | `BiologicalMeasurement.clean` and `save()` validation |
| `lineage_cycle` | cycles in `BoxLineage` and `PortableLineageEdge` | transfer v2 protocol cycle rejection; `box_aliases` cycle rejection |
| `merge_cycle` | cycles in the `merged_into` chain | `box_aliases.canonical_box_id` |
| `movement_without_audit` | movement with no same-institution audit referencing it | location diagnostic `MOVEMENT_WITHOUT_LINKED_AUDIT` |
| `audit_dangling_movement_reference` | audit referencing a non-persisted movement id | location diagnostic `AUDITED_MOVEMENT_NOT_FOUND` |
| `audit_dangling_location_reference` | audit `closed_location_ids` / `legacy_closed_location_ids` referencing non-persisted periods | location diagnostic `AUDITED_LOCATION_NOT_FOUND` |
| `box_global_code_duplicate` | duplicate `Box.global_code` | `unique` constraint; taxonomy diagnostic `BOX_GLOBAL_CODE_DUPLICATES` |
| `strain_species_code_duplicate` | duplicate `(species, code)` strain | `unique_strain_per_species`; taxonomy diagnostic |
| `owned_strain_global_duplicate` | duplicate `(organization, global_identity)` strain | `unique_owned_strain_per_global_identity`; taxonomy diagnostic |
| `global_identity_multiple_species` | one global strain identity spanning several species | taxonomy diagnostic `GLOBAL_ID_MULTIPLE_SPECIES` |
| `local_identity_assignment_mismatch` | local strain identity assignments of another institution or species | taxonomy diagnostic `LOCAL_AAA/BBB_INCONSISTENCY` |

## Relation to the existing one-off commands

The command supersedes, for nightly use, the read-only diagnostics
`diagnose_box_location_history`, `diagnose_box_movement_weeks`,
`diagnose_global_strain_identity` and `check_biological_measurement_duplicates`
(and the archived `diagnose_scientific_anomalies`). Those commands are kept for
now: they stay useful for targeted, per-box or migration-readiness
investigations that the aggregated nightly report does not replace. The
one-off migration checks they contain (scan readiness, consolidation impact,
future-namespace collisions) are deliberately not part of `check_data_health`.
