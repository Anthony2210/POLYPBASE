# Erroneous movement removal

`remove_erroneous_box_movements` is a server-side operator command for removing
an explicitly selected, consecutive round trip from one Box. It has no UI or
API entry point; institution Admins remove a single wrong movement through the
[movement removal routes](../reference/boxes-lifecycle.md#removing-a-movement),
which share its receipt writer. Production use is a mutation and requires the
approval and operational safeguards described in [deployment and operations](deployment-operations.md).

The command accepts only Box and movement IDs, a reason, and an actor user ID.
Do not put real identifiers, names, or production output in source control,
issues, or test data.

## Plan and review

Plan mode is the default and is read-only. It requires an active user with lab
write rights in the Box's institution:

```sh
python manage.py remove_erroneous_box_movements \
  --box <box-id> \
  --movements <movement-id-1>,<movement-id-2> \
  --reason "<operator reason>" \
  --actor <user-id>
```

Multiple IDs can also be passed as separate values after `--movements`. The
command prints each movement snapshot, the linked periods before and after the
proposed merge, IDs of audits referencing those movements or periods, and a
plan fingerprint. Review the Box, interval, reason, audit references, and
fingerprint against the intended operation. Plan mode writes nothing.

## Check and apply

Apply requires the exact fingerprint from the reviewed plan and repeats every
validation under locks in one database transaction:

```sh
python manage.py remove_erroneous_box_movements \
  --box <box-id> \
  --movements <movement-id-1>,<movement-id-2> \
  --reason "<same operator reason>" \
  --actor <same user-id> \
  --apply \
  --plan-fingerprint <reviewed-fingerprint>
```

A wrong or stale fingerprint refuses the operation. Re-run plan mode and
review the new result rather than reusing an old fingerprint.

The lock order is the local Box ID registry, the Box, the Box's movements in
chronological order, then its location periods in primary-key order. The
first movement's origin period is retained and extended through the final
destination period. Selected destination periods are removed after the
selected movements are deleted. The Box's current location pointer is not
changed; the command refuses unless the round-trip origin is the current zone
and the final linked period is the current open period.

One immutable deletion audit is appended for every removed movement. Each
entry includes the full movement snapshot, all period changes, removed period
IDs, actor, reason, plan fingerprint, and allowlisted journal facts. Existing
audit rows are neither modified nor deleted. Their movement and period
references are treated as intentionally removed by the new audit receipt in
data-health and history projections. The command creates the journal
projection for only the new audit rows in the same transaction.

## Refusal cases

The command refuses when the IDs do not all belong to the requested Box, the
selection is repeated or non-consecutive, the selection is not a round trip,
or a selected row is a lifecycle/initial-location movement. It also refuses
when a lifecycle event or unrelated period boundary lies inside the interval,
when movement-period links or chronology cannot be proven exactly, when a
HistoricalBoxMovement protects an affected period, or when an outside movement
references a period that would be removed. Foreign institution zones, an
unauthorized actor, a non-current interval, another open period, and incomplete
or stale plans are also refused.

## What the command never does

- It never edits or deletes an existing audit row.
- It never changes the Box's current location pointer.
- It never changes measurements, unrelated Boxes, or movements outside the
  selected IDs.
- It never infers missing period links, rewrites lifecycle events, or removes a
  historical movement reconstruction.
- It never mutates data unless `--apply` is supplied with a matching plan fingerprint.
- It never calls a production database from tests or local QA.
