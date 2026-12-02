"""Anonymize a restored production copy in place.

SECURITY: this command rewrites personal and secret data of a restored
production backup. It refuses to run unless the configured database name ends
with ``_prodcopy``, the database host is loopback, DEBUG is enabled and the
connected PostgreSQL server provably is the dedicated local prod-copy
cluster: a loopback port can be a tunnel to a shared or production server, so
a one-time setup stores a random marker as a comment on the cluster's admin
database and in a git-ignored file outside the repository, and every run
requires the server to carry exactly that marker while hosting no database
owned by a ``box1902_*`` role (a production sign). The command fails closed
when the identity cannot be checked and never prints the marker. It prints
counts only, never row contents.

Before anonymizing, the command snapshots every inventoried personal value
(emails, names, IPs, tokens, free-text fields); inside the same transaction,
after anonymizing, it proves none of those values remains in any targeted
column and refuses to commit otherwise, so the transaction rolls back. The
full field inventory (model.field and the action applied) lives in
docs/operations/local-prod-copy.md.

Three groups are additionally protected by database integrity triggers:
quantitative subculture events (``occurred_at`` set), history revisions
(including ``author_label``) and accepted import receipts (raw source bytes
and plans). On PostgreSQL the command anonymizes them too: inside the same
transaction it runs the pending deferred foreign-key checks first (Django
builds them deferrable, and ALTER TABLE refuses to change trigger state while
events are pending), disables only the user triggers of exactly those
tables, fakes or blanks the personal fields, re-enables the triggers and
refuses to commit before verifying they fire again; any failure rolls the
data and the trigger state back together. SQLite has no per-table trigger
switch, so on that vendor the groups are only counted as left intact. The
full field inventory (model.field and the action applied) lives in the same
guide.
"""

import json
import os
from pathlib import Path
import re

from django.conf import settings
from django.contrib.admin.models import LogEntry
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction
from django.db.models import CharField, Value
from django.db.models.functions import Cast, Concat

from apps.accounts.models import AccountInvitation, AuthenticationThrottle
from apps.audit.models import Alert, AuditLog
from apps.cultures.history_revision_models import BoxHistoryRevision
from apps.cultures.models import (
    AutomaticBoxCreationRequest,
    Box,
    BoxDnaValidation,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    BoxTransfer,
    HistoricalBoxMovement,
    SubcultureEvent,
    ThermalZone,
)
from apps.exports.models import DataExport, ExcelImport, ExcelImportRow
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureImportReceipt,
    MeasurementImportReceipt,
    Observation,
    Probe,
    SalinityMeasurement,
    ThermalAnomaly,
)
from apps.organizations.models import Organization, PartnerInstitution, SharingAgreement
from apps.sharing.models import BoxReaderShare

FAKE_DOMAIN = "example.invalid"
NAME_SUFFIX = "_prodcopy"
LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
TEMPORARY_PREFIX = "prodcopy-anonymizing-"
DNA_EVIDENCE_URL = f"https://{FAKE_DOMAIN}/dna-evidence"
AUDIT_ACCOUNT_TYPE = "account"
# Exactly the tables whose user triggers protect the trigger-protected groups;
# nothing else is ever suspended, and only while the guards have passed.
PROTECTED_TABLES = (
    SubcultureEvent._meta.db_table,
    BoxHistoryRevision._meta.db_table,
    MeasurementImportReceipt._meta.db_table,
    HistoricalTemperatureImportReceipt._meta.db_table,
)
# Server identity proof: a one-time setup stores a random marker as a comment
# on the local cluster's admin database and in a git-ignored file outside the
# repository. Every run requires an exact match and fails closed otherwise.
MARKER_DATABASE = "postgres"
MARKER_COMMENT_PREFIX = "polypbase-prodcopy-local:"
MARKER_FILE_ENV = "PRODCOPY_SERVER_MARKER_FILE"
MARKER_PATTERN = re.compile(rf"^{re.escape(MARKER_COMMENT_PREFIX)}[0-9a-f]{{64}}$")
# A "polypbase" database owned by a box1902_* role is the production cluster.
# Bare box1902_* roles, or box1902-owned disposable databases, are not a sign:
# the disposable CI cluster legitimately has both for migration testing.
PRODUCTION_OWNER_PATTERN = "box1902\\_%"
PRODUCTION_DATABASE = "polypbase"
# Values shaped like the fakes this command writes are not personal content;
# collecting them would only produce false positives on re-runs.
FAKE_VALUE_PATTERN = re.compile(
    r"^(?:user-\d+(?:@example\.invalid)?|Prod|Copy-\d+|org-\d+@example\.invalid"
    r"|contact-\d+|partner-\d+@example\.invalid|reader-\d+@example\.invalid"
    r"|import-\d+\.csv|https://example\.invalid/dna-evidence"
    r"|prodcopy-anonymizing-.*|!.*)$"
)


def marker_file_path():
    """Local marker file, outside the repository by default."""
    override = os.environ.get(MARKER_FILE_ENV)
    if override:
        return Path(override)
    return Path.home() / ".polypbase" / "prodcopy-server-marker"


def load_local_marker():
    """Read and validate the local marker; fail closed when unreadable."""
    path = marker_file_path()
    try:
        text = path.read_text(encoding="utf-8").strip()
    except OSError:
        raise CommandError(
            f"Refusing to run: the local prod-copy server marker file {path} is"
            " missing or unreadable. Run the one-time setup"
            " (scripts/restore-prod-copy.ps1 -InitProdCopyServer) on the local"
            " cluster first; this command fails closed when the server identity"
            " cannot be checked. The marker value is never printed."
        )
    if not MARKER_PATTERN.match(text):
        raise CommandError(
            f"Refusing to run: the marker file {path} is not a valid prod-copy"
            " server marker; re-run the one-time setup"
            " (scripts/restore-prod-copy.ps1 -InitProdCopyServer)."
        )
    return text


def require_local_prodcopy_server():
    """Prove the connected PostgreSQL server is the marked local cluster.

    SECURITY: a loopback host and a ``_prodcopy`` database name do not prove
    the server is local; a local port can be a tunnel to a shared or
    production server. The connected server must carry exactly the local
    marker comment and must not host the production database: a ``polypbase``
    database owned by a ``box1902_*`` role is a production sign.
    On non-PostgreSQL vendors there is no server to prove; the name, host and
    DEBUG guards still apply.
    """
    if connection.vendor != "postgresql":
        return
    local_marker = load_local_marker()
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d"
            " WHERE d.datname = %s",
            [MARKER_DATABASE],
        )
        row = cursor.fetchone()
        server_marker = row[0] if row else None
        cursor.execute(
            "SELECT count(*) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba"
            " WHERE d.datname = %s AND r.rolname LIKE %s",
            [PRODUCTION_DATABASE, PRODUCTION_OWNER_PATTERN],
        )
        production_owned = cursor.fetchone()[0]
    if production_owned:
        raise CommandError(
            "Refusing to run: the connected server hosts the production"
            " 'polypbase' database owned by a box1902_* role, a sign of the"
            " production cluster."
        )
    if server_marker is None:
        raise CommandError(
            "Refusing to run: the connected server carries no prod-copy marker"
            " comment on its admin database; it is not the marked local"
            " cluster. Run the one-time setup on the local machine first."
        )
    if server_marker != local_marker:
        raise CommandError(
            "Refusing to run: the connected server's prod-copy marker does not"
            " match the local marker file, so the server is not the marked"
            " local cluster. Marker values are never printed."
        )


def require_prod_copy_target():
    """Refuse anything but a local, debug-enabled ``*_prodcopy`` database."""
    database = settings.DATABASES.get("default", {})
    name = str(database.get("NAME") or "")
    if not name.endswith(NAME_SUFFIX):
        raise CommandError(
            f"Refusing to run: the database name {name!r} must end with"
            f" {NAME_SUFFIX!r}. This command only anonymizes a restored"
            " production copy, never the default local database."
        )
    host = str(database.get("HOST") or "")
    if host not in LOCAL_HOSTS:
        raise CommandError(
            f"Refusing to run: the database host {host!r} must be one of"
            f" {sorted(LOCAL_HOSTS)}. The production copy must stay on the"
            " local machine."
        )
    if not settings.DEBUG:
        raise CommandError(
            "Refusing to run: DEBUG must be enabled (DJANGO_DEBUG=1) so this"
            " command can never run against a hardened deployment."
        )


class Command(BaseCommand):
    help = (
        "Anonymize a restored production copy in one transaction: fake user"
        " identities and contact emails, delete sessions, invitations, throttles"
        " and tokens, clear free-text fields that may hold names, and keep all"
        " scientific data and ids. The trigger-protected groups (quantitative"
        " subculture events, history revision author labels, import receipt"
        " payloads) are anonymized too, by suspending only their user triggers"
        " inside the transaction on PostgreSQL. Afterwards the command proves"
        " that no inventoried personal value remains and refuses to commit"
        " otherwise. Refuses to run unless the database name ends with"
        " '_prodcopy', the host is local, DEBUG is on and the connected"
        " PostgreSQL server carries the local prod-copy marker. Prints counts"
        " only."
    )

    def handle(self, *args, **options):
        require_prod_copy_target()
        require_local_prodcopy_server()
        with transaction.atomic():
            originals = self._collect_personal_values()
            counts = self._anonymize()
            self._verify_no_personal_values(originals)
        for label, count in counts:
            self.stdout.write(self.style.SUCCESS(f"{label}: {count}"))
        self.stdout.write(self.style.SUCCESS("Production copy anonymized."))

    def _anonymize(self):
        """Apply every inventory action and return ordered (label, count) pairs."""
        counts = []
        counts.extend(self._anonymize_accounts())
        counts.extend(self._anonymize_organizations())
        counts.extend(self._anonymize_sharing())
        counts.extend(self._anonymize_cultures())
        counts.extend(self._anonymize_protected_groups())
        counts.extend(self._anonymize_measurements())
        counts.extend(self._anonymize_exports())
        counts.extend(self._anonymize_audit())
        return counts

    def _anonymize_accounts(self):
        counts = [
            ("sessions deleted", Session.objects.all().delete()[0]),
            ("admin log entries deleted", LogEntry.objects.all().delete()[0]),
            (
                "account invitations deleted",
                AccountInvitation.objects.all().delete()[0],
            ),
            (
                "authentication throttles deleted",
                AuthenticationThrottle.objects.all().delete()[0],
            ),
            (
                "automatic box creation requests deleted",
                AutomaticBoxCreationRequest.objects.all().delete()[0],
            ),
        ]
        counts.append(("users anonymized", self._anonymize_users()))
        return counts

    def _anonymize_users(self):
        """Fake username, names and email, and set unusable passwords.

        SECURITY: usernames become ``user-<pk>`` so account audit rows can keep
        a stable reference without holding a personal identifier. Both the
        username column and the audit identifiers move through a temporary
        pk-based phase first, so a fake value that equals another user's
        current value can never capture that user's rows.
        """
        user_model = get_user_model()
        users = list(user_model.objects.all())
        old_usernames = {user.pk: user.username for user in users}
        fake_usernames = {user.pk: f"user-{user.pk}" for user in users}

        # Temporary markers only need to be distinct from every current
        # username and account audit identifier; the suffix loop makes that
        # hold even for a copy already holding marker-shaped values.
        suffix = ""
        markers = {user.pk: f"{TEMPORARY_PREFIX}{user.pk}" for user in users}
        while (
            user_model.objects.filter(username__in=markers.values()).exists()
            or AuditLog.objects.filter(
                object_type=AUDIT_ACCOUNT_TYPE, object_id__in=markers.values()
            ).exists()
        ):
            suffix += "-x"
            markers = {
                user.pk: f"{TEMPORARY_PREFIX}{user.pk}{suffix}" for user in users
            }
        for user in users:
            user.username = markers[user.pk]
        user_model.objects.bulk_update(users, ["username"])

        for user in users:
            user.username = fake_usernames[user.pk]
            user.first_name = "Prod"
            user.last_name = f"Copy-{user.pk}"
            user.email = f"user-{user.pk}@{FAKE_DOMAIN}"
            user.set_unusable_password()
        user_model.objects.bulk_update(
            users, ["username", "first_name", "last_name", "email", "password"]
        )

        for user in users:
            AuditLog.objects.filter(
                object_type=AUDIT_ACCOUNT_TYPE, object_id=old_usernames[user.pk]
            ).update(object_id=markers[user.pk])
        for user in users:
            AuditLog.objects.filter(
                object_type=AUDIT_ACCOUNT_TYPE, object_id=markers[user.pk]
            ).update(object_id=fake_usernames[user.pk])
        # Account references that no longer resolve to a current user (for
        # example a deleted account's username) hold personal identifiers.
        AuditLog.objects.filter(object_type=AUDIT_ACCOUNT_TYPE).exclude(
            object_id__in=set(fake_usernames.values())
        ).update(object_id="")
        return len(users)

    def _anonymize_organizations(self):
        return [
            (
                "organization contact emails faked",
                Organization.objects.update(
                    contact_email=Concat(
                        Value("org-"),
                        Cast("pk", output_field=CharField()),
                        Value(f"@{FAKE_DOMAIN}"),
                    )
                ),
            ),
            (
                "organization notes cleared",
                self._clear_text(Organization.objects, "notes"),
            ),
            (
                "partner contact names faked",
                PartnerInstitution.objects.update(
                    contact_name=Concat(
                        Value("contact-"), Cast("pk", output_field=CharField())
                    )
                ),
            ),
            (
                "partner contact emails faked",
                PartnerInstitution.objects.update(
                    contact_email=Concat(
                        Value("partner-"),
                        Cast("pk", output_field=CharField()),
                        Value(f"@{FAKE_DOMAIN}"),
                    )
                ),
            ),
            (
                "partner notes cleared",
                self._clear_text(PartnerInstitution.objects, "notes"),
            ),
            (
                "sharing agreement notes cleared",
                self._clear_text(SharingAgreement.objects, "notes"),
            ),
        ]

    def _anonymize_sharing(self):
        return [
            (
                "reader share invitation digests cleared",
                BoxReaderShare.objects.update(invitation_token_hash=None),
            ),
            (
                "reader share emails faked",
                BoxReaderShare.objects.update(
                    recipient_email=Concat(
                        Value("reader-"),
                        Cast("pk", output_field=CharField()),
                        Value(f"@{FAKE_DOMAIN}"),
                    )
                ),
            ),
        ]

    def _anonymize_cultures(self):
        return [
            (
                "thermal zone notes cleared",
                self._clear_text(ThermalZone.objects, "notes"),
            ),
            ("box notes cleared", self._clear_text(Box.objects, "notes")),
            ("box stop reasons cleared", self._clear_text(Box.objects, "stop_reason")),
            (
                "box location notes cleared",
                self._clear_text(BoxLocation.objects, "notes"),
            ),
            (
                "box movement notes cleared",
                self._clear_text(BoxMovement.objects, "notes"),
            ),
            (
                "box lineage notes cleared",
                self._clear_text(BoxLineage.objects, "notes"),
            ),
            (
                "box transfer notes cleared",
                self._clear_text(BoxTransfer.objects, "notes"),
            ),
            (
                "subculture legacy reasons cleared",
                self._clear_text(
                    SubcultureEvent.objects.filter(occurred_at__isnull=True), "reason"
                ),
            ),
            (
                "subculture legacy notes cleared",
                self._clear_text(
                    SubcultureEvent.objects.filter(occurred_at__isnull=True), "notes"
                ),
            ),
            (
                "subculture legacy author names faked",
                self._fake_legacy_subculture_authors(),
            ),
            (
                "historical movement notes cleared",
                self._clear_text(HistoricalBoxMovement._base_manager, "notes"),
            ),
            (
                "DNA evidence URLs faked",
                BoxDnaValidation.objects.exclude(evidence_url=DNA_EVIDENCE_URL).update(
                    evidence_url=DNA_EVIDENCE_URL
                ),
            ),
        ]

    def _fake_legacy_subculture_authors(self):
        """Fake author name snapshots on legacy rows, keeping the account link.

        INVARIANT: legacy rows without ``occurred_at`` are correctable by
        design, so they are handled here with the default manager; the
        quantitative rows need their triggers suspended and are handled by
        the protected-group pass.
        """
        return self._fake_author_names(
            SubcultureEvent.objects.filter(occurred_at__isnull=True)
        )

    @staticmethod
    def _fake_author_names(rows):
        """Replace author name snapshots with stable account-derived fakes."""
        faked = 0
        for user_id in (
            rows.exclude(user=None).values_list("user_id", flat=True).distinct()
        ):
            faked += rows.filter(user_id=user_id).update(author_name=f"user-{user_id}")
        faked += rows.filter(user=None).update(author_name="")
        return faked

    def _anonymize_protected_groups(self):
        """Fully anonymize the trigger-protected groups on PostgreSQL.

        SECURITY: the product decision requires full anonymization, personal
        fields of the trigger-protected groups included. Triggers are only
        ever touched after every guard has passed, and only the user triggers
        of exactly the protected tables are suspended, inside this
        transaction. Any failure rolls the data and the trigger state back
        together (PostgreSQL transactional DDL), and the command refuses to
        commit until it verifies the triggers fire again. SQLite has no
        per-table trigger switch, so on that vendor the groups are only
        counted and stay intact.
        """
        if connection.vendor != "postgresql":
            return [
                (
                    "quantitative subculture events left intact",
                    SubcultureEvent.objects.filter(occurred_at__isnull=False).count(),
                ),
                ("history revisions left intact", BoxHistoryRevision.objects.count()),
                (
                    "measurement import receipts left intact",
                    MeasurementImportReceipt.objects.count(),
                ),
                (
                    "historical temperature receipts left intact",
                    HistoricalTemperatureImportReceipt.objects.count(),
                ),
            ]
        counts = []
        with connection.cursor() as cursor:
            # Django builds PostgreSQL foreign keys DEFERRABLE INITIALLY
            # DEFERRED, so rows written earlier in this transaction (the
            # restored copy, or test fixtures) can hold queued FK-check
            # events. ALTER TABLE refuses to change trigger state while
            # events are pending, so run the deferred checks first: valid
            # data passes, and any violation still rolls everything back
            # together. The deferred mode is restored below.
            cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
            self._alter_protected_triggers(cursor, "DISABLE")
            try:
                counts.extend(self._anonymize_quantitative_subcultures())
                counts.extend(self._fake_history_revision_labels())
                counts.extend(self._blank_receipt_payloads())
            finally:
                self._alter_protected_triggers(cursor, "ENABLE")
            cursor.execute("SET CONSTRAINTS ALL DEFERRED")
            counts.append(self._verify_protected_triggers(cursor))
        return counts

    def _anonymize_quantitative_subcultures(self):
        """Clear free text and fake author names of quantitative events."""
        quantitative = SubcultureEvent._base_manager.filter(occurred_at__isnull=False)
        return [
            (
                "quantitative subculture reasons cleared",
                self._clear_text(quantitative, "reason"),
            ),
            (
                "quantitative subculture notes cleared",
                self._clear_text(quantitative, "notes"),
            ),
            (
                "quantitative subculture author names faked",
                self._fake_author_names(quantitative),
            ),
        ]

    def _fake_history_revision_labels(self):
        """Fake revision author labels, keeping author ids and history."""
        return [
            (
                "history revision author labels faked",
                BoxHistoryRevision._base_manager.update(
                    author_label=Concat(
                        Value("user-"),
                        Cast("author_identifier", output_field=CharField()),
                    )
                ),
            )
        ]

    def _blank_receipt_payloads(self):
        """Blank raw import payloads; embedded names cannot be located safely.

        SECURITY: receipts keep raw user files (observer names, free-text
        notes) inside binary payloads and JSON plans, which cannot be parsed
        reliably enough to only replace personal values. The decision accepts
        blanking: ids, fingerprints and timestamps stay for traceability, the
        payloads go.
        """
        return [
            (
                "measurement import receipt payloads blanked",
                MeasurementImportReceipt._base_manager.update(
                    source_bytes=b"", preparation={}, accepted_plan={}, result={}
                ),
            ),
            (
                "historical temperature receipt payloads blanked",
                HistoricalTemperatureImportReceipt._base_manager.update(
                    source_archive=b"", accepted_plan={}, results={}
                ),
            ),
        ]

    def _alter_protected_triggers(self, cursor, action):
        """Suspend or restore only the user triggers of the protected tables."""
        for table in PROTECTED_TABLES:
            cursor.execute(
                f"ALTER TABLE {connection.ops.quote_name(table)} {action} TRIGGER USER"
            )

    def _verify_protected_triggers(self, cursor):
        """Refuse to commit while any protected user trigger is disabled."""
        disabled = []
        enabled = 0
        for table in PROTECTED_TABLES:
            cursor.execute(
                "SELECT tgname FROM pg_trigger"
                " WHERE tgrelid = %s::regclass AND NOT tgisinternal"
                " AND tgenabled = 'D'",
                [table],
            )
            disabled.extend(row[0] for row in cursor.fetchall())
            cursor.execute(
                "SELECT count(*) FROM pg_trigger"
                " WHERE tgrelid = %s::regclass AND NOT tgisinternal",
                [table],
            )
            enabled += cursor.fetchone()[0]
        if disabled:
            raise CommandError(
                "Refusing to commit: user triggers were not re-enabled on the"
                " protected tables: " + ", ".join(sorted(disabled))
            )
        return ("protected triggers verified enabled", enabled)

    def _anonymize_measurements(self):
        # INVARIANT: receipt payloads are blanked by the protected-group pass,
        # inside the same transaction that suspends their user triggers.
        return [
            (
                "measurement notes cleared",
                self._clear_text(BiologicalMeasurement.objects, "notes"),
            ),
            (
                "observation notes cleared",
                self._clear_text(Observation.objects, "notes"),
            ),
            (
                "salinity measurement notes cleared",
                self._clear_text(SalinityMeasurement.objects, "notes"),
            ),
            (
                "thermal anomaly notes cleared",
                self._clear_text(ThermalAnomaly.objects, "notes"),
            ),
            ("probe notes cleared", self._clear_text(Probe.objects, "notes")),
            ("probe locations cleared", self._clear_text(Probe.objects, "location")),
            (
                "probe external channels cleared",
                Probe.objects.update(external_serial="", external_channel=None),
            ),
        ]

    def _anonymize_exports(self):
        return [
            (
                "excel import file names faked",
                ExcelImport.objects.update(
                    file_name=Concat(
                        Value("import-"),
                        Cast("pk", output_field=CharField()),
                        Value(".csv"),
                    )
                ),
            ),
            (
                "excel import notes cleared",
                self._clear_text(ExcelImport.objects, "notes"),
            ),
            (
                "excel import row payloads cleared",
                ExcelImportRow.objects.exclude(raw_data={}).update(raw_data={}),
            ),
            (
                "excel import row errors cleared",
                ExcelImportRow.objects.exclude(errors=[]).update(errors=[]),
            ),
            (
                "data export file names cleared",
                self._clear_text(DataExport.objects, "file_name"),
            ),
        ]

    def _anonymize_audit(self):
        return [
            ("alert messages cleared", self._clear_text(Alert.objects, "message")),
            (
                "audit descriptions cleared",
                AuditLog.objects.exclude(description="").update(description=""),
            ),
            (
                "audit metadata cleared",
                AuditLog.objects.exclude(metadata={}).update(metadata={}),
            ),
            (
                "audit original values cleared",
                AuditLog.objects.exclude(original_values={}).update(original_values={}),
            ),
        ]

    @staticmethod
    def _personal_field_inventory():
        """Every targeted personal or secret column, as (model, field, filter).

        INVARIANT: this list mirrors the inventory in
        docs/operations/local-prod-copy.md. Columns that legitimately keep
        scientific identifiers (for example AuditLog.object_id on non-account
        rows) are deliberately not listed, because they are not rewritten.
        On PostgreSQL the trigger-protected groups are anonymized too, so no
        filter is needed; on SQLite they stay intact, so their fields are
        excluded and subculture free text is only verified on legacy rows.
        """
        user_model = get_user_model()
        on_postgres = connection.vendor == "postgresql"
        subculture_filter = None if on_postgres else {"occurred_at__isnull": True}
        protected_on_sqlite = (
            set()
            if on_postgres
            else {
                (BoxHistoryRevision, "author_label"),
                (MeasurementImportReceipt, "source_bytes"),
                (MeasurementImportReceipt, "preparation"),
                (MeasurementImportReceipt, "accepted_plan"),
                (MeasurementImportReceipt, "result"),
                (HistoricalTemperatureImportReceipt, "source_archive"),
                (HistoricalTemperatureImportReceipt, "accepted_plan"),
                (HistoricalTemperatureImportReceipt, "results"),
            }
        )
        entries = [
            (user_model, "username", None),
            (user_model, "first_name", None),
            (user_model, "last_name", None),
            (user_model, "email", None),
            (user_model, "password", None),
            (Organization, "contact_email", None),
            (Organization, "notes", None),
            (PartnerInstitution, "contact_name", None),
            (PartnerInstitution, "contact_email", None),
            (PartnerInstitution, "notes", None),
            (SharingAgreement, "notes", None),
            (BoxReaderShare, "recipient_email", None),
            (BoxReaderShare, "invitation_token_hash", None),
            (ThermalZone, "notes", None),
            (Box, "notes", None),
            (Box, "stop_reason", None),
            (BoxLocation, "notes", None),
            (BoxMovement, "notes", None),
            (BoxLineage, "notes", None),
            (BoxTransfer, "notes", None),
            (HistoricalBoxMovement, "notes", None),
            (BoxHistoryRevision, "author_label", None),
            (BoxDnaValidation, "evidence_url", None),
            (SubcultureEvent, "reason", subculture_filter),
            (SubcultureEvent, "notes", subculture_filter),
            (SubcultureEvent, "author_name", subculture_filter),
            (BiologicalMeasurement, "notes", None),
            (Observation, "notes", None),
            (SalinityMeasurement, "notes", None),
            (ThermalAnomaly, "notes", None),
            (Probe, "notes", None),
            (Probe, "location", None),
            (Probe, "external_serial", None),
            (Probe, "external_channel", None),
            (MeasurementImportReceipt, "source_bytes", None),
            (MeasurementImportReceipt, "preparation", None),
            (MeasurementImportReceipt, "accepted_plan", None),
            (MeasurementImportReceipt, "result", None),
            (HistoricalTemperatureImportReceipt, "source_archive", None),
            (HistoricalTemperatureImportReceipt, "accepted_plan", None),
            (HistoricalTemperatureImportReceipt, "results", None),
            (ExcelImport, "file_name", None),
            (ExcelImport, "notes", None),
            (ExcelImportRow, "raw_data", None),
            (ExcelImportRow, "errors", None),
            (DataExport, "file_name", None),
            (Alert, "message", None),
            (AuditLog, "description", None),
            (AuditLog, "metadata", None),
            (AuditLog, "original_values", None),
        ]
        return [
            (model, field, row_filter)
            for model, field, row_filter in entries
            if (model, field) not in protected_on_sqlite
        ]

    # Tables whose rows are deleted entirely; verified empty after the run.
    DELETED_MODELS = (
        Session,
        LogEntry,
        AccountInvitation,
        AuthenticationThrottle,
        AutomaticBoxCreationRequest,
    )

    @staticmethod
    def _value_leaves(value):
        """Yield the comparable leaves of a column value."""
        if value is None:
            return
        if isinstance(value, str):
            yield value
        elif isinstance(value, (bytes, bytearray, memoryview)):
            yield bytes(value)
        elif isinstance(value, dict):
            for key, item in value.items():
                yield from Command._value_leaves(key)
                yield from Command._value_leaves(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                yield from Command._value_leaves(item)
        else:
            yield str(value)

    def _collect_personal_values(self):
        """Snapshot every inventoried personal value before anonymizing.

        SECURITY: values already shaped like the fakes this command writes are
        skipped, so re-running on an anonymized copy cannot false-positive.
        Values are only compared, never printed.
        """
        values = set()
        for model, field, row_filter in self._personal_field_inventory():
            rows = model._base_manager.all()
            if row_filter:
                rows = rows.filter(**row_filter)
            for raw in rows.values_list(field, flat=True):
                for leaf in self._value_leaves(raw):
                    if leaf and not (
                        isinstance(leaf, str) and FAKE_VALUE_PATTERN.match(leaf)
                    ):
                        values.add(leaf)
        return values

    def _verify_no_personal_values(self, originals):
        """Refuse to commit while any original personal value remains.

        Runs inside the anonymization transaction, before commit: a failure
        rolls every change back. Counts only are reported, never values.
        """
        strings = [v for v in originals if isinstance(v, str)]
        binaries = [v for v in originals if isinstance(v, bytes)]
        problems = 0
        columns = 0
        for model, field, row_filter in self._personal_field_inventory():
            columns += 1
            rows = model._base_manager.all()
            if row_filter:
                rows = rows.filter(**row_filter)
            for raw in rows.values_list(field, flat=True):
                if raw is None or raw == "" or raw == {} or raw == [] or raw == b"":
                    continue
                if isinstance(raw, (bytes, bytearray, memoryview)):
                    cell = bytes(raw)
                    if any(value in cell for value in binaries):
                        problems += 1
                else:
                    if isinstance(raw, str) and FAKE_VALUE_PATTERN.match(raw):
                        continue  # a fake this command wrote, not a retention
                    text = raw if isinstance(raw, str) else json.dumps(raw, default=str)
                    if any(value in text for value in strings):
                        problems += 1
        for model in self.DELETED_MODELS:
            columns += 1
            problems += model._base_manager.count()
        if problems:
            raise CommandError(
                f"Refusing to commit: the post-anonymization check found"
                f" {problems} retained personal value(s) across {columns}"
                " inventoried columns; the transaction is rolled back. Values"
                " are never printed."
            )

    @staticmethod
    def _clear_text(manager, field):
        """Empty a free-text field without touching NULL values.

        INVARIANT: only null means missing. Rows holding NULL keep NULL; rows
        with content become empty strings, the anonymized state. Passing the
        base manager skips immutability guards deliberately: those protect
        the live history, which this command never runs against.
        """
        return manager.exclude(**{field: ""}).update(**{field: ""})
