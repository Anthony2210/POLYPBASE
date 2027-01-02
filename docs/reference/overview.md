# Overview

`GET /api/overview/active-boxes/` returns active, unmerged boxes in the selected
institution. Inactive and pending-review boxes are not in the result or counters.
The `months` and `history=full` options affect the existing chart data, not weekly
planning.

## Home dashboard

`GET /api/dashboard/` keeps recent measurements from the active institution.
A legacy environment source box from another institution is represented exactly
like no source: both `environment_source_box` and `environment_locations` are
`null`, even for multi-institution users and superusers. The measurement itself
is unchanged. A source from the same institution still returns its ID and its
in-institution location periods, or an empty array if it has no such periods.

## Recorded movements

Every result includes a `movements` array with the same item shape as box detail.
It contains only recorded `BoxMovement` rows through `history_end_date`,
inclusive in `Europe/Paris` (`MOVEMENT_WEEK_TIME_ZONE`). In windowed mode the lower bound is
`history_start_date`, set by `months` (1–12, default 3). With `history=full`,
each box's movement window starts on the earlier of `history_start_date` and
its first canonical measurement date. Boxes without a canonical measurement
keep the recent window. `history_start_date` still reports the recent cutoff;
the movement window does not change the temperature window. Rows are ordered
newest first, with descending ID breaking timestamp ties. Same-day movements
remain separate entries.

Overview loads movements in one batch for its active boxes. The #116 follow-up
keeps the recorded movement and its `moved_at` for an authorized box, even if
one or both zones belong to another institution. The server returns each foreign
endpoint as `null` independently, following the [box history convention](history-revisions.md#reading-the-history).
The chart keeps the movement marker at the recorded time and shows only endpoints
visible to the active institution. A foreign stay contributes neither temperature
nor setpoint; the chart leaves a gap instead of connecting across it.

Location periods are not movement markers. A box with no matching rows gets
`[]`. Box detail remains the fallback for recorded movement history outside the
Overview window.

**Reconstructed historical moves (December 7, 2026 decision).** The Overview
shows exactly the same movement markers as the box page chart, including
reconstructed historical moves. Each box row carries `historical_transitions`,
the same projection as box history, batched per institution in a fixed number
of queries. The frontend maps it with the shared `applyHistoricalTransitions()`
(`frontend/src/utils/boxHistory.ts`), which also attaches the temperature steps
of represented movements. Outside the institution rule, the list is `[]`.

**Deactivation markers (December 7, 2026 follow-up).** The Overview also draws
the box page's "Deactivation" markers. One read finds the boxes with an
`active->inactive` audit whose JSON `box_id` is an integer equal to the box id,
in the same institution: it uses the typed `AuditBoxId` expression and its
index, so a legacy text id is never a candidate. For those boxes,
`box_chart_lifecycle_events()` (`backend/apps/cultures/box_history.py`) reads each
box history source once for all of them, then runs the box page's own lifecycle
projection. `lifecycle_events` contains deactivations and audit-only
reactivations. Paired reactivations are already represented by their movement.
The query count is fixed: one read without a candidate,
seven more with one or with many. The frontend draws these events with
`projectBoxHistory()`, the box page projection. A box without such an audit
gets `[]`.

The shared movement legend is shown when the loaded history contains a recorded
or reconstructed movement, even if it is outside the displayed period. The
control hides those markers without hiding deactivations or reactivations or
changing the temperature series.


## Temperature charts

For a full Overview response (not `planning_only=1`), clients can opt in with
`temperature_format=shared`. The response omits `results[].temperatures` and
returns `temperatures_by_zone` at the top level, keyed by the string form of
the visible current `thermal_zone.id`. The ordinary shared response retains its
ordered `{date, average_temperature_c}` points for visible current zones. The
ordinary format does not change the temperature window, measurements, locations,
markers, or planning. The default response is unchanged.

`decodeOverviewResponse()` in `frontend/src/api/overview.ts` accepts either wire
shape and restores the per-box arrays and history metadata before the data is
used by the charts. The shared series should be treated as read-only.

Chart batches and the `shared_chart` single response include each box's
`temperature_periods` (zone and inclusive UTC occupancy dates),
`historical_temperatures`, and `temperature_setpoints`. Daily probe and manual
readings, including min/max bounds and probe flags, are shared by authorized
current and historical zones. An empty zone series is explicit. Weekly readings
and setpoint fill are box-specific: occupancy, confirmed readings and reconstructed
moves can differ between boxes in the same zone. Foreign stays never contribute
values; setpoints never fill probe outages or replace manual readings.
See the [temperature chart contract](measurements-temperatures-probes.md#box-records-chart-product-decision-november-28-2026).

The Overview mounts a chart only after its complete temperature inputs are
available. Zooming uses the loaded data; the Overview does not request the three
per-box temperature endpoints. The box page keeps its own reads and chart geometry.

## Progressive page and chart data

The Overview page first requests `planning_only=1&projection=page`. This returns
counters, per-box planning status, codes, species, the current visible zone, and
minimum/maximum biological dates used by the page's grouping and sort order. It
contains no chart points, movement history, or temperature series, so the cards,
edit controls, and print action can render before chart history arrives. The
existing `planning_only=1` response without `projection=page` retains its compact
shape for other callers.

The page then sends `chart_batch=1&projection=charts` requests with up to 48 box
IDs, only for rendered cards at or within 400 CSS pixels of the viewport. The
observer adds cards as they approach; scrolling or showing more rows may issue
more requests. It does not enqueue all results. The entire planning projection
is still needed for filtering, sorting, grouping, counters and the weekly
planning print sheet. None of those operations needs the chart batches. Exports
use their own endpoints. The print action reads planning again and does not open
the dialog on failure; native print will not print a known-stale sheet. Each batch sends the planning response's `history_end_date` as
`reference_date`, so the server keeps the same history window across local
midnight. The field is required and must be today or yesterday in the active
institution's time zone (`Organization.time_zone`, `Europe/Paris` by default),
in `YYYY-MM-DD` format. A `400` on `reference_date`
triggers a fresh planning request; the page restarts chart loading if the date
changes. It rejects a batch with different bounds before caching its data.
The server filters those IDs through the active institution's active, unmerged
boxes and returns only their chart history and markers; weekly planning
is not recomputed for each batch. Each chart batch returns full-window daily
series for needed zones that the client does not already hold. The client sends
cached zone IDs with each batch and serializes batches because each can discover
historical zones. Beyond 256 zone series on one page, older zone IDs are omitted from the hint and the server may recompute those series; chart data stays complete, and real institutions have far fewer zones.
Within a check, the client can reuse the latest daily zone series it has read
from the server, never a series from a previous check. The ordinary endpoint
response remains unchanged.

### Returning to Overview

The active account and institution retain one in-memory snapshot: complete
planning, recently read charts, filters, grouping, the planning editor, number
of cards shown, and scroll position. There is no browser storage or version
endpoint. A return displays this snapshot as awaiting refresh, then checks
planning and nearby charts. Visible pages also check every two minutes; waking
a visible page checks if due. A local write invalidates the Overview immediately
at successful publication, including all potentially dependent family and zone
charts. The invalidation is deliberately conservative; it does not fetch offscreen
charts. Background failures leave previews labeled as not refreshed and offer a
read-only retry. A successful response is the only evidence of freshness.

The retained chart budget is 96 entries and 16 MiB measured as twice the
serialized character count (a proxy, not a heap measurement). Eviction is by
oldest successful chart read, except that nearby charts are pinned until they
leave the margin or the route is closed. The live viewport may temporarily
exceed the budget if its data alone is larger; the retained cache is trimmed on
exit. At most 96 shown cards can stay mounted while hidden; their chart scheduler
is stopped. Larger lists and the planning editor unmount on departure. Expanded lists render chart widgets near the
viewport and remember their height so scrolling does not keep hundreds of SVG
charts mounted. Shared zone series are temporary, with up to 256 series for chart batches.
Planning keeps only one projection, linear in the institution’s active boxes.
Institution change, user or session change, and the institution’s day rollover
forget the view and all retained data. The time zone comes from the existing
institution settings endpoint. No query budget or response schema changed.

The full-temperature query budget is at most 23 queries per request on the
synthetic 100-box fixture; the planning response is measured separately. The benchmark
reports its planning response, first visible batch with temperature, all-batch
server-time sum, query counts per request, request count, single-chart
comparison, and chart input digest parity. Its single-request control opts into
`temperature_format=shared_chart` and uses the same planning reference date.
The digest covers scoped daily readings for every stay, confirmed weekly readings,
and setpoint fill. The existing `temperature_format=shared` response stays unchanged.
It does not assert wall-clock timing; server timings exclude browser rendering,
HTTP, and network latency. The opt-in
`overview_progressive` input on the CI `workflow_dispatch` runs the same 100-box
fixture on its attested disposable PostgreSQL 18 service and prints measurements
to the workflow log.

For the earlier, daily-only projection, [CI run 48617554973](https://github.com/Anthony2210/POLYPBASE/actions/runs/48617554973) used three samples and a 25-box batch size. All samples had identical chart-input digests and no remaining response-field differences. Median timings: single request 692.7 ms; planning response 31.1 ms; first visible batch with temperature 58.3 ms (89.4 ms cumulative from request start); all chart batches 774.8 ms; total progressive server time 806.8 ms, or 1.165x the single request. The observed ratio range was 1.056x–1.293x, so one sample exceeded 1.2x.

There were six progressive requests (planning plus five batches) versus one comparison request. Query counts were 2 for planning, 18 for each batch, 18 for the single request, and 92 total across progressive requests.

## Real-volume performance sweep

The Overview page also requests `projection=charts`. This omits only
`results[].tracked_in_app` and `results[].current_polyp_state`, which no Overview
consumer reads. The existing response for clients without the flag is unchanged.
Neither flag changes history, chart points, temperature tooltips, movement or
lifecycle markers, or weekly planning.

### Run the synthetic regression scenario

From the repository root, use a **new disposable PostgreSQL 18 cluster** and the
repository's Python environment (`uv sync --frozen`). The following commands
assume the PostgreSQL binaries are on `PATH`. Use an unused port 55439 and never
substitute an existing cluster or database. The harness disables dotenv, checks
that the loopback server uses `.venv/overview-pg`, and will not reseed a populated
fixture. `--seed` runs the full migration graph with the synthetic cluster's
required roles before inserting the fixture and marks `subculture_qa` with the
`polypbase-overview-benchmark:v1` database comment required by the read-only
measurement command. The command checks the database name and marker before any
application-table query.

```sh
initdb -D .venv/overview-pg -A trust -U subculture_qa --no-locale -E UTF8
pg_ctl -D .venv/overview-pg -l .venv/overview-pg.log -o '-p 55439 -h 127.0.0.1' -w start
createdb -h 127.0.0.1 -p 55439 -U subculture_qa subculture_qa
uv run --no-sync python scripts/benchmark_overview_volume.py --seed
uv run --no-sync python scripts/benchmark_overview_volume.py --chart-projection --max-queries 18 --runs 5 --profile --explain
uv run --no-sync python scripts/benchmark_overview_volume.py --progressive --max-queries 23 --runs 5
pg_ctl -D .venv/overview-pg -m fast stop
```

On Windows, if the shell cleans up child processes on exit, run cluster startup,
seed, sweeps and shutdown in one shell invocation. To compare revisions on the
same fixture, create detached checkouts for `origin/main` and `79e00d6` and pass
`--checkout <path>` on separate runs without `--seed` or `--chart-projection`.
Compare `digest` for exact decoded legacy-response parity and `chart_digest` to
compare the chart input across response formats. Budget 18 queries on this
fixture for the chart response. Do not enforce the wall-clock results in CI.

The fixture freezes the request on 2026-12-07 and creates 100 boxes in five
zones, 25,800 weekly biological records from 2022, 23,600 confirmed historical
readings with synthetic evidence, five setpoints, and 460 zone-day aggregates.
It activates the historical reconstruction rule for that synthetic institution.
Recent probe data follows `probe_collection.py`: one reading per minute per
probe for 14 days (100,800 rows), with the preceding 78 days represented by
15-minute buckets (37,440 rows), one probe per zone. The Overview endpoint
uses `DailyTemperature`, not minute rows or buckets.

### Measured results

Medians of five in-process DRF requests on the same local PostgreSQL 18 fixture;
SQL measures driver execution time. Total includes JSON rendering, not gzip,
HTTP, network transfer, or the browser. Sizes are bytes (gzip level 6).

| Request | Total (ms) | Queries | SQL (ms) | Other dispatch (ms) | JSON (ms) | Raw | Gzip |
|---|---:|---:|---:|---:|---:|---:|---:|
| `79e00d6` (before #149) | 3,955.0 | 21 | 2,686.4 | 1,200.6 | 64.8 | 5,991,155 | 510,878 |
| `62a615e` (`origin/main`, #149) | 3,250.0 | 21 | 1,732.0 | 1,406.0 | 66.7 | 5,543,770 | 479,181 |
| Revised code, same request | 1,033.5 | 21 | 264.3 | 744.7 | 67.7 | 5,543,770 | 479,181 |
| Revised chart projection (page request) | 543.5 | 18 | 113.9 | 405.3 | 27.6 | 5,523,617 | 468,390 |

- #149 improved the synthetic median and payload size. It did not remove the
  separate reconstruction query's latest-stay lookup: PostgreSQL executed it
  23,600 times in the baseline plan (~1.54 s for that query). The revised batch
  checks for foreign candidates once and runs exact attribution only for them;
  the correlated branch did not execute on this fixture. No index or migration
  was needed. Existing foreign-stay rules still apply.
- Profiling attributed about 0.67 s to building record periods before the
  change versus 0.30 s with the chart projection. Bounded day/week lookups
  replace scanning the whole history for each record. Windowed reads aggregate
  the preceding record date in SQL rather than loading and building periods
  for records older than the window. Django queryset evaluation (including SQL
  and materialization) went from 1.73 s to 0.41 s under the profiler. Serializer
  representation was about 0.12 s in both profiles; JSON rendering is separate.
- The chart projection removes three current-state reads, including a query
  that sorted 25,800 rows to return 100. The original request's decoded
  response matched exactly; chart-input digests matched across all four runs.

Product alternatives, **not enabled** (three-run medians after the change):

| Alternative | Total | Raw / gzip bytes | Change to the experience |
|---|---:|---:|---|
| Three-month history only | 419 ms (125 ms faster) | 1,096,461 / 51,337 | Removes older biological chart points from the initial response |
| One-month history only | 385 ms (158 ms faster) | 909,490 / 44,020 | Also shortens the initial history period |
| Planning-only first response | 4 ms (539 ms faster) | 10,553 / 641 | Lower bound for a progressive design; excludes fetching and rendering the graphs |

The reported live 26.6 s was not reproduced in the synthetic sweep. Database
size outside the fixture, institution history distribution, HTTP compression,
network transfer, and browser behavior are not inferred from these numbers.

### Measure an existing local copy without exporting rows

The product owner can run this from the checkout configured for the local
PostgreSQL copy, using an existing active user ID authorized for the chosen
organization. Replace the numeric examples with local IDs. Omit
`--chart-projection` to replay the original request instead.

```sh
uv run python backend/manage.py benchmark_overview --user-id 123 --organization-id 456 --chart-projection
```

To measure the progressive requests on the same authorized local copy, run this
exact command with the owner's local user and organization IDs:

```sh
uv run python backend/manage.py benchmark_overview --user-id 123 --organization-id 456 --progressive
```

The progressive mode compares the single chart projection with the planning
response and visible-first batches, including the temperature series each batch
returns. It reports per-request query counts and total server time without
printing response data. This command was not run as part of this change.

This command does not create a session or make writes. It accepts only two
targets: the PR's synthetic `subculture_qa` database with its fixture-written
marker, or a database ending in `_prodcopy` that passes the existing PR #90
local marker-file, server-comment, and system-identifier check. It keeps the
production-signature refusal and requires direct loopback PostgreSQL plus a
verified local server and `postmaster.pid`. Unmarked local databases, remote
hosts, and forwarded connections are refused before looking up a user or
querying application tables. It prints only request, SQL, rendering and gzip
timings, request query count, and sizes. The count excludes local-server proof,
target verification, and user lookup. Do not run it on a VM or production.

## Weekly planning

Weeks run Monday through Sunday in the active institution's
`Organization.time_zone` (`Europe/Paris` for existing institutions). A record is a canonical `BiologicalMeasurement`, grouped by
its `measured_on` date (via its stored ISO Monday, `week_start`). There is at
most one canonical row per box and week. Records dated after today and retained
duplicates do not complete a week. Neither initial count completes the week:
ordinary creation stores it as an `origin=box_creation` row excluded from
planning, while transplant stores it as a child allocation, not a measurement.
Imported or legacy canonical records count; no count or other measured value is
tested. In particular, a record with `0` counts. The `origin=box_creation` row
is a **bonus record**: migration `measurements.0020` excludes it from the
`unique_biological_measurement_per_box_week` slot, so a regular record can be
entered the same day or any later day of that week, and the bonus alone never
marks the week as recorded. The bonus still appears in the record history and
the box chart as the first point, labelled as the initial count (`origin` is
exposed in the chart points).

Each result has `weekly_status`:

| Status | Meaning |
| --- | --- |
| `no_day` | No planned weekday, and no anomaly this week. |
| `recorded` | This week's record exists, on any day of the week. |
| `due_today` | The planned day is today and this week's record is missing. |
| `missed` | This week is an anomaly, even if the planned weekday was cleared since. |
| `upcoming` | The planned day is ahead, or it passed when the box wasn't yet eligible. |

`missed_weeks` lists the current and/or previous week as `YYYY-Www`, newest first.
Weekly obligations follow the planned weekday **in force on each day**
([DM-026](../DECISIONS.md)): day D of a week is an obligation when the weekday
in force at the end of D, in server local time, was D's weekday. A week is
missed from the day after its first passed obligation until a record for that
week exists; a record on any day of the week satisfies it. A week with no day
in force is never missed. A box must have reached its first eligible day by the obligation date — the
later of `Box.created_on` and `Box.entered_on`, or `Box.created_on` alone when
`Box.entered_on` is empty (no record is expected before the box entry date) —
and be active at the end of that local day. The server works
back from the current active state through later dated lifecycle audits
(including reactivation and qualification); it does not infer activity from a
location. If the recent audit sequence is inconsistent, it does not establish a
miss. Reactivation starts a new obligation: a planned date before the latest
reactivation cannot be missed.

A change of planned weekday therefore never creates nor removes an anomaly that
was already due; it only counts for days to come. A change made on the planned
day itself applies to that day, whose deadline has not passed. What counts is
the server time of the final history write, taken after the audit, not the
commit time: a write stamped 23:59 counts for that day even if the commit lands
at 00:01. Examples on a
Wednesday, with no record this week:

- Monday to Friday: Monday's anomaly stays until a record is entered.
- Friday to Monday: no anomaly this week (the box stays `upcoming` until
  Sunday); Monday counts from the next week.
- Monday to no day: Monday's anomaly stays, and the status is `missed`.

`BoxPlannedWeekdayChange` stores the dated history: one row per real change,
with the replaced and new values and the `effective_at` instant, written in the
same transaction and under the same locks as the field and its audit (single
and bulk edit, transplant inheritance). Migration `cultures.0027` backfilled one
row per box that had a day, with a null `effective_at`: that day is assumed to
have applied in the past. `Box.planned_weekday` stays the current value, used
for `due_today`, grouping, and the existing APIs.

Each result includes `recorded_current_week`, including boxes whose status is
`no_day`. This separates completion from scheduling without using chart history.

`planning.counters.to_record` counts today's planned boxes with no record this
week. `done` counts all boxes with a record this week, including `no_day` boxes.
`anomalies` counts missed box–week pairs: a box missed in both weeks contributes
2 and lists both week IDs. The counters can overlap: a box recorded this week
can still have an anomaly for last week.

The response changes are additive. Excerpt with demo IDs (chart fields omitted):

```json
{
  "planning": {
    "reference_date": "2025-12-30",
    "current_week": "2026-W01",
    "previous_week": "2025-W52",
    "counters": {"to_record": 1, "done": 1, "anomalies": 3}
  },
  "results": [
    {"id": 101, "planned_weekday": 1, "weekly_status": "recorded", "recorded_current_week": true, "missed_weeks": ["2025-W52"]},
    {"id": 102, "planned_weekday": 2, "weekly_status": "due_today", "recorded_current_week": false, "missed_weeks": []},
    {"id": 103, "planned_weekday": 1, "weekly_status": "missed", "recorded_current_week": false, "missed_weeks": ["2026-W01", "2025-W52"]}
  ]
}
```

The two record checks, and whether the box has a dated weekday change since the
previous Monday, use annotations on the box query. Then at most two more queries run,
never one per box: one loads those recent changes, only when at least one box
has some, and one loads recent lifecycle transitions if there are candidate
misses. Neither of these checks depends on the chart history window.

The Overview displays the server counters and filters charts by the associated
per-box fields. Counters use horizontal status gradients. Cards keep a neutral
header and use a matching border for an anomaly, a due record, or a completed
week. An anomaly can mark a card even when the box has no planned day.
Affected cards include a visually hidden status label.
The default grouping starts on `planning.reference_date`, the active
institution's calendar date (`Organization.time_zone`, `Europe/Paris` by
default) used to compute weekly status. This date is also returned in
planning-only reads and weekday write snapshots. Planned days run from today
through Sunday, then Monday through yesterday. Unscheduled boxes remain visible
at the end without a group heading. Users can switch to location, species, or
no grouping; the choice is not persisted. All groupings put boxes without a
record this week first, including unrecorded anomalies. The selected sort order
still applies within each part. Chart dates affect chart display and record-date
sorting only, not weekly status. Cards show the planned day as text when grouped
by location and show the location in all other groupings. Day and location group
headings show recorded boxes over the number of boxes in the group.

Institution admins can turn on **Edit planning** on desktop only.
The compact editor includes every active box and reuses the Overview filter bar.
Species and location selections appear directly in their dropdowns and combine
with search. Each editor group also puts unrecorded boxes first. Clicking a
weekday or no day applies it to that box immediately, with no confirmation or
bulk selector. The existing bulk API is unchanged, and the normal view keeps
weekday labels read-only. The audited single-box PATCH returns the compact
planning snapshot for the active institution, including statuses and counters.
The client reuses loaded chart data and only reloads the full Overview if the
snapshot's active box IDs changed.
If only the refresh fails, retry the read, not the write.
See [planned weekday](boxes-lifecycle.md#planned-weekday) for the API contract.

The print action is also desktop-only and restricted to institution admins.
It prints the institution name above an A4 landscape table with populated
weekdays as columns and populated locations as rows. The rows follow Overview
location order, with unlocated boxes last. Each cell lists sorted box codes,
and unscheduled boxes are omitted. On additional pages, the day header repeats
and rows that fit on a page stay together. The print date appears at the same
position at the bottom of every page.

### Missing measurement weeks API

`GET /api/boxes/<box_id>/missing-measurement-weeks/` returns, for one box
readable in the explicitly selected active institution (`X-Organization-Id`),
the past ISO weeks from the box creation week (`entered_on` when known,
otherwise the earliest same-institution recorded event) through the previous
ISO week that have no ordinary canonical measurement (`weekly_slot()`). A
`0/0` ordinary measurement counts as recorded; a bonus `box_creation` record or
retained duplicate does not. Expected weeks, planned weekday history (DM-026),
and lifecycle activity (deactivation, reactivation, inactive intervals) reuse
`weekly_planning.py` directly. The current ISO week is returned separately with
`status: "current"`. Each week reports `week_start`, `iso_week`,
`has_bonus_record`, `can_fill`, and `cannot_fill_reason` (`role_read_only`,
`inactive`, `before_creation`, `too_old_for_technician`, `already_recorded`, or
`null`) using the catch-up and date-bound rules of `apps.measurements.services`
in a fixed number of queries. `admin_only` is `true` for a week older than
the previous ISO week, which only an Admin may fill (`week_needs_admin`, the
same bound as `too_old_for_technician`); the current week is always `false`.
The box page offers such a week to an Admin on desktop only.
