"""Anonymize a restored production copy in place.

SECURITY: this command rewrites personal and secret data of a restored
production backup. It refuses to run unless the configured database name ends
with ``_prodcopy``, the database host is loopback and DEBUG is enabled, so it
can never target the shared local database, production or Neon. It prints
counts only, never row contents.

Three groups are protected by database integrity triggers and stay intact,
personal fields included; the command counts them as "left intact" and they
are documented as residuals in docs/operations/local-prod-copy.md:
quantitative subculture events (``occurred_at`` set), history revisions
(including ``author_label``), and accepted import receipts (raw source
bytes and plans). The full field inventory (model.field and the action
applied) lives in the same guide.
"""

from django.conf import settings
from django.contrib.admin.models import LogEntry
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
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
        " scientific data and ids. Refuses to run unless the database name ends"
        " with '_prodcopy', the host is local and DEBUG is on. Prints counts only."
    )

    def handle(self, *args, **options):
        require_prod_copy_target()
        with transaction.atomic():
            counts = self._anonymize()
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
        counts.extend(self._anonymize_history_revisions())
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
                "quantitative subculture events left intact",
                SubcultureEvent.objects.filter(occurred_at__isnull=False).count(),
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

        INVARIANT: quantitative subculture history (``occurred_at`` set) is
        protected by database triggers on both vendors and stays intact,
        personal fields included; those rows are reported as left intact.
        Legacy rows without ``occurred_at`` are correctable by design, so only
        their author name, a personal snapshot, is faked here.
        """
        legacy = SubcultureEvent.objects.filter(occurred_at__isnull=True)
        faked = 0
        for user_id in (
            legacy.exclude(user=None).values_list("user_id", flat=True).distinct()
        ):
            faked += legacy.filter(user_id=user_id).update(
                author_name=f"user-{user_id}"
            )
        faked += legacy.filter(user=None).update(author_name="")
        return faked

    def _anonymize_history_revisions(self):
        """Report immutable history revisions instead of rewriting them.

        INVARIANT: history revisions are immutable through both the default
        manager and database triggers, which also protect the author label.
        History is scientific data this command must keep, so the revisions
        are only counted; ``author_label`` may still hold a real name and is
        documented as a residual in docs/operations/local-prod-copy.md.
        """
        return [
            (
                "history revisions left intact",
                BoxHistoryRevision.objects.count(),
            )
        ]

    def _anonymize_measurements(self):
        # INVARIANT: accepted import receipts are immutable through both the
        # default manager and database triggers. Their raw payloads can hold
        # free-text observer names, but they cannot be rewritten or deleted
        # without breaking the integrity guards, so they are only counted and
        # documented as residual personal data in the local prod copy guide.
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
            (
                "measurement import receipts left intact",
                MeasurementImportReceipt.objects.count(),
            ),
            (
                "historical temperature receipts left intact",
                HistoricalTemperatureImportReceipt.objects.count(),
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
    def _clear_text(manager, field):
        """Empty a free-text field without touching NULL values.

        INVARIANT: only null means missing. Rows holding NULL keep NULL; rows
        with content become empty strings, the anonymized state. Passing the
        base manager skips immutability guards deliberately: those protect
        the live history, which this command never runs against.
        """
        return manager.exclude(**{field: ""}).update(**{field: ""})
