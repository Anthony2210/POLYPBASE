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
  marker file lives at a fixed path outside the repository
  (`%USERPROFILE%\.polypbase\prodcopy-server-marker`, no override) and its
  name is ignored by Git as well.
- Never use Neon or production for testing, demos, or trial imports; see
  [AGENTS.md](../../AGENTS.md). The copy is a local artifact of a backup, not a
  second production.
- The app on the copy uses the console email backend and DEBUG settings from
  `backend/.env`; no email leaves the machine.
- Never open a tunnel or a port forward to the production PostgreSQL server
  (SSH `-L`, a VPN mapping, a container or IDE port forward, or any similar
  tool) from the PC. The guards below are designed to catch a forgotten
  one, but the rule is not to create one in the first place.

## Threat model

Product decision: these tools protect against **misconfiguration on the
product owner's PC**, not against a malicious actor. Typical cases are a
forgotten tunnel or port forward that makes a loopback port reach another
server, a `backend/.env` pointing at the wrong port, a container instead of
the local cluster, or a cluster swapped while a restore runs. Every guard
fails closed in those cases.

They do **not** protect against someone who already controls the PC: such
a person can edit the scripts, the marker file, the process table view or
the PostgreSQL configuration, and could reach production by other means
anyway. Defending against that is out of scope.

Accepted risks, documented and deliberately not mitigated in code:

- **PID reuse**: the local proof trusts that a running local `postgres`
  process with the pid named in `postmaster.pid` is that postmaster. A pid
  reused by another `postgres` process, with the backend's parent link and
  the start time also matching, would be an extreme coincidence.
- **A forged `postmaster.pid`**: someone able to write a fake lock file in
  the data directory can mislead the local proof. That requires control of
  the PC, which is out of scope.
- **A physical clone of the cluster**: copying the local data directory
  (which holds the marker comment and the system identifier) to another
  machine, together with the marker file, would make that clone pass the
  marker check there. The local proof still requires the clone to run on
  the machine doing the check.
- **A username already equal to its generated fake**: an account whose
  real username is already `user-<its own pk>` keeps that value, and its
  account audit references stay mapped to it. The value carries no
  personal information beyond what the fake carries.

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

A loopback host and a `_prodcopy` database name do not prove the server runs
on this PC: a local port can be a tunnel or a container port forward to a
shared or production server. The prod-copy cluster must therefore be a
PostgreSQL server installed on this PC (for example the Windows
`postgresql-x64-18` service), reached with a superuser role, and this
account must be able to read the cluster's `postmaster.pid` (in the data
directory, for example `C:\Program Files\PostgreSQL\18\data`). Before the
first restore, mark that cluster once:

```powershell
.\scripts\restore-prod-copy.ps1 -InitProdCopyServer
```

The script runs `manage.py prodcopy_server init` against the cluster's
`postgres` admin database. The command first proves that the server runs on
this PC (see below) and refuses otherwise. It then generates a random
marker, saves it, together with the cluster's system identifier, in a
git-ignored file at a fixed path outside the repository
(`%USERPROFILE%\.polypbase\prodcopy-server-marker`; there is no override),
and restricts the file to your user account. Last, it sets the marker as a
comment on the `postgres` database. Once the file has been created, any
failure (writing it, restricting it, setting the comment, or an
interruption) deletes the file again and nothing is marked. The marker value is never printed. If
the cluster is ever rebuilt, delete the file and re-run the setup to rotate
the marker.

#### What proves the server is local

Every restore (through `manage.py prodcopy_server check`) and every
`anonymize_prod_copy` run then refuses to proceed unless all of these hold.
The setup runs the first two too.

1. **No production sign**: the server must not host the production
   `polypbase` database owned by a `box1902_*` role. Bare `box1902_*` roles,
   or box1902-owned disposable databases, are not a sign: the disposable CI
   cluster legitimately has both for migration testing.
2. **Local proof**, from facts the server reports about itself (data
   directory, port, postmaster start time, and the pid of the backend
   process serving this connection), checked on this PC:
   - the server sees the connection come from a loopback client address
     (`inet_client_addr()`), or from a Unix socket, so a container port
     forward, where the client appears as the container gateway, is
     refused;
   - the data directory exists on this PC and contains a `postmaster.pid`
     that names the same directory, the same port and the same start time
     (within a minute);
   - the postmaster pid in that file is a running local `postgres` process;
   - the backend pid is a running local `postgres` process whose parent is
     that postmaster.

   A remote server reached through a local tunnel fails this proof: its
   backend is not a child of a local postmaster whose lock file sits at the
   reported path. The process table is read without elevated rights
   (Toolhelp on Windows, `/proc` or `ps` elsewhere).
3. **Marker**: the file at the fixed path exists and is valid (and, on
   Linux or macOS, readable by your account only), the server carries
   exactly that marker comment, and its system identifier matches the
   file's. Since the setup requires the local proof, a marker can never be
   installed on a remote server, and no environment variable can make
   another file count.
4. The existing guards still apply: loopback host, `_prodcopy` database
   name for the anonymize command, and DEBUG on.

The restore script runs this whole check before the confirmation prompt
and again right before each destructive step (see below), so a server
change during the run is caught. All refusals happen before the step they
guard. They fail closed when something cannot be checked,
for example a role that may not read `data_directory` or an unreadable
`postmaster.pid`, and never print the marker.

### Restore

From the root of a checkout aligned with `main`, with the local PostgreSQL
instance running and `backend/.env` configured for it:

```powershell
.\scripts\restore-prod-copy.ps1 -DumpPath "C:\Users\<you>\ProdCopy\nightly-<timestamp>.dump"
```

The script:

1. verifies the dump exists, is nonempty and lives outside the repository;
2. verifies the target is the local PostgreSQL (host `localhost`,
   `127.0.0.1` or `::1`, port and role from `backend/.env`), that
   `DJANGO_DEBUG=1` is set (the prod-copy commands refuse DEBUG off), and
   that uv and the PostgreSQL 18 client tools are available;
3. asks for the local role password when `backend/.env` does not provide it
   (masked input, never printed);
4. runs `manage.py prodcopy_server check` with `POSTGRES_DB=postgres` for
   that process only, which proves the server is local and carries the
   marker (see above), before the confirmation prompt;
5. after you type the exact database name, runs the same full check again
   right before **each** write step and stops at the first failure:
   `dropdb`, `createdb`, `pg_restore`, `migrate`, `anonymize_prod_copy`,
   optional local account provisioning, and optional superuser creation.
   The server behind the configured port may change while you read the
   prompt or while a long restore runs;
6. drops and recreates `polypbase_prodcopy`;
7. runs `pg_restore --no-owner --no-privileges --exit-on-error` into it;
8. runs `manage.py migrate` (the checkout may be ahead of production) and then
   the `anonymize_prod_copy` command, both with `POSTGRES_DB` overridden to
   `polypbase_prodcopy` for those processes only (the command re-runs the
   whole server proof itself);
9. if the local account configuration file exists, runs
   `prodcopy_local_accounts` with the same database override and server check;
   otherwise prints the setup instructions' location;
10. still offers to create a separate local Django superuser.

The script never prints row contents and never writes the dump anywhere. A
failed run leaves either the previous copy or a partially restored copy; re-run
the script after fixing the cause. If `anonymize_prod_copy` fails, do not
browse or share the copy before re-running it.

### Optional: set up recurring local role accounts

1. In the same folder as the server marker, create
   `%USERPROFILE%\.polypbase\prodcopy-accounts.env` as a UTF-8 text file
   (not `.env.txt`). Keep this plaintext file accessible only to your OS
   account and outside the checkout, shared storage, and source control.
2. Paste the blank template below. Enter the numeric ID of an **active**
   institution on the copy (not its name). Choose three distinct usernames
   starting with `prodcopy-`, followed by lowercase ASCII letters, digits,
   or hyphens; the first character after the prefix must be a letter or digit.
   Use no more than 63 characters per username. Keep the usernames the same
   across restores and reserve them for these test accounts.
3. Set a different local-only password for each role. Use one literal `KEY=value`
   per line, without quoting or inline comments. Everything after the first `=`
   is taken literally, including spaces, `#`, and additional `=` characters.

```dotenv
INSTITUTION_ID=
VIEWER_USERNAME=
VIEWER_PASSWORD=
LAB_TECHNICIAN_USERNAME=
LAB_TECHNICIAN_PASSWORD=
ADMIN_USERNAME=
ADMIN_PASSWORD=
```

The next restore creates a read-only `viewer`, a `lab_technician`, and an
institution `admin`, all with synthetic names for journal authorship and email
addresses on `example.invalid`. Each gets exactly one active membership in
that institution. None is a Django staff user, superuser, or institution
Responsable. The command resets their passwords and access on every run
without duplicating the configured usernames or memberships. It never prints
the passwords or sends invitation emails.

To apply the file now or reset the passwords without restoring again, open a
fresh PowerShell from the checkout root and run the following against the
already anonymized copy. Close that shell afterward to discard the override.

```powershell
Set-Location backend
$env:POSTGRES_DB = 'polypbase_prodcopy'
uv run --frozen python manage.py prodcopy_local_accounts
```

The command refuses unless DEBUG is on, both the configured and connected
PostgreSQL database names are exactly `polypbase_prodcopy`, and the same full
server proof as `prodcopy_server check` passes. It will not run with the
production configuration. If account provisioning fails after anonymization,
fix the local configuration and run the command again; no new restore is needed.

Always provision the accounts **after** anonymization. A standalone rerun of
`anonymize_prod_copy` also renames these test accounts and disables their
passwords, just as it does for every user. Run `prodcopy_local_accounts` again
to recreate the configured sign-ins. The anonymized author rows remain for
history; a full restore replaces the entire copy.

## 3. Run the app on the copy

```powershell
.\scripts\dev.ps1 -ProdCopy
```

This starts the same backend and frontend dev servers, with:

- `POSTGRES_DB=polypbase_prodcopy` for those server processes only;
- the console email backend with delivery disabled;
- a yellow banner identifying the session as the production copy.

The environment overrides are restored when the servers stop, and without the
switch nothing changes. Sign in with `<configured-username>@example.invalid`
and its configured password, or with the separate local superuser if you
created one. Do not photograph or screenshot this session for GitHub, or
paste its data or error messages into issues or agent threads.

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
- on PostgreSQL, the connected server passes the whole proof described in
  [what proves the server is local](#what-proves-the-server-is-local): no
  production sign, the local proof, and the marker.
  Identity cannot be checked on SQLite (no server); the name, host and DEBUG
  guards still apply there.

Inside the same transaction, after anonymizing, the command verifies every
inventoried column, including `AuditLog.object_id` on account rows, and the
deleted tables. Each cell must be empty (or `NULL`) or hold exactly the value
the command generates for that field and row: `user-<pk>` for that user's
username, `Copy-<pk>` for that user's last name, the unusable password hash
generated in this run, and so on. Account audit references
(`AuditLog.object_id` on account rows) are checked against the exact
mapping taken before any write: a row holding user A's username must end
as `user-<A's pk>`, and any other row must be cleared, so an entry of user
A remapped to user B's fake is refused. A value only shaped like a fake (`Prod` in a
notes field, another row's `Copy-<pk>`, a restored `!...` password hash) is
a retention. Any retention makes the command refuse to commit, so the
transaction rolls back. The check reports counts only and never prints
values.

The command is idempotent: re-running it produces the same state. It can also
be run on its own, from `backend/`, with the database selected through the
process environment:

```powershell
$env:POSTGRES_DB = 'polypbase_prodcopy'
uv run python manage.py anonymize_prod_copy
Remove-Item Env:POSTGRES_DB
```

### Refresh a copy made with an older command

Copies anonymized before the classification guard can still hold author
names, facts and search text in `AuditJournalProjection`, free text in
species, strain, translation and origin records, the uploaded file in
`BoxTransferImport.source_data`, strain creation intents, history revision
reasons and justifications, and `AccountSession` rows. Do not browse or
share such a copy until it is refreshed. Either restore a fresh dump with the
current script (section 2), or re-anonymize the existing copy in place:

1. update the checkout to the current `main`;
2. from `backend/`, in a fresh PowerShell, run the migrations and the
   command against the copy (both re-run the guards, the command the whole
   server proof):

   ```powershell
   $env:POSTGRES_DB = 'polypbase_prodcopy'
   uv run --frozen python manage.py migrate
   uv run --frozen python manage.py anonymize_prod_copy
   ```

3. re-provision the local role accounts with `prodcopy_local_accounts` in
   the same shell (the command disables every password again), then close
   the shell.

The journals rebuild their projections from the anonymized audit rows the
next time they are opened.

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
| `AccountSession` (all rows) | Deleted (device, browser and OS of each sign-in, orphans included) |
| `AuthenticationThrottle` (all rows) | Deleted (hashes of IP or email identifiers) |
| `AutomaticBoxCreationRequest` (all rows) | Deleted (resume token digests, free-text intent) |
| `InstitutionStrainCreationRequest` (all rows) | Deleted (idempotency receipts whose intent holds a strain name, donor institution and collection place) |
| `UserProfilePhoto` (all rows) | Deleted (profile JPEGs and version identifiers) |
| `OrganizationMembership`, `UserPreference` | Kept (roles, flags, language) |
| `Organization.contact_email` | Replaced with `org-<pk>@example.invalid` |
| `Organization.notes` | Cleared |
| `PartnerInstitution.contact_name` | Replaced with `contact-<pk>` |
| `PartnerInstitution.contact_email` | Replaced with `partner-<pk>@example.invalid` |
| `PartnerInstitution.notes` | Cleared |
| `SharingAgreement.notes` | Cleared |
| `BoxReaderShare.recipient_email` | Replaced with `reader-<pk>@example.invalid` |
| `BoxReaderShare.invitation_token_hash` | Set to `NULL` |
| `Species.notes`, `Strain.notes` | Cleared |
| `SpeciesTranslation.description`, `StrainTranslation.description` | Cleared |
| `Origin.description`, `Origin.technicians` | Cleared |
| `ThermalZone.notes` | Cleared |
| `Box.notes`, `Box.stop_reason` | Cleared |
| `BoxLocation.notes` | Cleared |
| `BoxMovement.notes` | Cleared |
| `SubcultureEvent.reason`, `.notes`, `.author_name` (all rows; the quantitative rows are rewritten with their user triggers suspended) | Cleared / replaced with `user-<user_id>` |
| `BoxLineage.notes` | Cleared |
| `BoxTransfer.notes` | Cleared |
| `BoxTransferImport.source_data` | Cleared (the uploaded transfer file); format, source ids, codes and institution name kept |
| `HistoricalBoxMovement.notes` | Cleared |
| `ReconstructedBoxMovement.evidence` | Copied source box labels and spreadsheet payloads cleared; structured transition facts, source references and temperatures kept |
| `BoxHistoryRevision.author_label` | Replaced with `user-<author_identifier>` (user triggers suspended) |
| `BoxHistoryRevision.reason`, `.justifications` | Each free-text reason replaced with the fixed placeholder `Anonymized`, which the nonblank constraints require; operation indexes kept (user triggers suspended) |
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
| `AuditJournalProjection` (all rows) | Deleted (author names, facts, comparisons and search text derived from `AuditLog`); the journals rebuild missing rows lazily from the anonymized audit rows and accounts |
| `Alert.message` | Cleared |
| `AuditLog.description`, `.metadata`, `.original_values` | Cleared |
| `AuditLog.object_id` (`account` rows) | Remapped to the fake username of the user whose username it held, cleared otherwise (including fake-shaped values that matched no username) |

The table above lists the rewritten columns. The authoritative
classification of **every** stored text, JSON, binary, email, URL and file
column of every model, Django's included, is
`backend/apps/accounts/prodcopy_inventory.py`: each column is anonymized
(and verified by the command), deleted with its table, or kept with a
written reason. The guard test `test_prodcopy_inventory` fails CI when a
column is unclassified, classified twice or stale, or when the anonymized
and deleted entries drift from what the command rewrites and verifies. When
it fails on a new field, classify the field there, anonymize and verify it in
the command if it can hold a name, an email address or free text, and update
this guide. `test_anonymize_prod_copy_scan` seeds a synthetic name, email
address and note into every anonymized column and deleted table, runs the
command, and searches every cell of every table of the database, on SQLite
and in the backend PostgreSQL job, including a second run, a failure in the
middle of the run and an empty database.

### Kept intact, and why

Scientific data is kept with all ids: boxes, records, temperatures,
locations, species, strains, lineage, history, organization names and codes,
probe readings, and the filters of recorded exports. History revisions keep
their sequence, operations, review snapshots, fingerprints and author ids;
import receipts keep their ids, fingerprints and timestamps. Each user stays
one stable fake person in every table: username `user-<pk>`, name
`Prod Copy-<pk>`, email `user-<pk>@example.invalid`, and the author
snapshots `user-<pk>`.

Notable columns kept with their reason (the full list, with every reason, is
in `prodcopy_inventory.py`):

- institution names and places (`Organization`, `PartnerInstitution`,
  transfer and donation snapshots, `Origin.origin_institution_name`): not
  people;
- `Origin.technique`: a collection or reproduction method label;
- `HistoricalTemperatureEvidence`: on PostgreSQL its validity trigger pins
  the box label to the box code pattern and every value to the reading or
  measurement it proves, and file names come from the fixed workbook
  registry;
- `HistoricalBoxMovement.evidence`, `SubcultureEvent.parent_state_snapshot`,
  `BoxHistoryEventIdentity` locators and snapshots, `TransferItem`
  lineage snapshots, `SpeciesCodeChangeRequest` intents and results,
  `DataExport.filters`: ids, codes, counts, dates and choices written by the
  server;
- `BoxReaderShareCapture.content`: the scientific snapshot contract, which
  never reads accounts or notes;
- `TemperatureMeasurement.raw_data`: the raw instrument payload, kept as
  scientific temperature data.

### The trigger-protected groups

Three groups are additionally protected by database integrity triggers
(installed by the migrations on both vendors):

- `SubcultureEvent` rows with `occurred_at` set (quantitative history):
  `reason`, `notes`, `author_name`;
- `BoxHistoryRevision.author_label`, `.reason` and `.justifications`, a
  stored author name and the free-text reasons of each revision;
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
   stable `user-<id>` fakes, replaces revision reasons and justification
   reasons with the `Anonymized` placeholder, and blanks the receipt
   payloads, which cannot be parsed safely enough to only replace names;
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
