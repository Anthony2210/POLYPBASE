# Local production copy

This guide describes how the product owner restores a production backup on
his Windows PC to test Polypbase with real volumes, and how that copy is
anonymized and kept away from the repository. Restoring a backup this way also
proves that the retained backups can be restored.

The copy lives in a dedicated local database, `polypbase_prodcopy`. It is never
the default local database that development checkouts use, and it never holds
live personal data: the restore script anonymizes it immediately.

## Safety rules

- The copy lives only in the local database `polypbase_prodcopy`, on the local
  PostgreSQL instance configured in `backend/.env` (loopback host and local
  port). It is never restored into the default development database.
- Personal data is anonymized right after the restore, in the same script run.
- Nothing from the copy ever goes into the repository, GitHub, screenshots for
  GitHub, or agent threads: no data, no query results, no error text copied
  from the app, no screenshots.
- The dump file never lives inside the repository. `*.dump`, `*.sql.gz` and
  `*.prodcopy.env` files are ignored by Git (see `.gitignore`), and the restore
  script refuses a dump stored inside the repository. The one-time server
  marker file lives outside the repository by default (`%USERPROFILE%\.polypbase\prodcopy-server-marker`,
  overridable with `PRODCOPY_SERVER_MARKER_FILE`) and its name is ignored by
  Git as well.
- Never use Neon or production for testing, demos, or trial imports; see
  [AGENTS.md](../../AGENTS.md). The copy is a local artifact of a backup, not a
  second production.
- The app on the copy uses the console email backend and DEBUG settings from
  `backend/.env`; no email leaves the machine.

## 1. Fetch the dump from the VM

Backups are produced on the VM by the isolated backup broker and stored in
`/var/lib/polypbase/deployment-backups` as pg_dump custom-format archives
(PostgreSQL 18), named `nightly-<timestamp>.dump` or
`pre-<sha>-<timestamp>.dump`; see
[retained backups](deployment-operations.md#retained-backups) and the
[deployment backup broker](deployment-operations.md#deployment-backup-broker).
The broker's `BACKUP_OK` line attests a verified archive; it is not a restore
test, which is exactly what this guide provides.

The transfer itself is an operator action on the VM, performed with the same
care as the [VM-side operations](deployment-operations.md): copy one archive
from the private backup directory to a folder outside the repository on the PC
(for example a dedicated folder under your user profile), using an authorized
account and transfer method. Work with your usual assistant (for example
Claude) on the VM side; this guide deliberately does not fix a transfer
command, because the authorized path depends on the VM's accounts.

Practical requirements:

- pick a recent archive (a nightly dump is usually enough) and note its name;
- copy it to the PC, outside any Git repository;
- do not rename the `.dump` extension, and do not extract it.

## 2. Restore and anonymize

### One-time local server marker

A loopback host and a `_prodcopy` database name do not prove the server is the
local cluster: a local port can be a tunnel to a shared or production server.
Before the first restore, mark the dedicated local cluster once:

```powershell
.\scripts\restore-prod-copy.ps1 -InitProdCopyServer
```

This generates a random marker, saves it in a git-ignored file outside the
repository (`%USERPROFILE%\.polypbase\prodcopy-server-marker`, restricted to
your user account; `PRODCOPY_SERVER_MARKER_FILE` overrides the path) and sets
it as a comment on the cluster's `postgres` admin database. The marker value is
never printed. If the cluster is ever rebuilt, delete the file and re-run the
setup to rotate the marker.

Every restore and every `anonymize_prod_copy` run then refuses to proceed
unless the connected server provably is that cluster:

- the marker file must exist and be valid (fail closed when it cannot be
  checked);
- the connected server must carry exactly that marker comment;
- the server must not host the production `polypbase` database owned by a
  `box1902_*` role, a sign of the production cluster (bare `box1902_*` roles,
  or box1902-owned disposable databases, are not a sign: the disposable CI
  cluster legitimately has both for migration testing);
- plus the existing guards: loopback host, `_prodcopy` database name, DEBUG on.

All refusals happen before any DROP, CREATE, `pg_restore`, migrate or
anonymization statement, and never print the marker.

### Restore

From the root of a checkout aligned with `main`, with the local PostgreSQL
instance running and `backend/.env` configured for it:

```powershell
.\scripts\restore-prod-copy.ps1 -DumpPath "C:\Users\<you>\ProdCopy\nightly-<timestamp>.dump"
```

The script:

1. verifies the target is the local PostgreSQL (host `localhost`,
   `127.0.0.1` or `::1`, port and role from `backend/.env`) and that
   `DJANGO_DEBUG=1` is set, because the anonymize command refuses DEBUG off;
2. requires the local server marker file and validates it before anything
   server-side (fail closed when missing or invalid);
3. verifies the connected server carries exactly that marker and hosts no
   production `polypbase` database owned by a `box1902_*` role, before the
   confirmation prompt and before any destructive statement;
4. verifies the dump exists, is nonempty, lives outside the repository, and
   that the PostgreSQL 18 client tools are available;
5. asks for the local role password when `backend/.env` does not provide it
   (masked input, never printed);
6. drops and recreates `polypbase_prodcopy`, only after you type the exact
   database name;
7. runs `pg_restore --no-owner --no-privileges --exit-on-error` into it;
8. runs `manage.py migrate` (the checkout may be ahead of production) and then
   the `anonymize_prod_copy` command, both with `POSTGRES_DB` overridden to
   `polypbase_prodcopy` for those processes only (the command re-checks the
   server identity itself);
9. offers to create a local superuser, since every restored password is
   unusable after anonymization.

The script never prints row contents and never writes the dump anywhere. A
failed run leaves either the previous copy or a partially restored copy; re-run
the script after fixing the cause. If `anonymize_prod_copy` fails, do not
browse or share the copy before re-running it.

## 3. Run the app on the copy

```powershell
.\scripts\dev.ps1 -ProdCopy
```

This starts the same backend and frontend dev servers, with:

- `POSTGRES_DB=polypbase_prodcopy` for those server processes only;
- the console email backend with delivery disabled;
- a yellow banner identifying the session as the production copy.

The environment overrides are restored when the servers stop, and without the
switch nothing changes. Sign in with the local superuser created during the
restore. Do not photograph or screenshot this session for GitHub, and do not
paste data or error messages from it into issues or agent threads.

For tablet QA, the same LAN rules as the
[development and QA guide](development-qa.md#qa-on-a-physical-phone-or-tablet-on-a-trusted-lan)
apply; the camera limitation stands.

## 4. Delete the copy when finished

Stop the dev servers, then drop the database and delete the dump:

```powershell
& dropdb -h 127.0.0.1 -p <port> -U <role> polypbase_prodcopy
Remove-Item "C:\Users\<you>\ProdCopy\nightly-<timestamp>.dump"
```

Use the same host, port, and role as `backend/.env`. Deleting both the
database and the dump ends the copy; nothing else on the PC retains it unless
you exported data during the session, which the safety rules above forbid.

## The anonymize_prod_copy command

`manage.py anonymize_prod_copy` rewrites the personal and secret data of a
restored copy in one transaction and prints counts only. The rewrite includes
the trigger-protected groups: on PostgreSQL the command suspends their user
triggers inside the transaction and verifies they fire again before
committing (see [the trigger-protected groups](#the-trigger-protected-groups)).
It refuses to run unless:

- the configured database name ends with `_prodcopy`;
- the database host is `localhost`, `127.0.0.1` or `::1`;
- `DEBUG` is on;
- on PostgreSQL, the connected server provably is the marked local cluster:
  the marker file exists and is valid, the server carries exactly that marker
  comment, and the server does not host the production `polypbase` database
  owned by a `box1902_*` role.
  Identity cannot be checked on SQLite (no server); the name, host and DEBUG
  guards still apply there.

Before anonymizing, the command snapshots every inventoried personal value
(emails, names, IPs, tokens, free-text fields). Inside the same transaction,
after anonymizing, it proves that none of those values remains in any targeted
column and in the deleted tables, and refuses to commit otherwise, so the
transaction rolls back. The check reports counts only and never prints values.

The command is idempotent: re-running it produces the same state. It can also
be run on its own, from `backend/`, with the database selected through the
process environment:

```powershell
$env:POSTGRES_DB = 'polypbase_prodcopy'
uv run python manage.py anonymize_prod_copy
Remove-Item Env:POSTGRES_DB
```

### Anonymization inventory

Fake values are stable and derived from primary keys, so audit rows keep their
references without holding personal identifiers. "Cleared" means set to the
empty string (or empty object/list), keeping `NULL` values `NULL`.

| Model field | Action |
|---|---|
| `auth.User.username` | Replaced with `user-<pk>`; account audit identifiers remapped |
| `auth.User.first_name`, `last_name` | Replaced with `Prod` / `Copy-<pk>` |
| `auth.User.email` | Replaced with `user-<pk>@example.invalid` |
| `auth.User.password` | Set unusable (no restored password can sign in) |
| `Session` (all rows) | Deleted |
| `LogEntry` (all rows) | Deleted (`object_repr` can hold names) |
| `AccountInvitation` (all rows) | Deleted (invalidates invitation tokens) |
| `AuthenticationThrottle` (all rows) | Deleted (hashes of IP or email identifiers) |
| `AutomaticBoxCreationRequest` (all rows) | Deleted (resume token digests, free-text intent) |
| `OrganizationMembership`, `UserPreference` | Kept (roles, flags, language) |
| `Organization.contact_email` | Replaced with `org-<pk>@example.invalid` |
| `Organization.notes` | Cleared |
| `PartnerInstitution.contact_name` | Replaced with `contact-<pk>` |
| `PartnerInstitution.contact_email` | Replaced with `partner-<pk>@example.invalid` |
| `PartnerInstitution.notes` | Cleared |
| `SharingAgreement.notes` | Cleared |
| `BoxReaderShare.recipient_email` | Replaced with `reader-<pk>@example.invalid` |
| `BoxReaderShare.invitation_token_hash` | Set to `NULL` |
| `ThermalZone.notes` | Cleared |
| `Box.notes`, `Box.stop_reason` | Cleared |
| `BoxLocation.notes` | Cleared |
| `BoxMovement.notes` | Cleared |
| `SubcultureEvent.reason`, `.notes`, `.author_name` (all rows; the quantitative rows are rewritten with their user triggers suspended) | Cleared / replaced with `user-<user_id>` |
| `BoxLineage.notes` | Cleared |
| `BoxTransfer.notes` | Cleared |
| `HistoricalBoxMovement.notes` | Cleared |
| `BoxHistoryRevision.author_label` | Replaced with `user-<author_identifier>` (user triggers suspended) |
| `BoxDnaValidation.evidence_url` | Replaced with `https://example.invalid/dna-evidence` |
| `BiologicalMeasurement.notes` | Cleared |
| `Observation.notes` | Cleared |
| `SalinityMeasurement.notes` | Cleared |
| `ThermalAnomaly.notes` | Cleared |
| `Probe.notes`, `Probe.location` | Cleared |
| `Probe.external_serial`, `.external_channel` | Set to empty / `NULL` (no cloud collection identifiers) |
| `MeasurementImportReceipt.source_bytes`, `.preparation`, `.accepted_plan`, `.result` | Blanked; ids, fingerprints and timestamps kept (user triggers suspended) |
| `HistoricalTemperatureImportReceipt.source_archive`, `.accepted_plan`, `.results` | Blanked; ids, fingerprints and timestamps kept (user triggers suspended) |
| `ExcelImport.file_name` | Replaced with `import-<pk>.csv` |
| `ExcelImport.notes` | Cleared |
| `ExcelImportRow.raw_data`, `.errors` | Cleared |
| `DataExport.file_name` | Cleared |
| `Alert.message` | Cleared |
| `AuditLog.description`, `.metadata`, `.original_values` | Cleared |
| `AuditLog.object_id` (`account` rows) | Remapped to the fake username, cleared when unresolvable |

### Kept intact, and why

Scientific data is kept with all ids: boxes, records, temperatures,
locations, species, strains, lineage, history, organization names and codes,
probe readings, and the filters of recorded exports. History revisions keep
their reason, sequence, fingerprints and author ids; import receipts keep
their ids, fingerprints and timestamps.

### The trigger-protected groups

Three groups are additionally protected by database integrity triggers
(installed by the migrations on both vendors):

- `SubcultureEvent` rows with `occurred_at` set (quantitative history):
  `reason`, `notes`, `author_name`;
- `BoxHistoryRevision.author_label`, a stored author name;
- the payloads of `MeasurementImportReceipt` and
  `HistoricalTemperatureImportReceipt`: imported files and plans can contain
  free-text observer names.

On PostgreSQL the command anonymizes these groups fully, inside the same
transaction, with the product decision taken for this copy:

1. it runs the pending deferred foreign-key checks immediately (Django
   builds PostgreSQL foreign keys as deferrable, and ALTER TABLE refuses to
   change trigger state while checks are pending); the deferred mode is
   restored before the commit;
2. it disables only the user triggers of exactly those tables
   (`ALTER TABLE ... DISABLE TRIGGER USER`, which the local restore owner
   can do), never any other trigger or table;
3. it clears the free-text fields, replaces author names and labels with the
   stable `user-<id>` fakes, and blanks the receipt payloads, which cannot
   be parsed safely enough to only replace names;
4. it re-enables the triggers and refuses to commit until it has verified
   they fire again; any failure rolls the data and the trigger state back
   together, and the command never touches triggers when a guard fails.

Because the payloads are blanked, the copy no longer holds the imported
files; receipt diagnostics show empty file contents, and the ids,
fingerprints and timestamps kept for traceability no longer resolve to the
original bytes. On SQLite, a test-only database for this feature, no
per-table trigger switch exists, so the groups are only counted as left
intact there; the backend PostgreSQL CI job runs the tests that prove the
triggers are re-enabled and the groups are anonymized.
