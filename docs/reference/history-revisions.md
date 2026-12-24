# Box history and revisions

## Reading the history

Neither the box detail API nor `GET /api/boxes/<box_id>/history/` exposes stored revisions. Ordinary movement edits have their [own contract](boxes-lifecycle.md#correcting-a-movement). A location period is distinct from a recorded movement.

Historical reconstruction distinguishes the observation, its time precision, the source evidence, and the placement decision. An ISO week does not specify an instant. Inconsistent source evidence remains visible as a conflict rather than being silently moved. See the [historical movements appendix](annexes/historical-movements.md) for the evidence and attribution rules for the Aquarium de Paris work.

The #116 follow-up applies the existing history convention to movement reads
for a box the caller is authorized to see in the active institution: retain the
recorded event and its timestamp, and return `null` separately for each foreign
origin or destination. A visible endpoint remains visible even if the other
one is withheld. The server must not expose a foreign zone's ID, name, code,
setpoint, or probe data. Authorizing the box does not authorize its foreign zone
references.

A stay in a foreign zone contributes neither temperature nor setpoint. Preserve
the gap in the temperature history; do not fill it from a neighboring stay or
draw a line across it. Redaction does not rewrite the recorded movements or
location periods.

**Starting location and reactivation (December 7, 2026 decision).** A
paired reactivation is one entry in the location history: its movement and its
lifecycle audit pair into one row. An unpaired reactivation or qualification
uses the audit's recorded time (`lifecycle_date_source: audit_recorded_at`),
not an inferred movement time or destination. The history's `starting_location` is a
read-only projection of the first known location. It is returned only at the
real start of the box's location history: when another stored stay began
before the anchor ends (for example the first record after a reactivation),
it is `null`. A week-only start pairs with the one stored `initial_location`
movement of that week and zone through `represented_movement_id`, so the
timeline shows it once. Stored movements and periods are never rewritten
(`project_starting_location`, `backend/apps/cultures/historical_location_transitions.py`).

Movement creation and correction audits retain the movement and its recorded
instant, but omit foreign zone identities from new entries. The Administration
and personal activity APIs and both audit journals mask existing audit
descriptions, metadata and correction comparisons on read, without changing
stored rows or journal projections. When a legacy zone label has no verifiable
zone ID, it is withheld; the audit event and any recorded movement instant
remain visible. An audit receipt does not create a new movement.

For an inactive-status repair, effective readers apply only the exact audit
replacements named by its receipt. A changed next-origin link is replayed as a
movement revision, so its original audit still proves the movement. A repaired
stop has an exact period boundary in `occurred_at`, but Details and the chart
use `evidence.last_tracked_on` for its date-only marker. Temperature coverage
still uses the exact boundary. Donation handover and return are separate from
inactive-status repairs, even on the same box. Readers keep the handover
boundary and the return movement, and do not treat the absence as a
wrong deactivation or as time spent in a location.

## Previewing a correction

`GET /api/boxes/<box_id>/history/preview/?start=…&end=…` returns the initial state for two ISO8601 bounds with time zones. `POST` to the same route simulates a complete draft in a JSON body, with no query parameters. A session, CSRF, and an active Admin role in the explicitly selected institution are required. Missing, merged, or out-of-institution boxes are indistinguishable (`404`). The response is private and `no-store`. Neither superuser status alone nor a client-supplied identity confers authority.

The preview compares before and after, affected identities and events, periods, temperature attribution, gaps, and conflicts. Decimal values are strings; zero, negative values, and null remain distinct. Evidence references are bounded and contain no raw audit data or confidential cells. `not_reported_after` means the engine no longer reports the conflict, not that a resolution has been certified. The window is limited to 366 elapsed days, with at most 100 operations and 100 justifications, plus limits on comparisons and reads. A rejected batch produces no partial preview. The API does not approve, save, publish, or apply anything. [Examples from the original contract](../archive/sources-fusion/history-preview-api.md).

## Revision storage

- `BoxHistoryStream` reserves the institution + original box identity. The box pointer can become null without losing the record. A head identifies an explicit prefix; inserting a successor does not publish it automatically. The head never skips a revision or moves backward.
- `BoxHistoryRevision` stores ordered, typed operations, minimal evidence, the reason, author, fingerprints, and idempotency key. The sequence and key are each unique per stream. Deleting an account can detach its reference without rewriting the captured author or content.
- `BoxHistoryEventIdentity` reserves identities for persisted evidence or events inserted into a stream. Revisions compose an effective history without rewriting the original evidence, the box, its records or measurements, or its current scientific state.

This foundation is not a public publishing service. Storage integrity does not replace request authorization. Enabling a future publisher requires verified authority, a head comparison, and atomic append and advance. The [dated PostgreSQL evidence](../archive/rapports/history-revision-postgres-qa.md) does not constitute production validation.
