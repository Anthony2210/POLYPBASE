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
  script refuses a dump stored inside the repository.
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

From the root of a checkout aligned with `main`, with the local PostgreSQL
instance running and `backend/.env` configured for it:

```powershell
.\scripts\restore-prod-copy.ps1 -DumpPath "C:\Users\<you>\ProdCopy\nightly-<timestamp>.dump"
```

The script:

1. verifies the target is the local PostgreSQL (host `localhost`,
   `127.0.0.1` or `::1`, port and role from `backend/.env`) and that
   `DJANGO_DEBUG=1` is set, because the anonymize command refuses DEBUG off;
2. verifies the dump exists, is nonempty, lives outside the repository, and
   that the PostgreSQL 18 client tools are available;
3. asks for the local role password when `backend/.env` does not provide it
   (masked input, never printed);
4. drops and recreates `polypbase_prodcopy`, only after you type the exact
   database name;
5. runs `pg_restore --no-owner --no-privileges --exit-on-error` into it;
6. runs `manage.py migrate` (the checkout may be ahead of production) and then
   the `anonymize_prod_copy` command, both with `POSTGRES_DB` overridden to
   `polypbase_prodcopy` for those processes only;
7. offers to create a local superuser, since every restored password is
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
restored copy in one transaction and prints counts only. It refuses to run
unless:

- the configured database name ends with `_prodcopy`;
- the database host is `localhost`, `127.0.0.1` or `::1`;
- `DEBUG` is on.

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
| `SubcultureEvent.reason`, `.notes`, `.author_name` (legacy rows, `occurred_at` NULL) | Cleared / replaced with `user-<user_id>` |
| `BoxLineage.notes` | Cleared |
| `BoxTransfer.notes` | Cleared |
| `HistoricalBoxMovement.notes` | Cleared |
| `BoxDnaValidation.evidence_url` | Replaced with `https://example.invalid/dna-evidence` |
| `BiologicalMeasurement.notes` | Cleared |
| `Observation.notes` | Cleared |
| `SalinityMeasurement.notes` | Cleared |
| `ThermalAnomaly.notes` | Cleared |
| `Probe.notes`, `Probe.location` | Cleared |
| `Probe.external_serial`, `.external_channel` | Set to empty / `NULL` (no cloud collection identifiers) |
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
probe readings, and the filters of recorded exports.

Three groups are protected by database integrity triggers (installed by the
migrations on both vendors) and are kept intact, personal fields included;
the command prints their counts as "left intact":

- `BoxHistoryRevision` rows, including `author_label`, a stored author name;
  history is immutable and belongs to the scientific record;
- `SubcultureEvent` rows with `occurred_at` set (quantitative history):
  `reason`, `notes`, `author_name`;
- `MeasurementImportReceipt` and `HistoricalTemperatureImportReceipt` rows:
  the raw imported files and their plans can contain free-text observer
  names, but accepted import evidence is permanently immutable.

These are the known residuals: a history page on the copy can therefore
display a real author name, and receipt payloads (not reachable from the
frontend) can contain free text. If that matters for a planned use of the
copy, decide on a separate procedure before relying on this one.
