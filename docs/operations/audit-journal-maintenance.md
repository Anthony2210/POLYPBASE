# Audit journal maintenance

Administration History and the personal journal read `AuditJournalProjection`,
a privacy-filtered classification of each `AuditLog` row (see the
[audit journal API](../reference/audit-journal-api.md)). A projection row is
computed once: by `project_audit_journal` or lazily the first time a journal
needs it. Requests never recompute an existing row. Two management commands
cover the operator tasks.

`AuditLog` rows are never modified by either command.

## When to run what

| Situation | Command |
| --- | --- |
| First deployment of the projection table | `project_audit_journal` (optional; requests also project lazily) |
| A deployment changed `action_catalogue.json`, the legacy adapter in `journal_projection.py`, or journal visibility | `project_audit_journal --rebuild` after the deployment |
| You want to know how many rows still show the generic action | `audit_journal_coverage --organization all` (read-only) |

A rebuild is only needed when the release notes or the pull request say that
the classification changed. Rendering-only changes in `journal_api.py` (for
example `recorded_text` or `sentence_facts_missing`) apply on the next request
without a rebuild.

Running either write mode in production is a production mutation: it needs the
same explicit approval as any other production command (see
[deployment and operations](deployment-operations.md)). Run it after the
release has completed and the service is healthy.

## Pre-project missing rows

```sh
python manage.py project_audit_journal
python manage.py project_audit_journal --organization-id 123
```

Creates projections for audit rows that have none, in batches of 500. Existing
rows are left as they are. Safe to re-run; the second run reports 0.

## Rebuild after a catalogue or adapter change

```sh
python manage.py project_audit_journal --rebuild
python manage.py project_audit_journal --rebuild --organization-id 123
```

For each institution, the rebuild reads audit rows in primary-key batches of
500, recomputes their projection in memory, and in one transaction per batch:

- rewrites only the derived fields that changed: action code, group, facts,
  detail facts, comparison, search text, box link, legacy-import label, journal
  visibility, correction and recorded-measurement flags;
- keeps non-empty author and location snapshots, so a rebuild does not replace
  names that were captured earlier;
- fills an empty author name only when the current author identity now resolves
  safely;
- creates any missing projection, like the default mode.

It prints, per institution, the rows checked, updated, and created. A second
run with the same code reports 0 updated and 0 created. Lazy projection can run
at the same time: rows it creates are skipped by the rebuild's insert, and the
row lock taken per batch serialises the update with any concurrent rebuild.
Only `AuditJournalProjection.objects.replace_derived_fields` can rewrite a
projection, and it accepts only the derived fields listed above; ordinary
`update`, `save` and `delete` calls stay forbidden.

## Read-only coverage report

```sh
python manage.py audit_journal_coverage --organization all
python manage.py audit_journal_coverage --organization 123
```

Computes the projection of every audit row in memory and reports how many end
up as the generic action, grouped by `action` and `object_type` (unknown code or
shape), or by catalogue code and the names of the missing sentence facts. It
also counts rows with a description and lists metadata key names. It never
prints a description, a name, an e-mail address, a box code, a note, or a
database identifier, and it never writes; on PostgreSQL it runs in one
`REPEATABLE READ, READ ONLY` transaction.

Use it on production, with approval for the production access, as an operator
check before and after a catalogue change. A local production copy is not a
useful source for this report: `anonymize_prod_copy` clears every
`AuditLog.description` and `metadata`, so almost every row looks unknown, and
deletes every `AuditJournalProjection`, which the journals then rebuild lazily
from those anonymized rows (see [local production copy](local-prod-copy.md)).
