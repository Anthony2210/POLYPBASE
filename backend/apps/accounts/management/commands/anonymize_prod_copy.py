"""Anonymize a restored production copy in place.

SECURITY: this command rewrites personal and secret data of a restored
production backup. It refuses to run unless the configured database name ends
with ``_prodcopy``, the database host is loopback, DEBUG is enabled and the
connected PostgreSQL server provably runs on this machine and is the marked
prod-copy cluster (see ``apps.accounts.prodcopy_server``: production signs,
a local proof through the data directory, ``postmaster.pid`` and the local
process table, then the one-time marker). The command fails closed when the
identity cannot be checked and never prints the marker. It prints counts
only, never row contents.

Inside the same transaction, after anonymizing, the command verifies every
inventoried cell: it must be empty (or NULL) or hold exactly the value this
command generates for that field and row, and the deleted tables must be
empty. Anything else is a retained value, so the command refuses to commit
and the transaction rolls back. The full field inventory (model.field and the
action applied) lives in docs/operations/local-prod-copy.md.

Three groups are additionally protected by database integrity triggers:
quantitative subculture events (``occurred_at`` set), history revisions
(``author_label``, ``reason`` and ``justifications``) and accepted import
receipts (raw source bytes and plans). On PostgreSQL the command anonymizes them too: inside the same
transaction it runs the pending deferred foreign-key checks first (Django
builds them deferrable, and ALTER TABLE refuses to change trigger state while
events are pending), disables only the user triggers of exactly those
tables, fakes, replaces or blanks the personal fields, re-enables the triggers and
refuses to commit before verifying they fire again; any failure rolls the
data and the trigger state back together. SQLite has no per-table trigger
switch, so on that vendor the groups are only counted as left intact. The
full field inventory (model.field and the action applied) lives in the same
guide.

Every stored text, JSON and binary column of every model is classified in
``apps.accounts.prodcopy_inventory``; a guard test fails on any column that
is neither anonymized and verified here, deleted with its table, nor kept
with a written reason.
"""

from itertools import batched

from django.conf import settings
from django.contrib.admin.models import LogEntry
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.management.base import BaseCommand, CommandError
from django.db import connection, transaction
from django.db.models import CharField, Value
from django.db.models.functions import Cast, Concat

from apps.accounts.models import (
    AccountInvitation,
    AccountSession,
    AuthenticationThrottle,
    UserProfilePhoto,
)
from apps.accounts.prodcopy_server import LOCAL_HOSTS, require_local_prodcopy_server
from apps.audit.models import Alert, AuditJournalProjection, AuditLog
from apps.cultures.history_revision_models import BoxHistoryRevision
from apps.cultures.models import (
    AutomaticBoxCreationRequest,
    Box,
    BoxDnaValidation,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    BoxTransfer,
    BoxTransferImport,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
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
from apps.taxonomy.models import (
    InstitutionStrainCreationRequest,
    Origin,
    Species,
    SpeciesTranslation,
    Strain,
    StrainTranslation,
)

FAKE_DOMAIN = "example.invalid"
NAME_SUFFIX = "_prodcopy"
TEMPORARY_PREFIX = "prodcopy-anonymizing-"
DNA_EVIDENCE_URL = f"https://{FAKE_DOMAIN}/dna-evidence"
AUDIT_ACCOUNT_TYPE = "account"
# History revisions require a nonblank reason, so free-text reasons are
# replaced with this fixed placeholder instead of being cleared.
ANONYMIZED_REASON = "Anonymized"
# Exactly the tables whose user triggers protect the trigger-protected groups;
# nothing else is ever suspended, and only while the guards have passed.
PROTECTED_TABLES = (
    SubcultureEvent._meta.db_table,
    BoxHistoryRevision._meta.db_table,
    MeasurementImportReceipt._meta.db_table,
    HistoricalTemperatureImportReceipt._meta.db_table,
)
# Columns of the protected tables that SQLite leaves intact, because it has no
# per-table trigger switch. Quantitative subculture events are filtered by row
# instead (legacy rows are still anonymized there).
TRIGGER_PROTECTED_COLUMNS = frozenset(
    {
        (BoxHistoryRevision, "author_label"),
        (BoxHistoryRevision, "reason"),
        (BoxHistoryRevision, "justifications"),
        (MeasurementImportReceipt, "source_bytes"),
        (MeasurementImportReceipt, "preparation"),
        (MeasurementImportReceipt, "accepted_plan"),
        (MeasurementImportReceipt, "result"),
        (HistoricalTemperatureImportReceipt, "source_archive"),
        (HistoricalTemperatureImportReceipt, "accepted_plan"),
        (HistoricalTemperatureImportReceipt, "results"),
    }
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
        " identities and contact emails, delete photos, sessions, invitations,"
        " throttles, tokens, idempotency intents and journal projections, clear"
        " free-text fields and raw payloads that may hold names, and keep all"
        " scientific data and ids. The trigger-protected groups (quantitative"
        " subculture events, history revision authors and reasons, import"
        " receipt payloads) are anonymized too, by suspending only their user triggers"
        " inside the transaction on PostgreSQL. Afterwards the command proves"
        " that no inventoried personal value remains and refuses to commit"
        " otherwise. Refuses to run unless the database name ends with"
        " '_prodcopy', the host is local, DEBUG is on and the connected"
        " PostgreSQL server carries the local prod-copy marker. Prints counts"
        " only."
    )

    def handle(self, *args, **options):
        require_prod_copy_target()
        # SQLite has no server to prove; the name, host and DEBUG guards
        # still apply there.
        if connection.vendor == "postgresql":
            require_local_prodcopy_server()
        self._generated_passwords = {}
        with transaction.atomic():
            self._expected_account_references = self._account_reference_mapping()
            counts = self._anonymize()
            self._verify_no_personal_values()
        for label, count in counts:
            self.stdout.write(self.style.SUCCESS(f"{label}: {count}"))
        self.stdout.write(self.style.SUCCESS("Production copy anonymized."))

    def _anonymize(self):
        """Apply every inventory action and return ordered (label, count) pairs."""
        counts = []
        counts.extend(self._anonymize_accounts())
        counts.extend(self._anonymize_organizations())
        counts.extend(self._anonymize_sharing())
        counts.extend(self._anonymize_taxonomy())
        counts.extend(self._anonymize_cultures())
        counts.extend(self._anonymize_protected_groups())
        counts.extend(self._anonymize_measurements())
        counts.extend(self._anonymize_exports())
        counts.extend(self._anonymize_audit())
        return counts

    def _anonymize_accounts(self):
        counts = [
            ("profile photos deleted", UserProfilePhoto.objects.all().delete()[0]),
            # Before the sessions, whose deletion would cascade to most of
            # them: orphaned rows (device, browser, OS) go as well.
            ("account sessions deleted", AccountSession.objects.all().delete()[0]),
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

    @staticmethod
    def _account_reference_mapping():
        """Map each account audit row to the exact fake it must end with.

        SECURITY: taken before any write, from the source values: a row whose
        object_id is the username of user ``pk`` must become ``user-<pk>``;
        any other row must be cleared. The verification compares against
        this mapping, so an entry of user A remapped to user B's fake is a
        failure, not an accepted fake.
        """
        username_to_pk = {
            username: pk
            for pk, username in get_user_model()._base_manager.values_list(
                "pk", "username"
            )
        }
        mapping = {}
        for pk, object_id in AuditLog._base_manager.filter(
            object_type=AUDIT_ACCOUNT_TYPE
        ).values_list("pk", "object_id"):
            owner = username_to_pk.get(object_id)
            mapping[pk] = f"user-{owner}" if owner is not None else None
        return mapping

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
            self._generated_passwords[user.pk] = user.password
        user_model.objects.bulk_update(
            users, ["username", "first_name", "last_name", "email", "password"]
        )

        for user in users:
            AuditLog.objects.filter(
                object_type=AUDIT_ACCOUNT_TYPE, object_id=old_usernames[user.pk]
            ).update(object_id=markers[user.pk])
        # Account references that matched no current username (for example
        # a deleted account's username, or a value merely shaped like a
        # fake) hold personal identifiers or point at the wrong user: clear
        # them while only the remapped rows hold markers.
        AuditLog.objects.filter(object_type=AUDIT_ACCOUNT_TYPE).exclude(
            object_id__in=set(markers.values())
        ).update(object_id="")
        for user in users:
            AuditLog.objects.filter(
                object_type=AUDIT_ACCOUNT_TYPE, object_id=markers[user.pk]
            ).update(object_id=fake_usernames[user.pk])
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

    def _anonymize_taxonomy(self):
        return [
            ("species notes cleared", self._clear_text(Species.objects, "notes")),
            ("strain notes cleared", self._clear_text(Strain.objects, "notes")),
            (
                "species translation descriptions cleared",
                self._clear_text(SpeciesTranslation.objects, "description"),
            ),
            (
                "strain translation descriptions cleared",
                self._clear_text(StrainTranslation.objects, "description"),
            ),
            (
                "origin descriptions cleared",
                self._clear_text(Origin.objects, "description"),
            ),
            (
                "origin technicians cleared",
                self._clear_text(Origin.objects, "technicians"),
            ),
            (
                # Idempotency receipts only; their intent holds free text
                # (strain name, donor institution, collection location).
                "strain creation requests deleted",
                InstitutionStrainCreationRequest.objects.all().delete()[0],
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
                # The uploaded transfer file; the import row keeps its
                # format, source ids, codes and institution name.
                "box transfer import payloads cleared",
                BoxTransferImport.objects.exclude(source_data={}).update(
                    source_data={}
                ),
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
                "reconstructed movement source snapshots cleared",
                self._anonymize_reconstructed_movements(),
            ),
            (
                "DNA evidence URLs faked",
                BoxDnaValidation.objects.exclude(evidence_url=DNA_EVIDENCE_URL).update(
                    evidence_url=DNA_EVIDENCE_URL
                ),
            ),
        ]

    @staticmethod
    def _without_reconstructed_source_documents(evidence):
        """Keep the observation facts and strip copied spreadsheet text."""
        cleaned = dict(evidence)
        cleaned["source_box_labels"] = []
        for field in ("origin_observation", "destination_observation"):
            cleaned[field] = {**evidence.get(field, {}), "sources": []}
        return cleaned

    def _anonymize_reconstructed_movements(self):
        movements = ReconstructedBoxMovement.objects
        rows = movements.only("evidence").iterator(chunk_size=500)
        changed = 0
        for batch in batched(rows, 500):
            updates = []
            for row in batch:
                evidence = self._without_reconstructed_source_documents(row.evidence)
                if row.evidence != evidence:
                    row.evidence = evidence
                    updates.append(row)
            changed += movements.bulk_update(updates, ["evidence"])
        return changed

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
        """Fake author labels and free-text reasons, keeping ids and history."""
        revisions = BoxHistoryRevision._base_manager
        return [
            (
                "history revision author labels faked",
                revisions.update(
                    author_label=Concat(
                        Value("user-"),
                        Cast("author_identifier", output_field=CharField()),
                    )
                ),
            ),
            (
                "history revision reasons replaced",
                revisions.exclude(reason=ANONYMIZED_REASON).update(
                    reason=ANONYMIZED_REASON
                ),
            ),
            (
                "history revision justifications replaced",
                self._replace_revision_justifications(),
            ),
        ]

    @staticmethod
    def _anonymized_justifications(justifications):
        """Keep each justified operation index, replace its free-text reason."""
        return [
            {
                "operation_index": item.get("operation_index"),
                "reason": ANONYMIZED_REASON,
            }
            for item in justifications
        ]

    def _replace_revision_justifications(self):
        revisions = BoxHistoryRevision._base_manager
        rows = (
            revisions.exclude(justifications=[])
            .only("justifications")
            .iterator(chunk_size=500)
        )
        changed = 0
        for batch in batched(rows, 500):
            updates = []
            for row in batch:
                justifications = self._anonymized_justifications(row.justifications)
                if row.justifications != justifications:
                    row.justifications = justifications
                    updates.append(row)
            changed += revisions.bulk_update(updates, ["justifications"])
        return changed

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
            (
                # A derived, append-only cache of AuditLog with author names,
                # facts and search text. The journals rebuild missing rows
                # lazily from the anonymized audit rows and accounts.
                "audit journal projections deleted",
                AuditJournalProjection._base_manager.all().delete()[0],
            ),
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

    def _personal_field_inventory(self):
        """Every targeted column as (model, field, filter, expected).

        ``expected`` maps a row (``pk``, the field and its dependencies) to
        the exact value this command generates for that field and row, or is
        None when the column is cleared. INVARIANT: this list mirrors
        ANONYMIZED_FIELDS in apps.accounts.prodcopy_inventory (a guard test
        enforces it) and the inventory in docs/operations/local-prod-copy.md. Columns that
        legitimately keep scientific identifiers (for example
        AuditLog.object_id on non-account rows) are deliberately not listed,
        because they are not rewritten. On PostgreSQL the trigger-protected
        groups are anonymized too, so no filter is needed; on SQLite they stay
        intact, so their fields are excluded and subculture free text is only
        verified on legacy rows.
        """
        on_postgres = connection.vendor == "postgresql"
        subculture_filter = None if on_postgres else {"occurred_at__isnull": True}
        protected_on_sqlite = set() if on_postgres else TRIGGER_PROTECTED_COLUMNS
        return [
            entry
            for entry in self._inventory_entries(subculture_filter)
            if (entry[0], entry[1]) not in protected_on_sqlite
        ]

    def _inventory_entries(self, subculture_filter=None):
        """Every verified column, whatever the vendor; see the caller."""
        user_model = get_user_model()
        passwords = self._generated_passwords
        account_references = self._expected_account_references

        def by_pk(template):
            return lambda row: template.format(pk=row["pk"])

        def author_name(row):
            return f"user-{row['user_id']}" if row["user_id"] is not None else None

        def account_reference(row):
            return account_references.get(row["pk"])

        entries = [
            (user_model, "username", None, by_pk("user-{pk}")),
            (user_model, "first_name", None, lambda row: "Prod"),
            (user_model, "last_name", None, by_pk("Copy-{pk}")),
            (user_model, "email", None, by_pk("user-{pk}@" + FAKE_DOMAIN)),
            (user_model, "password", None, lambda row: passwords.get(row["pk"])),
            (Organization, "contact_email", None, by_pk("org-{pk}@" + FAKE_DOMAIN)),
            (Organization, "notes", None, None),
            (PartnerInstitution, "contact_name", None, by_pk("contact-{pk}")),
            (
                PartnerInstitution,
                "contact_email",
                None,
                by_pk("partner-{pk}@" + FAKE_DOMAIN),
            ),
            (PartnerInstitution, "notes", None, None),
            (SharingAgreement, "notes", None, None),
            (
                BoxReaderShare,
                "recipient_email",
                None,
                by_pk("reader-{pk}@" + FAKE_DOMAIN),
            ),
            (BoxReaderShare, "invitation_token_hash", None, None),
            (ThermalZone, "notes", None, None),
            (Box, "notes", None, None),
            (Box, "stop_reason", None, None),
            (BoxLocation, "notes", None, None),
            (BoxMovement, "notes", None, None),
            (BoxLineage, "notes", None, None),
            (BoxTransfer, "notes", None, None),
            (HistoricalBoxMovement, "notes", None, None),
            (
                ReconstructedBoxMovement,
                "evidence",
                None,
                lambda row: self._without_reconstructed_source_documents(
                    row["evidence"]
                ),
            ),
            (
                BoxHistoryRevision,
                "author_label",
                None,
                lambda row: f"user-{row['author_identifier']}",
            ),
            (
                BoxHistoryRevision,
                "reason",
                None,
                lambda row: ANONYMIZED_REASON,
            ),
            (
                BoxHistoryRevision,
                "justifications",
                None,
                lambda row: self._anonymized_justifications(row["justifications"]),
            ),
            (BoxTransferImport, "source_data", None, None),
            (BoxDnaValidation, "evidence_url", None, lambda row: DNA_EVIDENCE_URL),
            (Species, "notes", None, None),
            (Strain, "notes", None, None),
            (SpeciesTranslation, "description", None, None),
            (StrainTranslation, "description", None, None),
            (Origin, "description", None, None),
            (Origin, "technicians", None, None),
            (SubcultureEvent, "reason", subculture_filter, None),
            (SubcultureEvent, "notes", subculture_filter, None),
            (SubcultureEvent, "author_name", subculture_filter, author_name),
            (BiologicalMeasurement, "notes", None, None),
            (Observation, "notes", None, None),
            (SalinityMeasurement, "notes", None, None),
            (ThermalAnomaly, "notes", None, None),
            (Probe, "notes", None, None),
            (Probe, "location", None, None),
            (Probe, "external_serial", None, None),
            (Probe, "external_channel", None, None),
            (MeasurementImportReceipt, "source_bytes", None, None),
            (MeasurementImportReceipt, "preparation", None, None),
            (MeasurementImportReceipt, "accepted_plan", None, None),
            (MeasurementImportReceipt, "result", None, None),
            (HistoricalTemperatureImportReceipt, "source_archive", None, None),
            (HistoricalTemperatureImportReceipt, "accepted_plan", None, None),
            (HistoricalTemperatureImportReceipt, "results", None, None),
            (ExcelImport, "file_name", None, by_pk("import-{pk}.csv")),
            (ExcelImport, "notes", None, None),
            (ExcelImportRow, "raw_data", None, None),
            (ExcelImportRow, "errors", None, None),
            (DataExport, "file_name", None, None),
            (Alert, "message", None, None),
            (AuditLog, "description", None, None),
            (AuditLog, "metadata", None, None),
            (AuditLog, "original_values", None, None),
            (
                AuditLog,
                "object_id",
                {"object_type": AUDIT_ACCOUNT_TYPE},
                account_reference,
            ),
        ]
        return entries

    # Row values an expected-value function reads besides pk and the field.
    EXPECTED_DEPENDENCIES = {
        (BoxHistoryRevision, "author_label"): ("author_identifier",),
        (SubcultureEvent, "author_name"): ("user_id",),
    }

    # Tables whose rows are deleted entirely; verified empty after the run.
    DELETED_MODELS = (
        UserProfilePhoto,
        AccountSession,
        Session,
        LogEntry,
        AccountInvitation,
        AuthenticationThrottle,
        AutomaticBoxCreationRequest,
        InstitutionStrainCreationRequest,
        AuditJournalProjection,
    )

    @staticmethod
    def _is_cleared(value):
        """NULL, or an empty string, byte string, object or list."""
        if isinstance(value, (bytearray, memoryview)):
            value = bytes(value)
        return value is None or value in ("", b"", {}, [])

    def _verify_no_personal_values(self):
        """Refuse to commit while any inventoried cell holds a retained value.

        SECURITY: an allowlist, not a pattern. Each cell must be cleared or
        equal exactly the value generated for that field and row; a value
        merely shaped like a fake (``Prod`` in a notes field, another row's
        ``Copy-<pk>``, a restored ``!`` password hash) is a retention. Runs
        inside the anonymization transaction, before commit: a failure rolls
        every change back. Counts only are reported, never values.
        """
        problems = 0
        columns = 0
        for model, field, row_filter, expected in self._personal_field_inventory():
            columns += 1
            rows = model._base_manager.all()
            if row_filter:
                rows = rows.filter(**row_filter)
            dependencies = self.EXPECTED_DEPENDENCIES.get((model, field), ())
            for row in rows.values("pk", field, *dependencies).iterator(
                chunk_size=2000
            ):
                value = row[field]
                if self._is_cleared(value):
                    continue
                if expected is None or value != expected(row):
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
