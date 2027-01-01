# Deploying Polypbase on the VM

This guide describes the version-controlled deployment procedure. The VM inventory
is a historical reference supplemented by dated observations, not a real-time
report. Never add secrets or private credentials to the repository.

## VM inventory and version-controlled units

| Item | Status |
|---|---|
| System | Debian GNU/Linux 13, `aquariumparis01` |
| Repository | `/srv/polypbase/app`, branch `main` |
| Service account | `polypbase` |
| Backend | Django served by Gunicorn on `127.0.0.1:8000` |
| Frontend | Vite build served by Nginx |
| Nginx | Active (version 1.26.3); full configuration (HTTPS included) version-controlled in `deploy/nginx/polypbase.conf` and installed at `/etc/nginx/sites-available/polypbase`; public ports 80 and 443 allowed by UFW |
| Production PostgreSQL | Version 18, cluster `18/main`, local port 5433 |
| Active database | `polypbase`, local role `polypbase`, `peer` authentication |
| Old local cluster | PostgreSQL 17, empty, still present on port 5432 |
| PostgreSQL clients | `/usr/bin/pg_dump`/`pg_restore` = Debian `pg_wrapper`; without `--cluster`, `/usr/bin/pg_restore --version` selects 17.10. Version 18 clients: `/usr/lib/postgresql/18/bin/` (required by the version-controlled backup procedure) |
| Domain | `polypbase.org` and `www.polypbase.org` point to the VM |
| HTTPS | Let's Encrypt via Certbot (nginx authenticator and installer) on both names, with HTTP redirected to HTTPS |
| Deployment | Automated and controlled by `deploy/deploy_vm.ps1` |
| iMinilide collection | Version-controlled `polypbase-iminilide.timer` and `.service`: cloud collection every 10 minutes. Installation and active status have not been verified here; see [iMinilide collection](#exploitation-des-sondes-iminilide). |

To check whether the services in the inventory are active and enabled, use the
following read-only checks:

```bash
systemctl is-active polypbase nginx postgresql
systemctl is-enabled polypbase nginx postgresql
```

The frontend responds over HTTPS on the public domain. Gunicorn and both
PostgreSQL clusters listen only on the local interface.

## Cleaned historical database

A full Neon backup was created with PostgreSQL 18, checked with
`pg_restore --list`, and then restored to an isolated database. Cleanup was
applied only to that copy, never to Neon.

Verified final state:

- 1 organization: Aquarium de Paris
- 2 accounts retained: `admin` and `antho_ca`
- 6 thermal zones
- 555 historical boxes
- 1,391 historical location periods
- 36,779 historical biological readings
- no test data from after the July 3, 2026 import
- no test movements, subcultures, transfers, temperature readings, or alerts
- one audit entry recording the restore and the source backup fingerprint

The scripts have safeguards: cleanup refuses to run if the database name or
expected counts do not match the audited snapshot.

```bash
cd /srv/polypbase/app/backend

../.venv/bin/python ../deploy/scripts/clean_staging_database.py
../.venv/bin/python ../deploy/scripts/verify_staging_database.py \
  --expected-database polypbase
```

The first command is a dry run. Use `--apply` only on `polypbase_staging` and
only after taking a new backup.

## Retained backups

Backups are stored in `/srv/polypbase/backups`, with access restricted to the
`polypbase` account:

- original Neon backup
- copy of the staging database before cleanup
- cleaned backup used to create the production database
- historical daily production backups from the old backup service

The deployment backup broker's private archives are separate:
`/var/lib/polypbase/deployment-backups` must be under a root:root ancestor with
mode 0755, and the directory itself must be owned by
`polypbase_backup:polypbase_backup` with mode 0700. Never make these archives
readable by `polypbase`. The broker prunes its own archives after each verified
backup; see [deployment backup retention](#deployment-backup-retention).

The `polypbase-backup.timer` timer runs the isolated broker each night at about
2:30 a.m., with up to 15 minutes of randomized delay. The service passes no
commit, so the broker writes `nightly-<YYYYMMDDTHHMMSSZ>.dump` in the private
directory. Release backups keep the `pre-<8-char-sha>-<YYYYMMDDTHHMMSSZ>.dump`
name. Both timestamps are UTC. See the [one-time cutover](#one-time-root-cutover-for-backup-approval).

The operational script `deploy/scripts/backup_database.py` now requires
`/usr/lib/postgresql/18/bin/pg_dump` and `pg_restore`, with no fallback to `pg_wrapper`.
Both clients and their parent directories must be owned by root, must not be
symlinks, and must not be writable by the group or others. The binaries must be
executable and report PostgreSQL 18. Any rejection stops the backup before the
archive is created. Confirm the presence and permissions of both clients on the
VM before the cutover. The old PCA campaign helpers are no longer part of this
procedure; see the [archived PCA folder](../archive/2026-10-pca/).

```bash
systemctl status polypbase-backup.timer --no-pager
systemctl list-timers polypbase-backup.timer --no-pager
journalctl -u polypbase-backup.service -n 50 --no-pager
```

With explicit operator approval, run a manual backup through the same isolated
service with `sudo systemctl start polypbase-backup.service` and check the journal
for the new `BACKUP_OK` line.

Arrange for an off-VM copy as well: a backup on the same disk does not protect
against complete machine failure.

## Django configuration

The file `/srv/polypbase/app/backend/.env` is owned by `polypbase` and has mode
`600`. The previous Neon configuration is kept in a protected copy on the
server to allow a controlled rollback.

The local database uses the following settings, with no network password:

```dotenv
POSTGRES_DB=polypbase
POSTGRES_USER=polypbase
POSTGRES_PASSWORD=
POSTGRES_HOST=/var/run/postgresql
POSTGRES_PORT=5433
POSTGRES_SSLMODE=disable
```

This authentication works because Django and PostgreSQL use the same local
account, `polypbase`. PostgreSQL is not accessible from the internet.

The expected public settings are:

```dotenv
DJANGO_DEBUG=0
DJANGO_ALLOWED_HOSTS=polypbase.org,www.polypbase.org,<IP_VM>,127.0.0.1
DJANGO_CSRF_TRUSTED_ORIGINS=https://polypbase.org,https://www.polypbase.org
PUBLIC_BASE_URL=https://polypbase.org
DJANGO_SECURE_SSL_REDIRECT=1
DJANGO_SECURE_HSTS_SECONDS=0
EMAIL_BACKEND=django.core.mail.backends.smtp.EmailBackend
EMAIL_DELIVERY_ENABLED=1
DEFAULT_FROM_EMAIL=Polypbase <noreply@polypbase.org>
EMAIL_HOST=mail.gandi.net
EMAIL_PORT=587
EMAIL_HOST_USER=noreply@polypbase.org
EMAIL_HOST_PASSWORD=<mot_de_passe_de_la_boite>
EMAIL_USE_TLS=1
EMAIL_USE_SSL=0
EMAIL_TIMEOUT=10
```

**HSTS is sent by nginx only (decision 2026-12-04).** The HTTPS server in
`deploy/nginx/polypbase.conf` sends `Strict-Transport-Security`, asserted by
`deploy/tests/test_nginx_config.py`. Django silences only `security.W004` in
`backend/config/settings.py` (`SILENCED_SYSTEM_CHECKS`), so `check --deploy`
no longer reports it. Do not also enable HSTS in Django: the header would be
sent twice. `DJANGO_SECURE_HSTS_SECONDS` defaults to `0` in code and above;
do not set a non-zero value.

### Error emails on unhandled 500 errors and security events

With `DJANGO_DEBUG=0`, an unhandled error in a request (HTTP 500) and a security
event on the `django.security` logger (DisallowedHost, other
SuspiciousOperation, CSRF failures) are emailed to the addresses configured in
`DJANGO_ADMINS`, through Django's `mail_admins` path and the existing `EMAIL_*`
SMTP settings: no third-party service. The email carries the traceback and
request details with sensitive data filtered by Django's exception reporter:
passwords and tokens (`sensitive_post_parameters` and `sensitive_variables` on
the login, password-reset, and sharing-invitation views), cookies including
the session cookie, the `Authorization` header, and secret settings such as
`SECRET_KEY`.

To avoid email floods, the logging handler throttles to at most one email per
distinct error per `ERROR_EMAIL_THROTTLE_SECONDS` (default 3600), with a cap of
`ERROR_EMAIL_MAX_PER_PERIOD` (default 10) emails per period. The cap applies
per stream: unhandled errors and security events each get their own budget of
`ERROR_EMAIL_MAX_PER_PERIOD` emails, so security noise (DisallowedHost, CSRF
failures, ...) can never use up the budget for real 500s. A distinct error is
identified by its exception type and raise location only, so messages carrying
varying data (ids, submitted values) do not multiply emails. Send times are
recorded in marker files named `<stream>-<fingerprint>.sent` (`error-...` or
`security-...`) under the service's private `/tmp` (`polypbase-error-emails`),
which systemd shares between the three Gunicorn workers, so the limits hold
across workers; the markers disappear when the service stops, so the throttle
resets on restart. The email is sent first and the marker written only after a
successful send: a failed send logs one WARNING with the reason in the service
journal and does not consume the window, and an email suppressed by the cap
also logs one WARNING (visible with `journalctl -u polypbase`), so a dropped
alert is never silent. If a marker cannot be written, the email has still been
sent.

Enable it on the VM by adding to `/srv/polypbase/app/backend/.env` (owned by
`polypbase`, mode `600`; real addresses only there, never in the repository):

```dotenv
DJANGO_ADMINS="Ops <ops-admin@example.invalid>, on-call@example.invalid"
```

The format is a comma-separated list of `Name <address>` or bare `address`
entries; quoted names may contain commas and dotless domains (for example
`ops@localhost`) are accepted. Invalid entries are ignored with one startup
warning and never stop the service; an empty or absent value disables error
emails entirely, with no error at startup. Optionally set
`ERROR_EMAIL_THROTTLE_SECONDS` (positive seconds) and
`ERROR_EMAIL_MAX_PER_PERIOD` (positive integer, applied per stream: errors and
security events separately) to tune the limits, and `SERVER_EMAIL` if the
error emails need an envelope sender different from `DEFAULT_FROM_EMAIL`.
Then restart the service:

```bash
sudo systemctl restart polypbase
```

Test on the VM with the `send_test_error_email` management command, run as the
`polypbase` service user (the app's `backend/.env` is loaded automatically):

```bash
sudo -u polypbase /srv/polypbase/app/.venv/bin/python /srv/polypbase/app/backend/manage.py send_test_error_email --force
```

The command logs one ERROR on the `django.request` logger with a synthetic
request, so the test goes through the same throttled `mail_admins` handler and
the same sensitive-data filtering as a real 500. It reports the actual SMTP
outcome and exits non-zero with a clear message when `ADMINS` is empty or the
send fails; otherwise it prints `Error email sent to ...` (or `Throttled: ...`
within the period, or `Capped: ...` when the stream's per-period budget is
exhausted). With `ADMINS` set and SMTP working, one email per distinct
error per period arrives at each `DJANGO_ADMINS` address. `--force` bypasses
the throttle for this test only. Without `--force`, repeating the command
within the period sends nothing more. Errors from the automatic jobs (iMinilide
collection, backups) run as management commands and never reach this path;
they are covered by systemd alerting instead.

## Automated deployment

Run the normal deployment from PowerShell at the root of a local repository
copy aligned with `origin/main`:

```powershell
.\deploy\deploy_vm.ps1
```

The command performs the following steps itself:

1. checks the `main` branch, Git status, and pushed commit;
2. runs Django checks, checks for missing migrations, runs backend tests, and builds the frontend;
3. verifies the VM's public SSH fingerprint;
4. transfers the version-controlled Linux runner and verifies its SHA-256 digest;
5. takes the [shared deploy lock](#shared-deploy-lock) to prevent simultaneous
   deployments and migrations;
6. fetches `origin/main` and checks that it is the requested commit and a fast-forward
   from production, then refuses unsupported build inputs (see below);
7. stages the requested commit with `git archive` in the release directory
   (`/srv/polypbase/deployments/releases/<timestamp>-<commit>/source`), with its own
   locked virtual environment and `node_modules`, and links the live `backend/.env`
   so staged checks use the same settings, database, and web identity;
8. on the staged code: builds and checks the frontend, runs Django checks, writes
   the text migration plan, and runs the read-only schema readiness check;
9. obtains a PostgreSQL backup verified by the trusted broker;
10. only then changes live state: fast-forwards Git, syncs the live virtual
    environment, collects static files, and publishes the staged frontend;
11. restarts Gunicorn and validates Nginx;
12. checks health, React routes, HTTPS, and the commit actually being served.

Steps 1 to 9 never change the live checkout, its virtual environment, its static
files, the published frontend, or the service. If any of them fails, including a
pending migration, the runner stops with a non-zero exit code before the backup
(or right after it, if the backup itself fails), and its error line reports
`live=unchanged`. A failure from step 10 onward reports `live=changed`. The
staged source tree, with its virtual environment and `node_modules`, is removed
when the runner exits; the log, `migrate-plan.txt`, and the staged frontend build
stay in the release directory.

On failure, `deploy/deploy_vm.ps1` prints `DEPLOYMENT STOPPED`, shows the service
status and recent logs read-only, and does not restart the service.

#### Supported build inputs

The staged checks and build use only:

- the files tracked in the requested commit;
- the live `backend/.env`, linked (never copied) into the staged tree.

Untracked or ignored files in the live checkout are not build inputs. Before
staging, the runner refuses any untracked or ignored `frontend/.env*` file with
`live=unchanged`. Vite would read it during a live build, so the staged frontend
build would differ. Commit the setting or remove the file before deploying.
Tracked `frontend/.env*` files are included normally.

The ignored `historical_2026` directory under the cultures app on the VM is
operator-only data and is not needed for deploys. No tracked code, setting,
migration, management command, or test imports it, so the staged
`check`, `check --deploy`, `migrate --plan`, and `migrate --check` do not see it,
and the runner does not link or copy it. Never commit it, copy it into a release
directory, or quote its contents in logs, issues, or pull requests.

### Release preview (`Show-NextRelease`)

Before a deployment, list what `origin/main` would ship. From PowerShell
(Windows PowerShell 5.1 or PowerShell 7), in any checkout of the repository:

```powershell
. .\scripts\release_preview.ps1
Show-NextRelease -Since 000e4475 -Copy
# After a successful deployment, save the deployed commit for next time:
Set-DeployedCommit <deployed-commit>
```

The command only reads Git and GitHub: it runs `git fetch origin main`, then
reads the local history and, with the operator's `gh` login, `ci-ok` and the
open PRs. It never contacts the VM, production, or Neon, and it never runs a
deployment command. Its French summary, ready to paste in a chat, contains:

- the starting point: `-Since`, otherwise the commit saved by
  `Set-DeployedCommit` in `%LOCALAPPDATA%\Polypbase\deployed-commit.txt`,
  outside the repository. That file is a local note, never checked against the
  VM. A commit that is unknown or not an ancestor of `origin/main` is refused;
- the PRs merged on `main` since then (merge or squash commits), grouped from
  their changed files against the previous `main` commit, never from the title:
  visible in the app (`frontend/src`, `frontend/public`), not visible (backend,
  deploy, dependencies), tools and documentation (docs, scripts, CI, tests), and
  "to check" for CSS-only changes, backend templates or locale files, and
  unclassified files. Dependabot PRs are counted apart. A PR reverted by another
  PR of the same range is listed once with its revert; a revert whose target
  cannot be found is marked "to check";
- the migrations added since then, by app and in number order. Each is
  "additive" only when every operation is `CreateModel`, `AddField` that is
  nullable, many-to-many, has a `db_default` or targets a model created in the
  same migration, or `AddIndex`/`AddConstraint` on such a new model. Anything
  else is "to review": an `Alter*`, `Remove*`, `Delete*` or `Rename*` operation,
  `RunPython`, `RunSQL`, a custom or unreadable operation, a changed or deleted
  existing migration, a migration named as exceptional in `docs/` or in its PR
  (`Migration path: exceptional`), or one with its own procedure in this guide.
  "Additive" is a reading aid, not an approval: the broker plan and its typed
  confirmation still decide;
- whether a file that root installs changed since the starting point, so it
  must be reinstalled first. Migration broker, from the
  [one-time root installation](#one-time-root-installation):
  `deploy/scripts/migration_broker.py`,
  `deploy/migration-broker/migration-broker.json.example`,
  `deploy/migration-broker/sudoers`, `deploy/migration-broker/pg_hba.conf`, and
  `deploy/migration-broker/pg_ident.conf`. Deployment backup broker, from its
  [installation contract](../../deploy/scripts/trusted_deployment_backup.py):
  `deploy/scripts/trusted_deployment_backup.py`,
  `deploy/scripts/backup_database.py`, and `backend/config/database_backup.py`;
- the state of `ci-ok` on the exact `origin/main` commit, and the open PRs whose
  description says `Do not merge before`;
- the documented commands in order, as text only: the preflight, the broker
  reinstallation when needed, `-Migration Plan` then `-Migration Apply` (or the
  dedicated migrator when a migration is declared exceptional), the deploy, then
  `Set-DeployedCommit`.

Without network or `gh` login, the summary says so and marks the GitHub parts
`inconnu`; the Git parts still use the local `origin/main`. The tests are in
`scripts/test_release_preview.ps1`.

### Shared deploy lock

The deploy runner (`deploy_release.sh`), the migration broker and the dedicated
migrator (`run_dedicated_migrations.sh`) take one lock, so no two of them ever
overlap: `/var/lib/polypbase/deploy.lock`.

- Its directory, `/var/lib/polypbase`, is `root:root 0755`: the web account
  cannot create, replace or delete anything in it.
- Root creates the file once, `root:polypbase 0660`. No script ever creates or
  truncates it: each opens it read-only, and a missing file stops the run with a
  clear error.
- After taking the lock, each consumer checks that the path still names the
  locked inode (`st_dev`, `st_ino`) and refuses otherwise. Before opening it, the
  deploy refuses a directory writable by its own (web) account, the broker one
  that is not root-owned or that the web account can write (asked as that
  account, so ACLs count), and the dedicated migrator one that is not root-owned
  or is group/other writable.

It is a persistent file rather than a `tmpfiles.d` entry under `/run`: it is
created once at install like the other root-owned paths, does not depend on
boot-time ordering, and a missing file then always means an installation error,
never a race after a reboot. Its content is never used.

The previous lock, `/srv/polypbase/deploy.lock`, sat in a directory the web
account can write, so it could be swapped under a running migration. It is no
longer used; it may stay or be removed by root.

**Install it before the first deploy of a commit that contains this change.**
The deploy uploads the runner from the target commit, so that deploy already
uses the new path and stops with `deploy lock ... is missing; root must create
it` if the file is absent (nothing live changes). As root, when no deploy or
migration is running:

```bash
stat -c '%U:%G %a %n' /var/lib/polypbase      # expect root:root 755
test ! -e /var/lib/polypbase/deploy.lock && \
    install -o root -g polypbase -m 0660 /dev/null /var/lib/polypbase/deploy.lock
# Only where the dedicated migrator is used: it opens the lock read-only.
setfacl -m u:polypbase_migrator:r /var/lib/polypbase/deploy.lock
stat -c '%U:%G %a %n' /var/lib/polypbase/deploy.lock   # expect root:polypbase 660
sudo -u polypbase test -w /var/lib/polypbase && echo WRONG || echo ok
```

To roll back to code from before this change, nothing is needed: that code uses
the old path, and the new file is harmless.

### Deployment backup broker

The runner invokes the broker installed by root at
`/usr/local/libexec/polypbase-deployment-backup` via `sudo -n -u polypbase_backup`,
passing only the full target SHA as a filename label. The deployment runner
still checks the target against `origin/main`; the broker does not look up or
approve commits. It checks the SHA-256 of the two installed helpers against the
root-owned configuration on every run. Root only needs to repin the bundle when
its reviewed bytes change, independently of application releases. The broker
uses system Python and the dedicated peer-authenticated PostgreSQL login
`box1902_backup`, never the web checkout, its virtual environment, or its `.env`.
See the [broker installation contract](../../deploy/scripts/trusted_deployment_backup.py).

The backup runs after the staged checks pass, so a refused release does not
create an archive. Before fast-forwarding, the release requires `BACKUP_OK` output with the expected
private path for that commit. The broker creates and checks the archive with the
PostgreSQL 18 clients; this attestation does not replace a restore test. Do not
give the web account access to the archive or secrets, or additional rights to
repeat the verification. The broker does not determine whether the schema is
ready and does not run migrations.

The script stops at the first failure. It never restores the database or
reverses a migration automatically. The remote log and previous frontend build
are retained under `/srv/polypbase`; the release backup stays in the broker's
private directory. Keep these for diagnosis or an explicitly approved rollback.

**Schema `USAGE` is part of the backup authority.** The broker refuses the whole
database if the backup role cannot read a schema, so `box1902_backup` must keep
`USAGE` on every non-system schema. A schema a migration creates, such as
`polypbase_extensions` from `measurements.0021`, is not readable automatically.
Grant it once, as the cluster administrator (no write or DDL is granted):

```sql
GRANT USAGE ON SCHEMA polypbase_extensions TO box1902_backup;
```

Double-quote the schema name in that statement when it is not a plain lowercase
identifier, for example `GRANT USAGE ON SCHEMA "Odd Schema" TO box1902_backup;`.

Check the current authority read-only; an empty result means every non-system
schema is readable, and any listed name is a schema to grant:

```sql
SELECT n.nspname
FROM pg_catalog.pg_namespace n
WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
  AND NOT has_schema_privilege('box1902_backup', n.oid, 'USAGE')
ORDER BY n.nspname;
```

The [migration broker](#ordinary-migrations-with-the-migration-broker) runs this
schema-authority check read-only in `plan` and `apply`, so a schema a migration
created that the backup cannot read is named, with the one-time fix, before the
operator is told to deploy. It checks schema authority only, not the rest of the
backup archive inventory.

To run only the local checks without contacting the VM:

```powershell
.\deploy\deploy_vm.ps1 -PreflightOnly
```

### Deployment backup retention

The broker prunes `/var/lib/polypbase/deployment-backups` itself, as
`polypbase_backup`, and only after a backup was written and verified. A failed
backup deletes nothing. Each run prunes only the category it just wrote:

- nightly: keep the 14 most recent, plus the most recent nightly of each ISO
  week (UTC) for the last 8 weeks, meaning the current week and the 7 before it;
- pre-deploy: keep the 10 most recent.

A release with a pending migration writes two `pre-<commit>` archives for the
same commit: one from the [migration broker](#ordinary-migrations-with-the-migration-broker)
before `migrate`, one from the deploy that follows. Both count toward the 10, so
the pre-deploy category covers at least the last 5 releases. The product owner
accepted this on December 1, 2026; the label and the count are unchanged.

Everything else in that category is deleted. Times come from the UTC timestamp in
the name, never from the modification time. The broker considers only regular
files owned by `polypbase_backup` whose names exactly match
`nightly-<YYYYMMDDTHHMMSSZ>.dump` or `pre-<8 lowercase hex>-<YYYYMMDDTHHMMSSZ>.dump`.
Older name formats, links, directories, and files of other owners are never
touched. If the backup just written is not the newest of its category (a clock
anomaly or a concurrent backup), it deletes nothing.

A pruning failure prints `RETENTION_ERROR` and keeps the backup just written.
Broker exit codes:

| Code | Meaning |
| --- | --- |
| `0` | Backup verified; retention done, or failed during a pre-deploy run. |
| `1` | `BACKUP_ERROR`: no verified backup; nothing was deleted. |
| `3` | Nightly run only: backup verified and kept, retention failed. |

A pre-deploy retention failure never fails the backup or the deployment. A
nightly one fails `polypbase-backup.service` with status 3, so `OnFailure=`
alerting can report it (see [Ops alerts](ops-alerts.md)); check the `RETENTION`
lines in the journal.

Preview the plan without deleting anything. Root runs it as the backup account;
the broker refuses root itself. It needs no database access and writes no backup.

```bash
runuser -u polypbase_backup -- /usr/local/libexec/polypbase-deployment-backup --retention-dry-run
```

The output has one `RETENTION keep` or `RETENTION would-delete` line per managed
file, each with its reason, then a `RETENTION_DRY_RUN kept=<n> would_delete=<n>`
summary. Unmanaged entries are only counted.

Every real run logs each kept and deleted file with its reason, then
`RETENTION_OK kept=<n> deleted=<n>`, on stderr. The release runner's stdout
contract (`BACKUP_OK <path>`) is unchanged. Nightly decisions are in the journal,
and pre-deploy decisions are in that release's log under `/srv/polypbase/deployments`:

```bash
journalctl -u polypbase-backup.service --since -30d -o cat --no-pager | grep -E '^RETENTION'
grep -h '^RETENTION' /srv/polypbase/deployments/deploy-*.log
```

The broker is installed by root, so retention reaches the VM only when root
installs it from a reviewed, root-controlled snapshot. On a VM that has not had
the [cutover](#one-time-root-cutover-for-backup-approval), it ships through
cutover step 2. For a later broker update after the cutover (explicit production
approval required), reuse the step 1 definitions and
`stop_timer_and_wait_for_backup`, save the current broker, install the new one,
preview, then restart the timer:

```bash
stop_timer_and_wait_for_backup || exit 1
saved=$(mktemp -d)
cp -p -- "$broker" "$saved/"
install -o root -g root -m 0755 deploy/scripts/trusted_deployment_backup.py "$broker"
runuser -u polypbase_backup -- "$broker" --retention-dry-run
systemctl start "$timer"
```

Review the plan before restarting the timer; to roll back, reinstall
`$saved/polypbase-deployment-backup` the same way. The broker is not part of the
SHA-256-pinned helper bundle, so the JSON stays unchanged. The systemd unit is
unchanged: `ProtectSystem=full` leaves `/var/lib` writable, and the account
already owns the archive directory.

### One-time root cutover for backup approval

Run only after explicit production approval, as root in Bash from an independently
reviewed, root-controlled snapshot (not `/srv/polypbase/app`). Pause deployments
until verification succeeds. Run the commands in order in the same Bash session
and stop on failure or unexpected output. Leave the pinned helper files, database
settings, peer mapping, sudo rule, archive directory, and timer schedule unchanged.

1. Confirm the base unit is a regular file at the path below and only the two
   named drop-ins apply. Review the drop-ins privately for any extra hardening
   or site-specific settings. If present, stop and reconcile them before removal.
   Confirm the timer is active and enabled. Privately confirm that the JSON's
   `approved_commit` is the exact legacy approval below, without exporting or
   copying the JSON. The check below also requires the live drop-in's `ExecStart`
   to use that SHA. Stop if either check fails.

   ```bash
   unit=polypbase-backup.service
   timer=polypbase-backup.timer
   fragment=/etc/systemd/system/$unit
   dropins=$fragment.d
   broker=/usr/local/libexec/polypbase-deployment-backup
   config=/etc/polypbase/deployment-backup.json
   legacy_approval=68ca288ef63a37340f3380e67835711be3ab885e

   check_legacy_exec_start() {
     local expected="^[[:blank:]]*ExecStart[[:blank:]]*=[[:blank:]]*$broker[[:blank:]]+$legacy_approval[[:blank:]]*$"
     if ! grep -Eq -- "$expected" "$1"; then
       printf 'Aborting: %s has no broker ExecStart matching legacy approval %s.\n' \
         "$1" "$legacy_approval" >&2
       return 1
     fi
   }

   stop_timer_and_wait_for_backup() {
     systemctl stop "$timer" || return 1
     local deadline=$((SECONDS + 1800)) state
     while (( SECONDS < deadline )); do
       state=$(timeout 5s systemctl is-active "$unit") || true
       case "$state" in
         inactive|failed) return 0 ;;
         active|activating|deactivating|reloading|refreshing) sleep 5 ;;
         *) printf 'Aborting: cannot determine backup service state (%s).\n' "$state" >&2
            return 1 ;;
       esac
     done
     printf 'Aborting: %s did not stop within 30 minutes.\n' "$unit" >&2
     return 1
   }

   systemctl show "$unit" -p FragmentPath -p DropInPaths -p User -p Group -p ExecStart
   systemctl is-active "$timer"
   systemctl is-enabled "$timer"
   check_legacy_exec_start "$dropins/20-current-release.conf" || exit 1
   visudo -cf /etc/sudoers.d/polypbase-deployment-backup
   sudo -l -U polypbase
   stat -c '%a %U:%G %n' "$broker" "$config" /var/lib/polypbase/deployment-backups
   ```

2. Stop the timer and wait up to 30 minutes for any in-flight backup to finish.
   A failed wait aborts the step before any file changes. Keep the path of the
   root-only rollback directory. Save only the broker and unit files, not
   the JSON or anything containing credentials. Install the new broker first:
   the old one still requires `approved_commit` and a SHA argument. This broker
   applies [retention](#deployment-backup-retention) after every backup from
   step 4 on. Review its dry-run plan, which deletes nothing, before going on.

   ```bash
   stop_timer_and_wait_for_backup || exit 1
   saved=$(mktemp -d)
   printf 'Rollback directory: %s\n' "$saved"
   cp -p -- "$broker" "$fragment" "$dropins/10-isolated-broker.conf" \
     "$dropins/20-current-release.conf" "$saved/"
   install -o root -g root -m 0755 deploy/scripts/trusted_deployment_backup.py "$broker"
   runuser -u polypbase_backup -- "$broker" --retention-dry-run
   ```

3. Remove just `approved_commit` from the JSON with a root editor that leaves
   no backup or swap copies. Keep the SHA-256 manifest and database settings
   intact. The new broker accepts either config, so this cleanup can also wait
   until after the unit switch. Install the versioned base unit and remove both
   overrides; otherwise the old SHA argument can still take precedence.

   ```bash
   stop_timer_and_wait_for_backup || exit 1
   editor "$config"
   stat -c '%a %U:%G %n' "$config"
   install -o root -g root -m 0644 deploy/systemd/polypbase-backup.service "$fragment"
   rm -- "$dropins/10-isolated-broker.conf" "$dropins/20-current-release.conf"
   systemd-analyze verify "$fragment"
   systemctl daemon-reload
   systemctl show "$unit" -p FragmentPath -p DropInPaths -p User -p Group -p ExecStart -p EnvironmentFiles
   ```

   Expect JSON permissions `640 root:polypbase_backup` and archive directory
   permissions `700 polypbase_backup:polypbase_backup`. Confirm the service uses
   the dedicated user and group, with no drop-ins or environment file and a
   single `ExecStart` pointing to the broker without arguments.

4. Start the service once and require a fresh `BACKUP_OK`. Paste only the path
   from that line when prompted. Confirm the file is nonempty, mode `600`, and
   owned by `polypbase_backup`. The web account must not be able to read the
   archive or the config. Then check the deploy-time sudo call with a reviewed
   full SHA (a second backup, not a deployment). Start the timer again only
   after both checks succeed. If `systemctl start` fails and
   `systemctl show "$unit" -p ExecMainStatus` reports `3`, the backup was kept
   but retention failed: stop and review the `RETENTION` journal lines.

   ```bash
   started=$(date '+%Y-%m-%d %H:%M:%S')
   systemctl start "$unit"
   journalctl -u "$unit" --since "$started" -o cat --no-pager | \
     grep -Ex 'BACKUP_OK /var/lib/polypbase/deployment-backups/nightly-[0-9]{8}T[0-9]{6}Z\.dump'
   read -r -p 'Nightly archive path: ' archive
   stat -c '%a %U:%G %s %n' "$archive"
   sudo -u polypbase -- test ! -r "$archive"
   sudo -u polypbase -- test ! -r "$config"

   read -r -p 'Reviewed full SHA: ' target
   [[ "$target" =~ ^[0-9a-f]{40}$ ]]
   result=$(sudo -u polypbase -- /usr/bin/sudo -n -u polypbase_backup "$broker" "$target")
   printf '%s\n' "$result" | grep -Ex \
     "BACKUP_OK /var/lib/polypbase/deployment-backups/pre-${target:0:8}-[0-9]{8}T[0-9]{6}Z\.dump"

   systemctl start "$timer"
   systemctl list-timers "$timer" --no-pager
   ```

#### Roll back the backup configuration

If the cutover fails, leave deployments paused and report the failing step.
Roll back only with explicit approval. If an abort closed the Bash session,
re-enter the variable and function definitions from step 1 (not the checks) and
set `saved` to the root-only directory printed in step 2. The commands stop the
timer, wait up to 30 minutes for any in-flight backup,
then check the saved `20-current-release.conf`. A failed wait or a mismatched
`ExecStart` aborts rollback before any file changes. In the editor, restore
`approved_commit` to `68ca288ef63a37340f3380e67835711be3ab885e` without changing
any other JSON fields. This rolls back only backup configuration, not a release
or database.

```bash
stop_timer_and_wait_for_backup || exit 1
check_legacy_exec_start "$saved/20-current-release.conf" || exit 1
editor "$config"
stat -c '%a %U:%G %n' "$config"
install -o root -g root -m 0755 "$saved/polypbase-deployment-backup" "$broker"
install -o root -g root -m 0644 "$saved/$unit" "$fragment"
install -o root -g root -m 0644 "$saved/10-isolated-broker.conf" "$dropins/10-isolated-broker.conf"
install -o root -g root -m 0644 "$saved/20-current-release.conf" "$dropins/20-current-release.conf"
systemctl daemon-reload
systemctl show "$unit" -p DropInPaths -p User -p Group -p ExecStart
started=$(date '+%Y-%m-%d %H:%M:%S')
systemctl start "$unit"
journalctl -u "$unit" --since "$started" -o cat --no-pager | grep -Ex \
  "BACKUP_OK /var/lib/polypbase/deployment-backups/pre-${legacy_approval:0:8}-[0-9]{8}T[0-9]{6}Z\.dump"
systemctl start "$timer"
systemctl list-timers "$timer" --no-pager
```

The old broker again requires a matching approval key for releases. Never
make an archive web-readable or fall back to backing up with the web role.

#### Security impact

Before the cutover, a compromised web identity could use the existing narrow
sudo rule to request backups only with the approved SHA. Afterward it can
request backups with any valid SHA or no label. Labels do not prove that a
release or the timer initiated a backup. Repeated requests can consume database,
CPU, or disk capacity; the old check did not prevent repeat requests for an
approved SHA. This change adds no throttling. With retention, repeated requests
can also push older archives of one category out of the recent keep counts.
Weekly nightly archives from earlier weeks survive, because new requests only
add archives to the current week. The web identity can also run the read-only
dry run, which reveals archive names but no content.

The web identity still cannot select the database, credentials, helpers, or
output directory. The sudo rule, pinned helper checks, isolated OS identity,
scrubbed environment, and peer-authenticated PostgreSQL role remain in place.
The web identity receives only an attested path, not access to the private
archive or the root-owned configuration.

### Fast resume after verified GitHub CI (`-UseVerifiedGitHubCi`)

This option must be selected explicitly and is never enabled by default. It
avoids rerunning local Django tests and the local frontend build when official
GitHub CI has already validated the exact commit. It requires `gh` to be
installed and authenticated (`gh auth login`); the script neither stores nor
accepts tokens. If verification is unavailable, ambiguous, incomplete, or fails,
the script stops before accessing the VM. There is no fallback.

Requirements: exactly one `push` run on `main` of the `.github/workflows/ci.yml`
workflow for the exact SHA, from the `origin` repository, completed with
`success`, with exactly one `Frontend checks` job and one `Backend checks` job
completed with `success`. The script still checks the branch, Git status,
alignment with `origin/main`, `git diff --check`, `manage.py check`, and migration
drift, and runs all VM-side steps (staged dependencies, frontend build, Django
checks, and read-only migration plan check, then backup, publication, restart,
and health checks).

```powershell
.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi
```

`-UseVerifiedGitHubCi -PreflightOnly` verifies CI without modifying the VM.

Supply the SSH key path with `-SshKeyPath` or, if that parameter is missing or
empty, with `POLYPBASE_SSH_KEY`. Without either setting,
`deploy/deploy_vm.ps1` stops with an error: it does not fall back to a personal
path. The key and its contents are never copied into the repository.

### Schema readiness and the two migration paths

Normal deployment is now **strictly read-only with respect to migrations**:
the `database migration readiness` step runs `migrate --check --noinput` on the
staged code, with the staged virtual environment and the live settings, as the
same `polypbase` account. It rejects any pending migration, regardless of its
contents, before the backup and before any live change. It never applies a
migration, and the release script no longer accepts migration approval
parameters.

A pending migration goes through one of two paths, both under the
`polypbase_migrator` OS account and the `box1902_migrator` PostgreSQL role,
never the web account:

- **Exceptional migrations**: a migration is exceptional only if it
  - deletes or rewrites existing rows;
  - drops a column or table;
  - changes PostgreSQL roles, grants or ownership;
  - is not compatible with the code running between migrate and deploy;
  - or holds long locks on large tables.

  These use `deploy/scripts/run_dedicated_migrations.sh` with an authenticated control
  bundle and a target snapshot installed by root outside the web checkout. It
  verifies the exact JSON plan, `COMMIT:SHA256` approval, and a new verified
  backup before applying migrations. Follow the
  [authenticated verification and recovery procedure](#reprise-par-migrateur-dédié).
  The dedicated approval plan is a deterministic JSON file; the text-based
  deployment `migrate-plan.txt` is not interchangeable with it.
- **Ordinary migrations**: everything else, for example a new nullable column, a
  new table. They use the
  [migration broker](#ordinary-migrations-with-the-migration-broker), two
  operator commands from the owner's PC.

The probe-assignment migration installs `btree_gist` in the trusted
`polypbase_extensions` schema using the migration role. Institution deletion
remains refused once probe assignment history exists.

A plan is exceptional as soon as one of its migrations meets one criterion. A
pull request that adds a migration states `Migration path: ordinary` or
`Migration path: exceptional` (see the
[PR template](../../.github/pull_request_template.md)). No operation, even a
custom or apparently additive one, receives implicit approval: the broker shows
the plan and the criteria and requires a typed confirmation, and the dedicated
migrator requires its hash approval.
A deployment with no pending migrations continues normally. A pending migration
stops the deployment with a non-zero exit code and
`pending migrations require the separately authorized dedicated migrator; nothing live was changed`.
The live checkout stays on the previous commit, and the live virtual
environment, static files, published frontend, and running service are
untouched, so no manual restore is needed. The migration must then go through
the broker or the dedicated runner after a new human review of the plan.

The runner retains `migrate-plan.txt` in the release directory for diagnosis.
Its contents may describe any Django operation: no keyword or text summary
changes the decision to block. Normal deployment never produces
`MIGRATION_REVIEW_APPROVED` and never runs `migrate`.

When code and schema are in an intermediate state, do not treat a failed
diagnostic using a field that has not yet been migrated as evidence of a data
anomaly. For the release above, the Phase 3B diagnostic using
`Organization.portable_id` cannot be used before `organizations.0002`; the
taxonomy migration retains its own duplicate precheck on historical models.
The dedicated migration procedure does not bypass that precheck.

### Ordinary migrations with the migration broker

The migration broker replaces the dedicated migrator's manual ceremony for
ordinary migrations. It keeps the same separation: the web account never gets
schema rights, Django runs as `polypbase_migrator`, and backups go through the
deployment backup broker. Exceptional migrations still use the
[dedicated migrator](#schema-readiness-and-the-two-migration-paths).

#### Operator flow

From PowerShell at the root of a local copy aligned with `origin/main`, with the
deploy SSH key:

```powershell
# 1. Migrate: plan, typed confirmation, backup, migrate, migrate --check.
.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi -Migration Apply
# 2. The normal deploy, which now finds nothing pending.
.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi
```

`-Migration Plan` runs the same checks and prints the plan, then stops: no
confirmation, no backup, no schema change. `-Migration` requires
`-UseVerifiedGitHubCi`, refuses `-PreflightOnly`, and never uploads or runs the
deploy runner, restarts a service, or publishes anything. Between steps 1 and 2
the running application keeps the previous code on the new schema, so only
apply ordinary migrations; the broker prints the exceptional criteria in its prompt.

`-Migration Apply` is interactive at exactly one point: after the plan is
printed, the broker waits for the typed confirmation. For that one remote
command `deploy_vm.ps1` runs plink without `-batch` and with `-t`, because plink
in batch mode never forwards stdin; the host key stays pinned with `-hostkey`
(a mismatch still aborts). Without `-batch`, plink can still prompt for a key
passphrase or a password, but the migration confirmation is a separate, later
step: it is typed at the `MIGRATION_CONFIRM` prompt in the same console, bound
to the exact commit and the plan just shown. `-Migration Plan` stays fully
non-interactive (`-batch`). If the console has no stdin, the broker receives
EOF and refuses the confirmation: nothing is backed up or applied.

Without the PowerShell client, the same broker runs over any SSH session as the
operator account:

```bash
sudo -n /usr/local/libexec/polypbase-migration-broker plan  <full-commit-sha>
sudo -n /usr/local/libexec/polypbase-migration-broker apply <full-commit-sha>
```

`deploy_vm.ps1` carries the mode because it already holds the commit,
`origin/main`, GitHub CI and SSH host-key checks; a separate script would
duplicate them. The option sits after the local preflight and returns before
the first deploy step, so a run without `-Migration` is unchanged.

#### What the broker does

`deploy/scripts/migration_broker.py`, installed by root as
`/usr/local/libexec/polypbase-migration-broker`, runs as root through a single
sudoers rule and accepts exactly `plan` or `apply` followed by a full lowercase
40-character SHA. It clears the environment, uses isolated system Python
(standard library only) and absolute tool paths, and never imports application
code as root. In one invocation it:

1. checks its own installation, `/etc/polypbase/migration-broker.json`, its state
   directory, that the uv cache directory
   `/var/cache/polypbase-migration-broker/uv` exists as `root:root 0700` (a
   missing or wrong directory is refused before any other work, with a message
   naming the path and the one-time install command), and that
   `polypbase_migrator` shares no UID or group with root or `polypbase`;
2. takes the [shared deploy lock](#shared-deploy-lock) without creating,
   truncating or following it, after checking that its directory is root-owned
   and not writable by the web account, then checks that the path still names
   the locked inode. It keeps the lock until it exits, so a deploy and a
   migration never overlap;
3. fetches `main` from the configured GitHub URL into its root-owned mirror and
   requires the commit to be exactly `origin/main`, the same rule as the deploy
   (an older commit, even on `main`, is refused: migrate and deploy the current
   `origin/main`);
4. requires the same GitHub CI evidence as `-UseVerifiedGitHubCi` (exactly one
   successful `push` run of `ci.yml` on `main` for that SHA, with successful
   `Frontend checks` and `Backend checks`), through the public GitHub API;
5. exports the commit with `git archive` from the mirror into
   `/var/lib/polypbase/migration-broker/releases/<timestamp>-<commit>/source` and
   installs its locked dependencies with a root-owned `uv`
   (`uv sync --frozen --no-build --no-editable`: hash-locked wheels only, no build
   code runs as root, no Python download);
6. as `polypbase_migrator`, checks with `psql -w` that peer authentication gives
   `session_user=box1902_migrator` and `current_user=box1902_owner`, and that
   neither role is a superuser;
7. as `polypbase_migrator`, prints `migrate --plan` and saves it as
   `migrate-plan.txt`, then requires `migrate --check` to agree with it. Nothing
   pending ends with `MIGRATION_NOTHING_PENDING`. When the plan is not empty it
   also runs, read-only, the schema-authority check of the
   [deployment backup broker](#deployment-backup-broker): the backup role must
   have `USAGE` on every non-system schema, so a missing grant is reported with
   the schema name and the one-time `GRANT`. `plan` mode ends with
   `MIGRATION_PLAN_OK`;
8. `apply` only: prints the exceptional criteria and waits up to 10 minutes for
   the operator to type exactly `apply <first 8 characters of the SHA>`. Any
   other answer, an empty line, or the timeout stops before the backup;
9. runs `/usr/local/libexec/polypbase-deployment-backup <sha>` as
   `polypbase_backup`, exactly as the deploy does, and requires its `BACKUP_OK`
   line for that commit. If it fails, nothing is migrated;
10. checks that the plan did not change, runs `migrate --noinput`, then
    `migrate --check`, then repeats the read-only backup-authority check, so a
    schema the plan just created that the backup cannot read is named, with its
    fix, before the operator is told to deploy; it then prints
    `MIGRATION_OK commit=... backup=... release=...`.

Django runs from the staged tree with the staged venv, `-E -s -B`, and an
environment holding only the database name, socket, port, role,
`PGOPTIONS=-c role=box1902_owner`, `PYTHON_DOTENV_DISABLED=1` and a random
per-run `DJANGO_SECRET_KEY` (migrations sign nothing; the value is never stored
and is not the web key). The staged tree has no `.env`; the broker refuses one.
No password exists anywhere: the connection is peer authentication on the local
socket.

Every child run as `polypbase_migrator` has a time limit: 60 seconds for the
`psql` identity check, 10 minutes for `migrate --plan` and `migrate --check`,
60 minutes for `migrate`. On expiry the broker kills the child's whole process
group and stops with `MIGRATION_ERROR`; `schema=unchanged` if `migrate` had not
started, `schema=unknown` if it had (PostgreSQL rolls back the interrupted
migration's transaction; earlier ones in the run stay applied).

The web checkout `/srv/polypbase/app`, its venv and its `.env` are never read or
executed, and the broker opens nothing under `/srv/polypbase`.

#### Output lines

| Line | Meaning |
|---|---|
| `MIGRATION_START mode=... commit=... release=...` | Lock held, release directory created |
| `CI_VERIFIED run=<id>` | GitHub CI evidence accepted |
| `MIGRATION_NOTHING_PENDING commit=...` | Nothing to apply; exit 0, nothing changed |
| `MIGRATION_PLAN_OK commit=... release=...` | `plan` mode finished; exit 0, nothing changed |
| `MIGRATION_CONFIRM type exactly "apply <short>" ...` | Waiting for the typed confirmation |
| `BACKUP_OK <path>` | Backup broker attestation |
| `MIGRATION_OK commit=... backup=... release=...` | Applied and `migrate --check` is clean |
| `MIGRATION_ERROR step=<step> schema=<state> message=...` | Stopped; exit 1 |
| `MIGRATION_BACKUP <path>` | The pre-migration backup of a stopped run |

`schema=unchanged` means the broker stopped before `migrate` started.
`schema=unknown` means `migrate` started: some migrations may be applied.
`schema=migrated` means every planned migration was applied, for example when a
run stops later, at the backup-authority check.

#### After a failure

Nothing is restored, reversed or faked automatically. With `schema=unchanged`,
fix the cause and rerun. With `schema=unknown`:

1. Do not deploy, do not run `migrate --fake`, and never edit code on the VM.
   The service still runs the previous commit.
2. Keep the release directory (`migration.log`, `migrate-plan.txt`) and note the
   `MIGRATION_BACKUP` path.
3. Diagnose read-only: `-Migration Plan` for the same commit shows what is still
   pending. Django runs each PostgreSQL migration in its own transaction, so the
   usual state is "earlier migrations applied, the failed one rolled back"; check
   it rather than assume it.
4. If the schema or data must go back to the backup, that restore is a separate,
   explicitly approved operation following [Completeness and restore](#completeness-and-restore):
   an authorized identity distinct from the backup account, roles, memberships
   and authentication rules verified first, owners and ACLs preserved,
   `--exit-on-error`, then the runtime privileges checked. The service stays
   on the previous commit until the restore is verified.

A stop at `step=backup authority` is not a schema failure. Every planned
migration was applied (`schema=migrated`) and the service still runs the previous
commit; the broker refused because the deployment backup role has no `USAGE` on a
schema the plan created (see [Deployment backup broker](#deployment-backup-broker)).
Grant it once as the cluster administrator, using the schema name in the message
(`GRANT USAGE ON SCHEMA <name> TO box1902_backup;`, double-quoting a name that is
not a plain lowercase identifier), then run the normal deploy. Nothing is restored
or rerun; the broker says so and never points at the restore steps.

#### After an interruption or a disconnect

An interruption — Ctrl-C forwarded by plink `-t`, SIGTERM, or an SSH disconnect
(SIGHUP) — behaves like a failure, never like a silent exit. The broker stops
the running child's whole process group (SIGTERM, a short grace, then SIGKILL)
and reaps it, and keeps the deploy lock until that child is dead, so a deploy
started right after cannot overlap the migration. If the interruption happened
during `migrate`, the broker then runs `migrate --check` read-only when possible
and ends with `MIGRATION_ERROR step=apply schema=<state> message=interrupted
...` plus the `MIGRATION_BACKUP` path, exit code 1. `schema=unknown` means the
check could not run or migrations are still pending; `schema=migrated` means
the check found nothing pending. Nothing is restored automatically. An
interruption before `migrate` starts (during the plan, the confirmation or the
backup) refuses at that step with `schema=unchanged` and still prints
`MIGRATION_BACKUP` when a backup was already taken; nothing was applied.

If the terminal died, the console may show nothing: the same lines are in the
release `migration.log`. So after an interruption or a disconnect: do not
deploy yet; read `MIGRATION_ERROR` / `MIGRATION_BACKUP` in the release
directory's `migration.log` (or in the console if it survived), then run
`-Migration Plan` for the same commit — read-only — to see what is still
pending, and follow the `schema=unknown` steps above.

Repeated Ctrl-C during the cleanup is ignored (further SIGINT/SIGTERM/SIGHUP
are only noted), so the child is always stopped and reaped before the deploy
lock is released. The backup is never interrupted: on Ctrl-C or a disconnect
during the backup step the broker waits for the backup broker to finish within
its one-hour timeout, then refuses before `migrate` and reports the backup path
(or the backup failure); if that timeout expires the backup is stopped and the
`MIGRATION_ERROR` says the dump may be incomplete.

#### Release directories and retention

`/var/lib/polypbase/migration-broker/releases/<timestamp>-<commit>/` keeps
`migration.log` (root, `0600`) and `migrate-plan.txt`. The staged `source`
directory, with its venv, is removed when the broker exits, whatever the result;
it can be rebuilt from the commit. The pre-migration backup is a normal
`pre-<commit>` archive in the backup broker's directory and follows its
[retention](#deployment-backup-retention), next to the one from the deploy that
follows.

Release directories are small and kept for the audit trail. Nothing prunes them
automatically; root prunes them by hand, when no broker run is active. List the
directories older than the chosen age (here 180 days), check the list, then
delete exactly those:

```bash
find /var/lib/polypbase/migration-broker/releases -mindepth 1 -maxdepth 1 \
    -type d -name '[0-9]*T[0-9]*Z-[0-9a-f]*' -mtime +180 -print
find /var/lib/polypbase/migration-broker/releases -mindepth 1 -maxdepth 1 \
    -type d -name '[0-9]*T[0-9]*Z-[0-9a-f]*' -mtime +180 -exec rm -rf -- {} +
```

Keep the directory of any run that ended with `MIGRATION_ERROR` until its
diagnosis is closed.

#### One-time root installation

Run by the owner as root on the VM, after this change is merged. Nothing here
runs a migration. Stop at the first unexpected result.

**Pre-check (read-only).**

```bash
sudo -V | head -n 1                       # 1.9.10 or later (sudoers regex arguments)
/usr/bin/python3 --version                 # must satisfy .python-version (3.13)
id polypbase_migrator; id polypbase; id polypbase_backup
getent passwd polypbase_migrator | cut -d: -f7   # expect /usr/sbin/nologin
passwd -S polypbase_migrator | cut -d' ' -f2      # expect L (locked)
grep -rn 'polypbase_migrator' /etc/sudoers /etc/sudoers.d/   # expect nothing
sudo -l -U polypbase | grep -E '\((ALL|root|polypbase_migrator)'   # expect nothing
stat -L -c '%U:%G %a %n' /usr/bin/git /usr/bin/tar /usr/bin/python3 /usr/bin/test \
    /usr/lib/postgresql/18/bin/psql /usr/local/bin/uv \
    /usr/local/libexec/polypbase-deployment-backup   # all root:root, no group/other write
stat -c '%U:%G %a %n' /var/lib/polypbase /etc/polypbase /var/lib/polypbase/deploy.lock
                                           # root:root 755, root:root 755, root:polypbase 660
grep -n 'box1902_migrator\|polypbase_migration' \
    /etc/postgresql/18/main/pg_hba.conf /etc/postgresql/18/main/pg_ident.conf
ls -l /etc/sudoers.d/
sudo -u postgres psql -p 5433 -XAtc "SELECT m.rolname, r.rolname, a.set_option, a.inherit_option, a.admin_option
  FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
  WHERE m.rolname = 'box1902_migrator'"     # expect box1902_migrator|box1902_owner|t|f|f
sudo -u postgres psql -p 5433 -XAtc "SELECT rolname, rolsuper FROM pg_roles
  WHERE rolname IN ('box1902_migrator', 'box1902_owner') ORDER BY rolname"
                                           # expect box1902_migrator|f and box1902_owner|f
sudo -u postgres psql -p 5433 -XAtc "SELECT line_number, database, user_name, auth_method, options
  FROM pg_hba_file_rules WHERE type = 'local'
  AND database && ARRAY['all', 'polypbase', 'sameuser', 'samerole']
  AND (user_name && ARRAY['all', 'box1902_migrator']
       OR EXISTS (SELECT 1 FROM unnest(user_name) u WHERE u LIKE '+%'))
  ORDER BY line_number"                    # every local rule that could match the migrator
curl -sS -o /dev/null -w '%{http_code}\n' https://api.github.com/   # expect 200
```

`polypbase_migrator` must be a locked system account with a `nologin` shell,
its own primary group and no group shared with `polypbase` or root, and no sudo
rule may let `polypbase` act as it (or as `ALL` or root). `box1902_migrator`
must be a non-superuser login whose only membership is the SET-only membership in
`box1902_owner` from the Box 1902 provisioning, and `box1902_owner` must not be a
superuser either. The shared deploy lock must already exist
([Shared deploy lock](#shared-deploy-lock)).

The `pg_hba_file_rules` query lists every `local` rule that could match
`box1902_migrator` on this database. The new peer line must be inserted **above
the first of them**: PostgreSQL uses the first matching line, so an earlier rule
with another method (`scram-sha-256`, `md5`, `password`, `trust`, `reject`) or a
`peer` rule without the map would take precedence. For a `+group` rule, check
whether `box1902_migrator` is a member; if unsure, insert above it.

**Installation.**

1. Fetch the reviewed commit as root into a private directory, never from the web
   checkout:

   ```bash
   install -d -o root -g root -m 0700 /root/polypbase-broker-install
   git -c core.hooksPath=/dev/null clone --quiet --no-checkout \
       https://github.com/OWNER/REPOSITORY.git /root/polypbase-broker-install/src
   git -C /root/polypbase-broker-install/src -c core.hooksPath=/dev/null \
       checkout --quiet --detach <reviewed-commit-sha>
   cd /root/polypbase-broker-install/src
   ```

2. If `/usr/local/bin/uv` is missing, install the official `uv` release binary,
   verified against its published SHA-256, as `root:root 0755`. Never use the
   web account's `uv`.
3. Install the broker, its directories and its configuration. When upgrading an
   existing installation, keep the currently installed broker first so the
   rollback can restore it (first installation: the file does not exist yet and
   the copy is skipped):

   ```bash
   if [ -f /usr/local/libexec/polypbase-migration-broker ]; then
       cp -a /usr/local/libexec/polypbase-migration-broker \
           /root/polypbase-broker-install/polypbase-migration-broker.before
   fi
   install -o root -g root -m 0755 deploy/scripts/migration_broker.py \
       /usr/local/libexec/polypbase-migration-broker
   install -d -o root -g root -m 0755 /var/lib/polypbase/migration-broker
   install -d -o root -g root -m 0700 /var/cache/polypbase-migration-broker
   install -d -o root -g root -m 0700 /var/cache/polypbase-migration-broker/uv
   install -o root -g root -m 0644 deploy/migration-broker/migration-broker.json.example \
       /etc/polypbase/migration-broker.json
   editor /etc/polypbase/migration-broker.json   # set OWNER/REPOSITORY, check uv and database
   ```

   The file holds no secret. `HOST` must be the socket directory: the broker
   refuses a TCP host, which would need a password.

   **Upgrading an installation from before this change:** if
   `/var/cache/polypbase-migration-broker` already exists without the `uv`
   subdirectory, create it once as root (the broker refuses to run until it
   exists, and names this command in its error):

   ```bash
   install -d -o root -g root -m 0700 /var/cache/polypbase-migration-broker/uv
   ```
4. Install the sudoers rule for the SSH account that runs `deploy_vm.ps1`:

   ```bash
   sed 's/^OPERATOR /<ssh-account> /' deploy/migration-broker/sudoers \
       > /root/polypbase-broker-install/sudoers
   visudo -cf /root/polypbase-broker-install/sudoers
   install -o root -g root -m 0440 /root/polypbase-broker-install/sudoers \
       /etc/sudoers.d/polypbase-migration-broker
   visudo -c
   ```

5. With the cluster administrator's approval, add the line from
   `deploy/migration-broker/pg_hba.conf` to `/etc/postgresql/18/main/pg_hba.conf`
   **above every rule the pre-check listed**, and the line from
   `deploy/migration-broker/pg_ident.conf` to
   `/etc/postgresql/18/main/pg_ident.conf`. Keep a copy of both files first,
   then reload (no restart):

   ```bash
   cp -p /etc/postgresql/18/main/pg_hba.conf /root/polypbase-broker-install/pg_hba.conf.before
   cp -p /etc/postgresql/18/main/pg_ident.conf /root/polypbase-broker-install/pg_ident.conf.before
   editor /etc/postgresql/18/main/pg_hba.conf /etc/postgresql/18/main/pg_ident.conf
   pg_ctlcluster 18 main reload
   ```

   The `pg_hba.conf` database field (`polypbase` in the shipped line) must equal
   `NAME` in `/etc/polypbase/migration-broker.json`; change both together if the
   database is renamed. No grant or role change is needed: the broker uses the
   privileges `box1902_migrator` already has. Never map `polypbase` or root to it.

**Verification.**

```bash
sudo -l -U <ssh-account> | grep polypbase-migration-broker   # exactly the rule above
cd / && sudo -u polypbase_migrator env -i PGOPTIONS='-c role=box1902_owner' \
    /usr/lib/postgresql/18/bin/psql -X -w -h /var/run/postgresql -p 5433 \
    -U box1902_migrator -d polypbase -Atc 'SELECT session_user, current_user'
                                   # expect box1902_migrator|box1902_owner, no prompt
cd / && sudo -u polypbase /usr/lib/postgresql/18/bin/psql -X -w -h /var/run/postgresql \
    -p 5433 -U box1902_migrator -d polypbase -c 'SELECT 1'
                                   # MANDATORY: must fail, the web account is not mapped
sudo -u postgres psql -p 5433 -XAtc "SELECT line_number, database, user_name, auth_method, options
  FROM pg_hba_file_rules WHERE type = 'local'
  AND database && ARRAY['all', 'polypbase', 'sameuser', 'samerole']
  AND (user_name && ARRAY['all', 'box1902_migrator']
       OR EXISTS (SELECT 1 FROM unnest(user_name) u WHERE u LIKE '+%'))
  ORDER BY line_number" | head -n 1
                # expect the new line: {polypbase}|{box1902_migrator}|peer|{map=polypbase_migration}
```

Do not continue if the `polypbase` connection succeeds or if the first matching
rule is not the new peer line: undo with the rollback below.

Then, from the owner's PC, `.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi -Migration Plan`
must end with `MIGRATION_NOTHING_PENDING` or `MIGRATION_PLAN_OK`. Keep the
`.before` copies until the first real migration has succeeded, then remove
`/root/polypbase-broker-install`.

**Rollback to the current state.** The backup broker, the deploy and the
dedicated migrator do not depend on any of this, so removal is safe at any point
when no broker run is active:

```bash
rm -f /etc/sudoers.d/polypbase-migration-broker && visudo -c
cp -p /root/polypbase-broker-install/pg_hba.conf.before /etc/postgresql/18/main/pg_hba.conf
cp -p /root/polypbase-broker-install/pg_ident.conf.before /etc/postgresql/18/main/pg_ident.conf
pg_ctlcluster 18 main reload
# Restore the previously installed broker when the installation kept a copy;
# otherwise (first installation) remove it:
if [ -f /root/polypbase-broker-install/polypbase-migration-broker.before ]; then
    install -o root -g root -m 0755 \
        /root/polypbase-broker-install/polypbase-migration-broker.before \
        /usr/local/libexec/polypbase-migration-broker
else
    rm -f /usr/local/libexec/polypbase-migration-broker
fi
rm -f /etc/polypbase/migration-broker.json
rm -rf /var/cache/polypbase-migration-broker
```

If the copies are gone, delete only the two added lines instead. Keep
`/var/lib/polypbase/migration-broker/releases` if a run happened: it is the audit
trail. Keep `/var/lib/polypbase/deploy.lock`: the deploy uses it.

#### Security impact

- New root entry point: one sudoers rule, two modes, a full SHA, no `SETENV`.
  The operator account already deploys; it gains no shell, interpreter or
  database access.
- Root runs only the broker (standard library), `git`, `tar` and `uv` on a
  root-owned tree; it never runs application code or build backends.
- `polypbase_migrator` gains a passwordless local route to `box1902_migrator`
  only; the existing authentication of that role is unchanged. The web account
  gains nothing.
- The backup broker is unchanged and called exactly as the deploy calls it. The
  backup-authority check adds no privilege: it is a read-only `psql` query run as
  the migrator, and the broker grants nothing.

#### Planned weekday history (`cultures.0027`)

The code running before the deploy changes `Box.planned_weekday` without
writing the dated history that weekly planning now reads. There is no writer
pause, so:

- Run the migration and the deploy back to back, outside laboratory hours.
- Make no planned-day change between them (single, bulk, or transplant).
- After the deploy, run `check_data_health`: `planned_weekday_history_mismatch`
  must be `0`. A non-zero count lists box ids only; find the time of each
  change in its `box_planned_weekday_updated` audit entry. Nothing is repaired
  automatically.
- A zero count does not prove that no change was lost: if old code set Monday
  to Friday and new code then set Friday to Thursday, the box and its history
  both say Thursday, but the first change has no history row. So also review
  the audit between the migration and the end of the deploy. Note both times
  from your terminal (the `MIGRATION_START` line and the end of the deploy),
  then run this read-only query:

  ```bash
  sudo -u polypbase /srv/polypbase/app/.venv/bin/python /srv/polypbase/app/backend/manage.py shell -c '
  from apps.audit.models import AuditLog
  start, end = "2026-12-08T07:00:00+01:00", "2026-12-08T07:30:00+01:00"  # edit both
  window = AuditLog.objects.filter(created_at__gte=start, created_at__lte=end).order_by("created_at")
  for a in window.filter(metadata__event="box_planned_weekday_updated"):
      print("weekday", a.created_at.isoformat(), a.metadata["box_id"], a.metadata["modifications"]["planned_weekday"])
  for a in window.filter(action=AuditLog.Action.SUBCULTURE):
      print("transplant", a.created_at.isoformat(), a.metadata["child_box_ids"])
  '
  ```

  A transplant child's inherited day emits no `box_planned_weekday_updated`
  event, so the second loop lists the children of every transplant in the
  window. Each printed line is a change that the old code may have written
  without history. Review it by hand; nothing is repaired automatically. The
  same entries are visible in the Django admin under Audit logs: search
  `Box planned weekday updated`, or filter Action `Subculture`, and narrow the
  date with the date hierarchy.

Locks and duration: the migration runs in one transaction. It creates the
empty table, backfills one row per box with a planned weekday in keyset batches
of 1,000 (bounded memory), then Django adds the foreign key to `cultures_box`
at the end of the migration. Validating that key takes a `SHARE ROW EXCLUSIVE`
lock on `cultures_box` until commit: box writes wait, reads continue. The
backfill inserts and the key validation scale with the number of boxes that
have a planned weekday; nothing scales with measurements or audit rows.

#### Per-institution code namespaces (`taxonomy.0019` and `cultures.0039`)

These two migrations rewrite the code-uniqueness constraints on
`taxonomy_strain`, `cultures_box`, `cultures_boxlocalidalias`,
`cultures_boxcodenamespace`, and `cultures_identificationtag`, add
`organization_id` to the three child tables, and update the Local ID trigger
functions (and `public.box_1902_apply_v2` if still present). Because the tables
are small and the release changes schemas that live writers depend on, apply
them through the exceptional migration procedure with the application stopped:

- Stop the Polypbase web service before running the migrations and keep it
  stopped until the new release is deployed (no live writers on the schema
  change).
- Use the dedicated-migrator exceptional procedure with a verified pre-migration
  backup and reviewed commit/plan, rather than running against live traffic.
- **Atomicity and restartability:** both `taxonomy.0019` and `cultures.0039`
  run fully atomically inside one database transaction each (everything or
  nothing; no `CONCURRENTLY` DDL outside transactions). Any failure mid-migration
  rolls back all schema changes, backfills, trigger updates, and
  `django_migrations` rows so the migration can be fixed and rerun cleanly.
- **Expected locks and timeout:** both migrations set
  `SET LOCAL lock_timeout = '2s'` at the start of the transaction (forward and
  reverse). On PostgreSQL, `taxonomy.0019` takes a `SHARE` lock for the two
  partial unique indexes and an `ACCESS EXCLUSIVE` lock on `taxonomy_strain` to
  drop `unique_strain_per_species`; `cultures.0039` takes `ACCESS EXCLUSIVE`
  locks on `cultures_box`, `cultures_boxlocalidalias`,
  `cultures_boxcodenamespace`, and `cultures_identificationtag` for the column,
  `NOT NULL`, foreign-key, and unique-constraint changes, plus brief function
  catalog locks for the three Local ID trigger functions (and
  `public.box_1902_apply_v2` when present). With the application stopped and
  small tables, lock hold time is sub-second; if an unexpected session holds a
  lock on any of those tables, `lock_timeout` aborts the transaction within 2 s
  with nothing changed.
- **Rollback safety:** reversing either migration is refused with
  `IrreversibleError` if two institutions share a code, and otherwise runs
  atomically with the same `SET LOCAL lock_timeout = '2s'`. For `cultures.0039`
  a shared code is any code claimed by two institutions, whatever the kind of
  claim: a current Local ID (`Box.global_code`), a previous code
  (`Box.previous_global_code`), or a Local ID alias (`BoxLocalIdAlias.code`),
  compared exactly as the pre-0039 global resolver does. Several claims inside
  one institution are allowed. The check runs before any reverse change. Such a
  claim could already exist before 0039 (the old resolver left it unresolved):
  on that database, 0039 cannot be reversed until the claim is resolved. `cultures.0039`
  depends on the protected `cultures.0038_reconstructed_movements`, which sits
  above the protected `cultures.0037_box_donation_proposal_steps`: unapply
  `cultures.0039` alone first, then 0038 alone and 0037 alone, each under its
  own guard. The reverse
  also recreates the `varchar_pattern_ops` (`_like`) indexes the forward drops.
- **`public.box_1902_apply_v2`:** when the function is installed, `cultures.0039`
  changes only its two namespace statements, in both directions. It accepts
  only the exact expected source, identified by SHA-256, and refuses any other
  source with a clear error, leaving it unchanged and rolling back the
  migration. The statement is rebuilt from `pg_get_functiondef`, so the owner,
  privileges, `SECURITY DEFINER`, settings and comment are kept. Replacing it
  requires `current_user` to act as its owner: run migrations with the
  documented `SET ROLE box1902_owner`. The SET-only membership of
  `box1902_migrator` is not enough on its own. When the function is absent
  (retired), both directions do nothing.

#### After a failure of the per-institution code namespace migrations

The [dedicated runner](#recovery-with-the-dedicated-migrator) only goes
forward: it refuses any backwards plan (`backwards migration refused`) and never
reverses, fakes or restores anything. Rolling back `cultures.0039` or
`taxonomy.0019` is not a recovery step. It needs its own approved procedure:
a reviewed plan, a new verified backup, explicit authorization, and the reverse
guards described above. Do not change the runner, run `migrate` as another
account, or use `--fake` to get out of a failure.

The web service stays stopped in every state below, until an authorized
continuation (the remaining forward plan and then the normal deploy) has
finished.

Before approving the plan, check that it lists only
`taxonomy.0019_per_institution_strain_code_namespace` and
`cultures.0039_per_institution_code_namespaces`. Apply any other pending
migration first through its own path. These two migrations add no model, so the
Django post-migrate step that runs before `MIGRATION_COMPLETE` has no content
type or permission to create for them (see the third state).

Each migration runs in its own transaction, so a failure leaves the failed
migration fully rolled back and the earlier ones in the plan applied. Find out
which state you are in before doing anything else, using read-only commands
only. Keep the runner output and the `MIGRATION_BACKUP_OK` file name if one was
printed.

The runner prints only a generic `MIGRATION_ERROR` and hides the error text.
Only an error raised by PostgreSQL itself appears in the PostgreSQL server log,
at the time of the failure: a lock timeout (`canceling statement due to lock
timeout`), a permission error, or a constraint violation. The checks of the two
migrations are raised in Python and leave no explaining error in that log:

- the `box_1902_apply_v2` checks (unexpected source, statement not found
  exactly once, role that cannot act as the owner, mismatch after the update);
- the duplicate prechecks before each new unique constraint (`taxonomy.0019`
  owned and unowned strains; `cultures.0039` Local IDs, aliases, namespaces and
  identification tags);
- an ambiguous `BoxCodeNamespace` attribution and the backfill checks for an
  empty `organization_id`;
- the check that each migration runs inside a transaction.

If the generic error has no matching database error in the log, stop: do not
retry. Ask for a read-only Box 1902 review of `public.box_1902_apply_v2` (its
source hash, owner and privileges against the reviewed values) and a read-only
review of the duplicate and attribution checks on the data. Retry only after
that review has identified and fixed the cause.

```bash
# Which of the two migrations are recorded (0, 1 or 2 rows).
sudo -u postgres env PGOPTIONS='-c default_transaction_read_only=on' \
    psql -p 5433 -d polypbase -XAtc "SELECT app, name, applied FROM django_migrations
  WHERE (app, name) IN (('taxonomy', '0019_per_institution_strain_code_namespace'),
                        ('cultures', '0039_per_institution_code_namespaces'))
  ORDER BY applied"
# Schema markers: six new names (two strain, four cultures) exist only after
# the forward migrations; unique_strain_per_species and cultures_box_global_code_key
# exist only before them. Each is a constraint or index name, so it is a pg_class row.
sudo -u postgres env PGOPTIONS='-c default_transaction_read_only=on' \
    psql -p 5433 -d polypbase -XAtc "SELECT relname FROM pg_class WHERE relname IN (
  'unique_owned_strain_per_organization_species_code', 'unique_unowned_strain_per_species',
  'unique_strain_per_species', 'unique_box_global_code_per_organization',
  'unique_box_local_id_alias_per_organization', 'unique_box_code_namespace_per_organization',
  'unique_identification_tag_code_per_organization', 'cultures_box_global_code_key')
  ORDER BY relname"
# Sessions that could hold a lock on the migrated tables (no query text).
sudo -u postgres env PGOPTIONS='-c default_transaction_read_only=on' \
    psql -p 5433 -d polypbase -XAtc "SELECT pid, usename, application_name, state, backend_start
  FROM pg_stat_activity WHERE datname = 'polypbase' AND pid <> pg_backend_pid()"
```

Expected marker results:

| Recorded in `django_migrations` | Exact `pg_class` result |
|---|---|
| Neither | `cultures_box_global_code_key`, `unique_strain_per_species` |
| `cultures.0039` only | `unique_box_code_namespace_per_organization`, `unique_box_global_code_per_organization`, `unique_box_local_id_alias_per_organization`, `unique_identification_tag_code_per_organization`, `unique_strain_per_species` |
| `taxonomy.0019` only | `cultures_box_global_code_key`, `unique_owned_strain_per_organization_species_code`, `unique_unowned_strain_per_species` |
| Both | the six new names only: `unique_box_code_namespace_per_organization`, `unique_box_global_code_per_organization`, `unique_box_local_id_alias_per_organization`, `unique_identification_tag_code_per_organization`, `unique_owned_strain_per_organization_species_code`, `unique_unowned_strain_per_species` |

The runner applies the plan in the order of the approved JSON plan. For this
release Django plans `cultures.0039` before `taxonomy.0019`, so the only
partial state it can leave is `cultures.0039` only; check the order in the
approved plan rather than assume it.

A recorded migration must match its markers. Any other result, such as a row in
`django_migrations` without its markers, or markers without the row, is not one
of the states below: stop and ask for a review. A restore from the backup is then a separate,
explicitly approved operation (see [Completeness and restore](#completeness-and-restore)).

1. **No migration applied.** Neither row is recorded, and the marker query
   returns the two old names only. Nothing changed in the schema.
   Check: the cause in the server log, and that no other session is connected
   (the web service must be stopped). Without a matching database error, stop
   for the read-only reviews described above; never edit
   `box_1902_apply_v2` or the data to make a check pass. Next: fix the cause,
   then capture a new plan with `--plan` into a new file. If its SHA-256 equals
   the approved plan, the existing `COMMIT:SHA256` approval still applies, but
   the retry needs a new explicit authorization; otherwise the new plan needs a
   new review and approval. `--apply` takes and verifies a new backup itself
   before any change.
2. **Some applied.** One row is recorded and the marker query returns exactly
   the matching partial result in the table above. The schema is consistent, but the
   application is not usable: keep the web service stopped. The approved plan no
   longer matches, so `--apply` refuses it. Check: the cause of the failed
   migration in the server log, or the read-only reviews when the log has no
   matching database error, as in the first state. Next: capture a new plan
   with `--plan`, which lists only the remaining migration, have it reviewed and
   approved (`COMMIT:SHA256`), and get explicit authorization. `--apply` takes a
   new verified backup, which now includes the applied migration, before
   continuing. Never go back to the previous commit's code with this schema.
3. **All applied, `MIGRATION_COMPLETE` missing.** Both rows are recorded and the
   marker query returns the six new names only. `--plan` prints
   `MIGRATION_NO_PENDING`, and `--apply` refuses an empty plan. The failure came
   after the migrations: the identity or checkout check, the pending-plan
   recheck, or the post-migrate step. Check: the runner's last
   `MIGRATION_ERROR` line. A `database identity mismatch`, `migration connection
   changed` or `checkout commit changed` error is a security stop: do not
   continue, investigate who changed the connection or the checkout, and ask for
   a review. Otherwise, because the plan contained only these two migrations,
   the post-migrate step had nothing to create. Next: with explicit
   authorization, resume the normal deploy for the same commit. Its
   `migrate --check` finds nothing pending, it takes its own backup, then starts
   the service. If the plan contained other migrations that create models, their
   content types and permissions may be missing, and neither the runner nor the
   broker can complete that step on an empty plan: stop and ask for a review.

### Box 1902 PostgreSQL setup and resuming a prepared release

Installing `measurements.0018_box_1902_preservation` is separate from application
deployment. The `polypbase` account must never run a migration and receives no
protected owner privileges. The SQL from
`deploy/scripts/box_1902_privileges.py provision` is only emitted for review:
running it requires separate authorization from the cluster admin and a new
verified backup. It rejects any collision, reuse, or partial reprovisioning.
After running it, verify the roles, database, owners, ACLs, and absence of
CREATE/TEMP for `polypbase` in read-only mode. Do not continue if any check fails.

The migration connection must then be authenticated independently of
`polypbase` (password or certificate managed outside the repository, never a
secret in the command or Git). The actual PostgreSQL role must be
`box1902_migrator`, with only its SET-only membership in `box1902_owner`.
`PGOPTIONS` explicitly requests `SET ROLE box1902_owner`; the runner verifies
`session_user=box1902_migrator`, `current_user=box1902_owner`,
`session_replication_role=origin`, and the recording of 0018 before and after
migration. The current local peer authentication for `polypbase` does not meet
this contract and must not be bypassed with a superuser, `SET SESSION AUTHORIZATION`,
or a permissive change.

**Do not run a runner from checkout `8504f52`**, where it does not exist, or
transfer an untracked file. Export the controls from a full Git commit that has
already been integrated and independently reviewed, then verify their
fingerprints according to the [recovery procedure](#reprise-par-migrateur-dédié).
That procedure leaves the application checkout intact and distinguishes the
control commit from the commit to migrate. The migration and backup OS
identities and their secrets are separate from the web service; the old
`sudo -u polypbase` example does not provide this isolation and must not be used.

The required result is `MIGRATION_COMPLETE`. Any other output, identity
mismatch, plan difference, or error stops the procedure. This script does not
provision roles, perform restores, or modify Git. An error leaves the database
and release in an intermediate state for read-only diagnosis; no migration is
reversed automatically.

After independently checking `django_migrations`, resume deployment for the same
commit. Deployment stages that commit again, checks the plan with `migrate --check`
without running DDL as `polypbase`, takes a new backup, then fast-forwards,
publishes the frontend, restarts the service, and runs health checks. If the
check still finds a pending migration, stop and go back to
the dedicated runner; never grant an additional privilege to the runtime role.
Future exceptional migrations follow the same separation and require a new
human review of the exact commit and exact JSON plan. Ordinary migrations use the
[migration broker](#ordinary-migrations-with-the-migration-broker) instead. A partially
prepared release can resume only if the checkout is clean, the target commit is
exact, the previous backup and log are retained, and the plan and identity
checks pass.

Isolated local tests, with no VM or database:

```powershell
python -m unittest discover -s deploy/tests -v
```

These tests exercise the actual Bash functions and checks, and the PowerShell
blocks with a mock transport. `test_deploy_release_flow.py` also runs the whole
release runner against a local Git fixture with fake `uv`, `npm`, Python,
`sudo`, `flock`, and `df`: a pending migration, a failed staged check, or an
ignored `frontend/.env*` file must
leave the live checkout and frontend unchanged and take no backup. Shellcheck
runs on the runner when it is installed. Bash is required; on
Windows, PowerShell 5.1 and PowerShell 7 are checked if available. Missing
interpreters are reported as skipped tests.

## Stopping and resuming after a failure

The official procedure remains `deploy/deploy_vm.ps1` and its version-controlled
runner, `deploy/scripts/deploy_release.sh`, described above. Do not reconstruct a
manual sequence of pull, build, migration, and restart: it would bypass the
commit, backup, migration plan, and health safeguards.

At the first failure, stop and retain the log, the commit reached, the migration
plan, and backup references without exposing secrets. Diagnose the failed step
and intermediate state in read-only mode before proposing to resume. Resuming
through the guarded procedure requires new explicit authorization; do not relax
any protection to make it pass. This document provides no alternative
emergency procedure. A restore, rollback, or intervention outside deployment
requires its own reviewed procedure and explicit approval. Never edit code
directly in the production checkout.

The repository template `deploy/nginx/polypbase.conf` is the source of truth
for the full Nginx configuration, HTTPS included. Apply it on the VM with the
procedure in [HTTPS](#https); never edit the live files directly from the
checkout, and validate with `nginx -t` before every reload.

## DNS status

Status verified on August 24, 2026:

- `polypbase.org` has an A record pointing to `217.71.122.88`;
- `www.polypbase.org` works over HTTPS and reaches the same application.

The expected configuration remains:

| Name | Type | Value | Recommended TTL |
|---|---|---|---|
| `@` | `A` | `217.71.122.88` | 300 |
| `www` | `CNAME` | `polypbase.org.` | 300 |

Then check propagation:

```bash
getent ahostsv4 polypbase.org
getent ahostsv4 www.polypbase.org
```

Both names must continue to resolve to the VM's IPv4 address.

## HTTPS

The certificate is a Let's Encrypt certificate for `polypbase.org` and
`www.polypbase.org`, managed by Certbot, and HTTP redirects to HTTPS. On the VM
(checked read-only on November 30, 2026), the only active site file is
`/etc/nginx/sites-available/polypbase`, symlinked from
`/etc/nginx/sites-enabled/polypbase`; nginx is version 1.26.3; the 443 block
includes `/etc/letsencrypt/options-ssl-nginx.conf` and sets
`ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem`.

The repository template `deploy/nginx/polypbase.conf` is the source of truth
for that file: its 443 block matches the live one directive for directive,
plus the Host guard (`return 444` for any other host), and the template adds a
`default_server` on 443 that rejects unknown SNI names at the TLS handshake
(`ssl_reject_handshake on;`, nginx >= 1.19.4) and closes any other request on
that socket without a response (`return 444;`), plus a `default_server` on 80
that returns 444. Applying the template therefore changes nothing on the site
except those guards.

### Applying the template on the VM

Run these steps on the VM, from the production checkout
(`/srv/polypbase/app`, branch `main`):

1. Back up the active site file (the `sites-enabled` symlink stays in place):

   ```bash
   sudo cp -a /etc/nginx/sites-available/polypbase "/etc/nginx/sites-available/polypbase.backup-$(date +%Y%m%d-%H%M%S)"
   ```

2. Compare the backup with the template before overwriting anything:

   ```bash
   sudo diff /etc/nginx/sites-available/polypbase.backup-<timestamp> /srv/polypbase/app/deploy/nginx/polypbase.conf
   ```

   Review every difference by hand. Expected differences include the Host guard,
   the two default servers, and the gzip directives for proxied JSON; anything
   else must be understood before proceeding. `gzip_proxied any` allows gzip for
   proxied requests; it does not exclude `no-store` or `private` responses. PR
   #151's BREACH review found no API JSON response combining a secret with
   reflected input. Any such response added later must not be compressed.

3. Overwrite that same file with the template:

   ```bash
   sudo install -m 0644 /srv/polypbase/app/deploy/nginx/polypbase.conf /etc/nginx/sites-available/polypbase
   ```

4. Validate, then reload:

   ```bash
   sudo nginx -t
   sudo systemctl reload nginx
   ```

5. Verify:

   ```bash
   # The real site answers on both names.
   curl -sk -o /dev/null -w '%{http_code}\n' https://polypbase.org/
   curl -sk -o /dev/null -w '%{http_code}\n' https://www.polypbase.org/
   # Expected: 200 and 200

   # Public JSON health response is compressed when requested.
   curl -sk -D - -o /dev/null -H 'Accept-Encoding: gzip' https://polypbase.org/api/health/ | grep -i '^Content-Encoding: gzip'
   # Expected: Content-Encoding: gzip
   ```

   Then, in a browser signed in to the production site, open the Overview and
   inspect `/api/overview/active-boxes/` in the Network tab. Confirm the response
   has `Content-Encoding: gzip` and that its transferred size is far below its
   full (uncompressed) size. Do not enter or alter scientific data for this
   check.

   After reload, hard-refresh any page; a `/assets/*.js` file shows
   `Content-Encoding: gzip` and a transferred size well below its size.

   ```bash
   # HTTP still redirects to HTTPS.
   curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://polypbase.org/
   # Expected: 301 https://polypbase.org/

   # Unknown Host with valid SNI, forced to HTTP/1.1 so the override stays a
   # real Host header: nginx routes each request by its Host header (the SNI
   # name only selects the certificate), so an unknown Host matches no
   # server_name and lands in the default_server on 443, which closes the
   # connection; curl reports 000.
   curl -sk --http1.1 --resolve polypbase.org:443:127.0.0.1 -o /dev/null -w '%{http_code}\n' -H 'Host: evil.example' https://polypbase.org/
   # Expected: 000

   # No SNI (bare IP): the handshake itself is rejected, curl reports 000.
   curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1/
   # Expected: 000

   # Certbot renewal still works with the nginx authenticator.
   sudo certbot renew --dry-run
   # Expected: success
   ```

6. Rollback: copy the backup back over that one file, validate, reload:

   ```bash
   sudo cp -a /etc/nginx/sites-available/polypbase.backup-<timestamp> /etc/nginx/sites-available/polypbase
   sudo nginx -t
   sudo systemctl reload nginx
   ```

### Certbot renewals

Renewal relies on the Certbot nginx authenticator with the nginx installer
(`authenticator = nginx`, `installer = nginx`, checked on the VM on November
30, 2026): no webroot location is needed or present in the template. `certbot
renew` replaces the certificate files under
`/etc/letsencrypt/live/polypbase.org/` and reloads nginx through the installer;
it does not replace the server block. The template points `ssl_certificate`
and `ssl_certificate_key` at the `live/` paths and includes
`/etc/letsencrypt/options-ssl-nginx.conf`, so renewals keep working without
configuration changes. Run `sudo certbot renew --dry-run` as part of the
verification above.

The remaining operational checks are:

```bash
systemctl status certbot.timer --no-pager
certbot certificates
certbot renew --dry-run
```

Recheck sign-in, APIs, QR codes, and scanning after any significant change to
Nginx or the HTTPS settings.

## Remaining open items

1. done on 2026-12-03: the SMTP settings are configured (see
   [Django configuration](#django-configuration)) and error emails were
   received that day;
2. regularly copy backups to storage outside the VM;
3. incorporate domain corrections from the anomaly files later, once the two
   domain reviewers have responded.

The uncorrected anomaly files do not block going live: the production database
preserves the historical import exactly as performed. Future corrections must
be handled as a separate domain operation, with documentation and a backup.

## Final checks

After DNS and HTTPS are enabled:

- `https://polypbase.org` opens the frontend without a warning
- HTTP redirects to HTTPS
- an internal frontend route reloads without a 404 error
- sign-in and sign-out work
- the API and administration interface are served through Nginx
- the administration interface's static files are present
- a QR code opens the correct record on a phone
- the scanner receives camera permission
- an existing reading from the authorized organization is viewed in read-only
  mode, checking values (including zero and missing values), the date, and the
  author, without creating, changing, or deleting scientific data
- an automatic backup is created and a test restore is validated only in a
  separate, isolated, and explicitly authorized environment

The production smoke test uses only existing data that the operator is authorized
to view. Any exceptional write to scientific data is outside both this smoke
test and the deployment approval: it requires a separate decision, explicit
authorization immediately before the operation, and a reviewed procedure covering
scope, audit, verification, and what happens to the data afterward. No test
write followed by deletion is authorized here.

### Completeness and restore

The release check uses the version-controlled PG18 clients, an inventory of objects outside system schemas, and a custom-format dump from the same exported snapshot. Missing privileges, active RLS, an unsupported object, or incomplete table-of-contents coverage cause the backup to fail. Owners and ACLs are preserved. `BACKUP_OK` is not a restore test and does not guarantee a transactional snapshot of sequence values.

A restore is a separate operation, using an authorized identity distinct from the backup account. Verify or recreate roles, memberships, and authentication rules beforehand: they are not part of a database dump. Preserve owners and ACLs (no `--no-owner` or `--no-acl`), stop at the first error (`--exit-on-error`), and verify both the expected privileges and the operations denied to the runtime role. See the [detailed contract and limits of the PG18 evidence](../archive/sources-fusion/database-backup-completeness.md).

<a name="reprise-par-migrateur-dédié"></a>

### Recovery with the dedicated migrator

For exceptional migrations only; ordinary ones use the
[migration broker](#ordinary-migrations-with-the-migration-broker). Export the
controls from a commit that uses the [shared deploy lock](#shared-deploy-lock),
and give `polypbase_migrator` read access to it (ACL above); an older runner
would lock the former path and could overlap a deploy.

1. Identify the full target commit and the commit containing the reviewed controls; verify their fingerprints. Prepare a control bundle and target snapshot installed by root outside the web checkout. The broker's identity remains separate from the migrator's.
2. Capture the dedicated JSON plan and establish it for the exact identity, database, and snapshot. Have the plan and `COMMIT:SHA256` approval reviewed before any execution; an approximate plan or a text release plan is not equivalent.
3. Run only after authorization and verification of a new backup. Stop if the plan differs, a check is invalid, or `MIGRATION_COMPLETE` is absent. Keep the logs and do not weaken protections to resume.
4. After independently checking the schema, resume a normal release for the same commit. It only checks that the plan is empty. The [original runbook](../archive/sources-fusion/dedicated-migration-recovery.md) details the evidence and commands for Box 1902. Adapt the targets to the plan actually approved, without replaying the historical provisioning.

<a name="exploitation-des-sondes-iminilide"></a>

## iMinilide probe operations

Collection uses the version-controlled units `deploy/systemd/polypbase-iminilide.{service,timer}`. Their presence does not prove installation or connectivity. Commissioning, linking channels, replacement, and enabling the timer require separate authorization; check schema readiness first.

- Set credentials only in the dedicated service environment (`/etc/polypbase/iminilide.env`, root access), never in the repository, chat, or the application's environment file. Do not overwrite an already provisioned file.
- `link_iminilide_probe --list` identifies the zones of the explicitly selected institution. Linking uses the approved zone, serial number, and channel. Do not move a probe that already has raw or condensed points to another zone: use replacement, which preserves the historical assignment. If needed, set the reference sampling interval with `set_probe_sampling_interval`.
- Review the log of the first `collect_iminilide` run, channel counters, and failures before enabling the timer. The timer is configured to run every ten minutes; that is not the sampling interval. QA checks use mock responses without querying the cloud. Collection is disabled in demo mode.

| Setting | Default or usage |
|---|---|
| `IMINILIDE_BASE_URL` | `https://iminilide.com`; send credentials only to an approved HTTPS destination |
| `IMINILIDE_EMAIL`, `IMINILIDE_PASSWORD` | Required for collection; not set by default |
| `IMINILIDE_TIMEOUT_SECONDS`, `IMINILIDE_TIME_ZONE` | 20 s, `Europe/Paris` |
| `IMINILIDE_MAX_LOOKBACK_DAYS` | 10 days |
| `PROBE_READING_RETENTION_DAYS`, `PROBE_BUCKET_MINUTES`, `PROBE_MANUAL_FALLBACK_HOURS` | 14 days, 15 minutes, 6 hours |
| `PROBE_FRESHNESS_THRESHOLD_MINUTES` | 60 minutes; `check_probe_freshness` then emails the admins about stale collected probes, see [ops alerts](ops-alerts.md#probe-freshness-alert) |

See the [channel collection, assignment, and recovery contract](../reference/measurements-temperatures-probes.md#iminilide-probe-collection-october-29-2026-decision).
