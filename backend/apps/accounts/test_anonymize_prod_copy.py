"""Tests for the anonymize_prod_copy command, with fake data only.

The guards read settings.DATABASES, so the tests override that setting to
simulate a ``*_prodcopy`` target while the actual test connection stays the
isolated SQLite test database. No real data is involved anywhere.

The command only suspends the integrity triggers of the protected groups on
PostgreSQL; test_anonymize_prod_copy_postgres.py covers that path against a
real PostgreSQL test database. SQLite has no per-table trigger switch, so
here the protected groups stay intact, which these tests pin down.
"""

from datetime import timedelta
from io import StringIO
from unittest import mock
from uuid import uuid4

from django.contrib.admin.models import ADDITION, LogEntry
from django.contrib.auth import get_user_model
from django.contrib.contenttypes.models import ContentType
from django.contrib.sessions.models import Session
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase, override_settings
from django.utils import timezone

from apps.accounts.management.commands.anonymize_prod_copy import Command
from apps.accounts.models import (
    AccountInvitation,
    AccountSession,
    AuthenticationThrottle,
    OrganizationMembership,
    UserProfilePhoto,
)
from apps.audit.models import Alert, AuditJournalProjection, AuditLog
from apps.cultures.history_revision_models import BoxHistoryRevision, BoxHistoryStream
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
    TemperatureMeasurement,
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

from .test_profile_photo import flat_jpeg

PROD_COPY_DATABASE = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": "polypbase_prodcopy",
        "HOST": "127.0.0.1",
    }
}
DNA_EVIDENCE_URL = "https://example.invalid/dna-evidence"


@override_settings(DATABASES=PROD_COPY_DATABASE, DEBUG=True)
class AnonymizeProdCopyTests(TestCase):
    def setUp(self):
        self.now = timezone.now()
        self._create_fake_production_data()

    def _create_fake_production_data(self):
        user_model = get_user_model()
        # The third user already holds a fake-looking username and a marker
        # shaped one, so the two-phase rename and the marker suffix loop are
        # both exercised.
        self.user = user_model.objects.create_user(
            username="mlabbe",
            first_name="Marine",
            last_name="Labbé",
            email="marine@example.org",
            password="secret",
        )
        self.other_user = user_model.objects.create_user(
            username="user-1",
            first_name="Étienne",
            last_name="Dupont",
            email="etienne@example.org",
            password="secret",
        )
        self.marker_user = user_model.objects.create_user(
            username="prodcopy-anonymizing-3",
            first_name="Claire",
            last_name="Moreau",
            email="claire@example.org",
            password="secret",
        )

        self.organization = Organization.objects.create(
            name="Aquarium de Paris",
            contact_email="contact@aquarium.example",
            notes="Responsable: Marine Labbé, 06 12 34 56 78",
        )
        self.partner = PartnerInstitution.objects.create(
            name="Station Marine de Wimereux",
            contact_name="Marine Labbé",
            contact_email="marine@example.org",
            notes="Marine manages this partner",
        )
        self.partner_organization = Organization.objects.create(name="Aquarium de Lyon")
        self.agreement = SharingAgreement.objects.create(
            owner_organization=self.organization,
            partner_organization=self.partner_organization,
            notes="Agreed with Marine by email",
        )

        self.membership = OrganizationMembership.objects.create(
            user=self.other_user, organization=self.organization, role="viewer"
        )
        AccountInvitation.objects.create(
            membership=self.membership,
            generation=1,
            issued_at=self.now,
            expires_at=self.now + timedelta(days=1),
        )
        AuthenticationThrottle.objects.create(
            scope="login:ip",
            key_hash="ab" * 32,
            event_count=1,
            window_started_at=self.now,
        )
        Session.objects.create(
            session_key="s" * 32,
            session_data="{}",
            expire_date=self.now + timedelta(days=1),
        )
        LogEntry.objects.create(
            user=self.user,
            content_type=ContentType.objects.get_for_model(self.user),
            object_id=str(self.user.pk),
            object_repr="Marine Labbé",
            action_flag=ADDITION,
            change_message="Added by Marine Labbé",
        )
        self.request = AutomaticBoxCreationRequest.objects.create(
            organization=self.organization,
            actor=self.user,
            request_id=uuid4(),
            cancelled=True,
        )

        self.species = Species.objects.create(
            scientific_name="Aurelia aurita", notes="Identified by Marine Labbé"
        )
        self.origin = Origin.objects.create(
            source_type="field_collection",
            description="Collected by Marine during the dive",
            origin_institution_name="Station Marine de Wimereux",
            technicians="Marine Labbé, Étienne Dupont",
            technique="Scuba collection",
        )
        self.strain = Strain.objects.create(
            species=self.species,
            organization=self.organization,
            code="AUR-1",
            origin=self.origin,
            notes="Strain looked after by Marine",
        )
        self.species_translation = SpeciesTranslation.objects.create(
            species=self.species,
            language_code="fr",
            name="Méduse lune",
            description="Fiche rédigée par Marine",
        )
        self.strain_translation = StrainTranslation.objects.create(
            strain=self.strain,
            language_code="fr",
            name="Souche Atlantique",
            description="Souche suivie par Marine",
        )
        InstitutionStrainCreationRequest.objects.create(
            organization=self.organization,
            actor=self.user,
            request_id=uuid4(),
            intent={"name": "Souche de Marine", "donor_institution": "Marine"},
            strain=self.strain,
        )
        self.zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Armoire froide 1",
            notes="Key held by Marine",
        )
        self.other_zone = ThermalZone.objects.create(
            organization=self.organization, name=" Bac 2 "
        )
        self.box = Box.objects.create(
            organization=self.organization,
            global_code="AUR-2026-001",
            box_number="1",
            strain=self.strain,
            thermal_zone=self.zone,
            notes="Marine checked this box",
            stop_reason="Given to Marine",
        )
        self.child_box = Box.objects.create(
            organization=self.organization,
            global_code="AUR-2026-002",
            box_number="2",
            strain=self.strain,
        )

        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=self.now,
            notes="Marine placed the box here",
        )
        self.origin_location = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone, starts_at=self.now
        )
        self.destination_location = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.other_zone, starts_at=self.now
        )
        self.movement = BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.other_zone,
            user=self.user,
            notes="Marine moved the box",
            kind="unclassified",
        )
        self.subculture = SubcultureEvent.objects.create(
            parent_box=self.box,
            user=self.user,
            event_date=self.now.date(),
            reason="Marine decided to split the culture",
            notes="Marine performed the split",
            author_name="Marine Labbé",
            occurred_at=self.now,
            parent_state_sequence=1,
            parent_polyp_count_before=10,
            allocated_polyp_count=None,
            parent_polyp_count_after=None,
            parent_state_snapshot={"state": "v1"},
        )
        self.legacy_subculture = SubcultureEvent.objects.create(
            parent_box=self.child_box,
            user=self.other_user,
            event_date=self.now.date(),
            reason="Legacy split recorded by Étienne",
            notes="Legacy note from Étienne",
            author_name="Étienne Dupont",
        )
        BoxLineage.objects.create(
            parent_box=self.box,
            child_box=self.child_box,
            notes="Marine recorded the lineage",
        )
        BoxTransfer.objects.create(
            box=self.box,
            from_organization=self.organization,
            to_organization=self.partner_organization,
            user=self.user,
            notes="Marine organized the transfer",
        )
        self.historical_movement = HistoricalBoxMovement.objects.create(
            box=self.box,
            iso_year=2024,
            iso_week=1,
            from_thermal_zone=self.zone,
            to_thermal_zone=self.other_zone,
            origin_location=self.origin_location,
            destination_location=self.destination_location,
            candidate_key="candidate-1",
            plan_fingerprint="d" * 64,
            evidence={"reviewed": True},
            accepted_by=self.user,
            notes="Marine accepted the reconstruction",
        )
        self.dna_validation = BoxDnaValidation.objects.create(
            box=self.box,
            evidence_url="https://files.example.com/marine-labbe-dna",
            created_by=self.user,
            updated_by=self.user,
        )

        self.measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=self.now.date(),
            polyp_count=7,
            notes="Marine saw a healthy culture",
            user=self.user,
        )
        self.observation = Observation.objects.create(
            box=self.box,
            observed_on=self.now.date(),
            notes="Marine observed contamination",
            user=self.user,
        )
        self.salinity = SalinityMeasurement.objects.create(
            thermal_zone=self.zone,
            measured_on=self.now.date(),
            salinity_psu="35.10",
            user=self.user,
            notes="Marine measured the salinity",
        )
        self.anomaly = ThermalAnomaly.objects.create(
            thermal_zone=self.zone,
            starts_at=self.now,
            notes="Marine reported the anomaly",
        )
        self.probe = Probe.objects.create(
            organization=self.organization,
            thermal_zone=self.zone,
            code="SONDE-1",
            probe_type="iminilide",
            location="Bureau de Marine",
            notes="Marine's probe",
            external_serial="IMN-001",
            external_channel=1,
        )
        self.temperature = TemperatureMeasurement.objects.create(
            probe=self.probe,
            measured_at=self.now,
            temperature_c="20.50",
            source="iminilide",
            raw_data={"device_sn": "IMN-001", "readings": [20.5, 20.6]},
            user=self.user,
        )
        self.receipt = MeasurementImportReceipt.objects.create(
            organization=self.organization,
            actor_id=self.user.pk,
            source_sha256="e" * 64,
            source_bytes=b"date,notes\n2026-01-05,Marine saw 12 polyps\n",
            preparation_fingerprint="1" * 64,
            plan_fingerprint="2" * 64,
            preparation={"schema": "v1", "rows": [{"notes": "Marine saw 12 polyps"}]},
            accepted_plan={"plan": True},
            result={"summary": {"create_candidates": 1}, "rows": []},
        )
        self.temperature_receipt = HistoricalTemperatureImportReceipt.objects.create(
            organization=self.organization,
            actor_id=self.user.pk,
            plan_fingerprint="f" * 64,
            snapshot_sha256="3" * 64,
            accepted_plan={"weeks": 1},
            source_archive=b"PK\x03\x04fake-workbook",
            results={"rows": 1},
        )

        self.excel_import = ExcelImport.objects.create(
            organization=self.organization,
            file_name="marine-labbe-measurements.xlsx",
            user=self.user,
            notes="Marine's spreadsheet",
        )
        self.excel_row = ExcelImportRow.objects.create(
            excel_import=self.excel_import,
            row_number=1,
            raw_data={"observer": "Marine Labbé"},
            errors=["bad row reported by Marine"],
        )
        self.data_export = DataExport.objects.create(
            organization=self.organization,
            export_type="inventory",
            file_format="csv",
            filters={"status": "active"},
            user=self.user,
            file_name="inventory.csv",
        )

        self.alert = Alert.objects.create(
            organization=self.organization,
            box=self.box,
            alert_type="other",
            level="info",
            message="Marine noticed something on this box",
            created_by=self.user,
        )
        self.account_audit = AuditLog.objects.create(
            organization=self.organization,
            user=self.user,
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id="mlabbe",
            description="Invitation sent to marine@example.org",
            metadata={
                "valeurs": {"nom": "Marine Labbé", "email": "marine@example.org"}
            },
            original_values={"email": "marine@example.org"},
        )
        self.deleted_account_audit = AuditLog.objects.create(
            organization=self.organization,
            user=self.user,
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id="former-colleague",
            description="Password reset for former-colleague",
        )
        self.box_audit = AuditLog.objects.create(
            organization=self.organization,
            user=self.user,
            action=AuditLog.Action.CREATION,
            object_type="box",
            object_id="AUR-2026-001",
            description="Box created by Marine",
        )

        self.journal_projection = AuditJournalProjection.objects.create(
            audit=self.box_audit,
            action_code="box_created",
            group_code="boxes",
            author_name="Marine Labbé",
            facts={"author": "Marine Labbé"},
            detail_facts={"email": "marine@example.org"},
            comparison={"before": "Marine"},
            search_text="Marine Labbé marine@example.org",
            box=self.box,
            location_name="Armoire froide 1",
        )
        self.transfer_import = BoxTransferImport.objects.create(
            format_version="polypbase-transfer-v1",
            source_transfer_id="42",
            source_organization_name="Aquarium de Lyon",
            source_global_code="AUR-2025-042",
            destination_organization=self.organization,
            created_box=self.child_box,
            imported_by=self.user,
            source_data={"note": "Prepared by Marine Labbé", "polyps": 4},
        )
        session = Session.objects.get(session_key="s" * 32)
        AccountSession.objects.create(
            user=self.user,
            session=session,
            device="desktop",
            browser="firefox",
            os="linux",
            last_activity_at=self.now,
        )
        # An orphan whose session row is already gone: the session link has
        # no database constraint, so deleting the sessions cannot reach it.
        AccountSession.objects.create(
            user=self.other_user,
            session_id="o" * 32,
            device="tablet",
            last_activity_at=self.now,
        )

        self.stream = BoxHistoryStream.objects.create(
            organization=self.organization,
            box=self.box,
            original_box_id=self.box.pk,
        )
        self.revision = BoxHistoryRevision.objects.create(
            stream=self.stream,
            sequence=1,
            author=self.user,
            author_identifier=self.user.pk,
            author_label="Marine Labbé",
            reason="Historical correction",
            source_fingerprint="a" * 64,
            request_fingerprint="b" * 64,
        )

    def _anonymize(self):
        call_command("anonymize_prod_copy")

    # Guards

    def test_refuses_a_database_name_without_the_suffix(self):
        database = {"default": {**PROD_COPY_DATABASE["default"], "NAME": "polypbase"}}
        with override_settings(DATABASES=database):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("must end with '_prodcopy'", str(raised.exception))

    def test_refuses_a_non_local_host(self):
        database = {
            "default": {**PROD_COPY_DATABASE["default"], "HOST": "db.example.org"}
        }
        with override_settings(DATABASES=database):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("must be one of", str(raised.exception))

    def test_refuses_when_debug_is_off(self):
        with override_settings(DEBUG=False):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("DEBUG must be enabled", str(raised.exception))

    # Anonymization

    def test_anonymizes_users_and_deletes_sessions_and_tokens(self):
        self._anonymize()
        user_model = get_user_model()
        for user in (self.user, self.other_user, self.marker_user):
            user.refresh_from_db()
            self.assertEqual(user.username, f"user-{user.pk}")
            self.assertEqual(user.first_name, "Prod")
            self.assertEqual(user.last_name, f"Copy-{user.pk}")
            self.assertEqual(user.email, f"user-{user.pk}@example.invalid")
            self.assertFalse(user.has_usable_password())
            self.assertFalse(user.check_password("secret"))
        self.assertEqual(user_model.objects.count(), 3)
        self.assertEqual(Session.objects.count(), 0)
        self.assertEqual(AccountInvitation.objects.count(), 0)
        self.assertEqual(AuthenticationThrottle.objects.count(), 0)
        self.assertEqual(LogEntry.objects.count(), 0)
        self.assertEqual(AutomaticBoxCreationRequest.objects.count(), 0)
        self.assertTrue(
            OrganizationMembership.objects.filter(pk=self.membership.pk).exists()
        )

    def test_anonymizes_taxonomy_transfer_import_and_journal_gaps(self):
        self._anonymize()
        self.species.refresh_from_db()
        self.assertEqual(self.species.notes, "")
        self.assertEqual(self.species.scientific_name, "Aurelia aurita")
        self.strain.refresh_from_db()
        self.assertEqual(self.strain.notes, "")
        self.assertEqual(self.strain.code, "AUR-1")
        self.assertEqual(self.strain.origin_id, self.origin.pk)
        self.origin.refresh_from_db()
        self.assertEqual(self.origin.description, "")
        self.assertEqual(self.origin.technicians, "")
        self.assertEqual(self.origin.technique, "Scuba collection")
        self.assertEqual(
            self.origin.origin_institution_name, "Station Marine de Wimereux"
        )
        self.species_translation.refresh_from_db()
        self.assertEqual(self.species_translation.description, "")
        self.assertEqual(self.species_translation.name, "Méduse lune")
        self.strain_translation.refresh_from_db()
        self.assertEqual(self.strain_translation.description, "")
        self.assertEqual(self.strain_translation.name, "Souche Atlantique")
        self.assertFalse(InstitutionStrainCreationRequest.objects.exists())
        self.transfer_import.refresh_from_db()
        self.assertEqual(self.transfer_import.source_data, {})
        self.assertEqual(self.transfer_import.source_global_code, "AUR-2025-042")
        self.assertEqual(self.transfer_import.created_box_id, self.child_box.pk)
        self.assertEqual(self.transfer_import.imported_by_id, self.user.pk)
        self.assertFalse(AccountSession.objects.exists())
        self.assertFalse(AuditJournalProjection._base_manager.exists())
        self.assertTrue(AuditLog.objects.filter(pk=self.box_audit.pk).exists())

    def test_deletes_every_profile_photo_without_deleting_its_owner(self):
        for user in (self.user, self.other_user, self.marker_user):
            UserProfilePhoto.objects.create(
                user=user,
                version=uuid4(),
                jpeg=flat_jpeg(),
            )

        self._anonymize()

        self.assertFalse(UserProfilePhoto.objects.exists())
        self.assertCountEqual(
            get_user_model().objects.values_list("pk", flat=True),
            [self.user.pk, self.other_user.pk, self.marker_user.pk],
        )

    def test_anonymizes_organization_and_sharing_contacts(self):
        self._anonymize()
        self.organization.refresh_from_db()
        self.assertEqual(
            self.organization.contact_email,
            f"org-{self.organization.pk}@example.invalid",
        )
        self.assertEqual(self.organization.notes, "")
        self.partner.refresh_from_db()
        self.assertEqual(self.partner.contact_name, f"contact-{self.partner.pk}")
        self.assertEqual(
            self.partner.contact_email,
            f"partner-{self.partner.pk}@example.invalid",
        )
        self.assertEqual(self.partner.notes, "")
        self.agreement.refresh_from_db()
        self.assertEqual(self.agreement.notes, "")

        share = BoxReaderShare.objects.create(
            organization=self.organization,
            box=self.box,
            recipient_email="collegue@example.org",
            mode="frozen",
            schema_version="1",
            selectors={},
            invitation_token_hash="c" * 64,
            invitation_issued_at=self.now,
            invitation_expires_at=self.now + timedelta(days=1),
            access_expires_at=self.now + timedelta(days=30),
            created_by=self.user,
        )
        self._anonymize()
        share.refresh_from_db()
        self.assertEqual(share.recipient_email, f"reader-{share.pk}@example.invalid")
        self.assertIsNone(share.invitation_token_hash)

    def test_clears_free_text_and_fakes_culture_fields(self):
        self._anonymize()
        self.zone.refresh_from_db()
        self.assertEqual(self.zone.notes, "")
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "")
        self.assertEqual(self.box.stop_reason, "")
        for location in BoxLocation.objects.filter(box=self.box):
            self.assertEqual(location.notes, "")
        self.movement.refresh_from_db()
        self.assertEqual(self.movement.notes, "")
        self.assertEqual(BoxLineage.objects.get(parent_box=self.box).notes, "")
        self.assertEqual(BoxTransfer.objects.first().notes, "")
        self.historical_movement.refresh_from_db()
        self.assertEqual(self.historical_movement.notes, "")
        self.dna_validation.refresh_from_db()
        self.assertEqual(self.dna_validation.evidence_url, DNA_EVIDENCE_URL)

    def test_keeps_protected_groups_intact_on_sqlite(self):
        # SQLite offers no per-table trigger switch, so the trigger-protected
        # groups stay intact there and are only reported as left intact; the
        # PostgreSQL suite covers their full anonymization.
        self._anonymize()
        self.subculture.refresh_from_db()
        self.assertEqual(self.subculture.reason, "Marine decided to split the culture")
        self.assertEqual(self.subculture.notes, "Marine performed the split")
        self.assertEqual(self.subculture.author_name, "Marine Labbé")
        self.revision.refresh_from_db()
        self.assertEqual(self.revision.author_label, "Marine Labbé")
        self.assertEqual(self.revision.reason, "Historical correction")
        self.receipt.refresh_from_db()
        self.assertEqual(
            self.receipt.source_bytes,
            b"date,notes\n2026-01-05,Marine saw 12 polyps\n",
        )
        self.assertEqual(
            self.receipt.preparation,
            {"schema": "v1", "rows": [{"notes": "Marine saw 12 polyps"}]},
        )
        self.temperature_receipt.refresh_from_db()
        self.assertEqual(
            self.temperature_receipt.source_archive, b"PK\x03\x04fake-workbook"
        )
        self.assertEqual(self.temperature_receipt.accepted_plan, {"weeks": 1})

        # Legacy rows without occurred_at are correctable by design and are
        # anonymized like every other free-text field.
        self.legacy_subculture.refresh_from_db()
        self.assertEqual(self.legacy_subculture.reason, "")
        self.assertEqual(self.legacy_subculture.notes, "")
        self.assertEqual(
            self.legacy_subculture.author_name, f"user-{self.other_user.pk}"
        )

    def test_clears_measurement_and_probe_fields(self):
        self._anonymize()
        self.measurement.refresh_from_db()
        self.assertEqual(self.measurement.notes, "")
        self.observation.refresh_from_db()
        self.assertEqual(self.observation.notes, "")
        self.salinity.refresh_from_db()
        self.assertEqual(self.salinity.notes, "")
        self.anomaly.refresh_from_db()
        self.assertEqual(self.anomaly.notes, "")
        self.probe.refresh_from_db()
        self.assertEqual(self.probe.notes, "")
        self.assertEqual(self.probe.location, "")
        self.assertEqual(self.probe.external_serial, "")
        self.assertIsNone(self.probe.external_channel)

    def test_clears_export_and_audit_fields(self):
        self._anonymize()
        self.excel_import.refresh_from_db()
        self.assertEqual(
            self.excel_import.file_name, f"import-{self.excel_import.pk}.csv"
        )
        self.assertEqual(self.excel_import.notes, "")
        self.excel_row.refresh_from_db()
        self.assertEqual(self.excel_row.raw_data, {})
        self.assertEqual(self.excel_row.errors, [])
        self.data_export.refresh_from_db()
        self.assertEqual(self.data_export.file_name, "")
        self.assertEqual(self.data_export.filters, {"status": "active"})
        self.alert.refresh_from_db()
        self.assertEqual(self.alert.message, "")

        self.account_audit.refresh_from_db()
        self.assertEqual(self.account_audit.object_id, f"user-{self.user.pk}")
        self.assertEqual(self.account_audit.description, "")
        self.assertEqual(self.account_audit.metadata, {})
        self.assertEqual(self.account_audit.original_values, {})
        self.deleted_account_audit.refresh_from_db()
        self.assertEqual(self.deleted_account_audit.object_id, "")
        self.box_audit.refresh_from_db()
        self.assertEqual(self.box_audit.object_id, "AUR-2026-001")
        self.assertEqual(self.box_audit.description, "")

    def test_keeps_scientific_data_and_ids(self):
        counts_before = {
            "boxes": Box.objects.count(),
            "measurements": BiologicalMeasurement.objects.count(),
            "temperatures": TemperatureMeasurement.objects.count(),
            "lineages": BoxLineage.objects.count(),
            "movements": BoxMovement.objects.count(),
            "locations": BoxLocation.objects.count(),
            "revisions": BoxHistoryRevision.objects.count(),
        }
        ids_before = {
            "box": self.box.pk,
            "measurement": self.measurement.pk,
            "temperature": self.temperature.pk,
            "strain": self.strain.pk,
            "species": self.species.pk,
            "revision": self.revision.pk,
        }
        self._anonymize()
        self.box.refresh_from_db()
        self.assertEqual(self.box.global_code, "AUR-2026-001")
        self.assertEqual(self.box.box_number, "1")
        self.assertEqual(self.box.strain_id, ids_before["strain"])
        self.assertEqual(self.box.organization_id, self.organization.pk)
        self.organization.refresh_from_db()
        self.assertEqual(self.organization.name, "Aquarium de Paris")
        self.strain.refresh_from_db()
        self.species.refresh_from_db()
        self.assertEqual(self.species.scientific_name, "Aurelia aurita")
        self.assertEqual(self.strain.code, "AUR-1")
        self.measurement.refresh_from_db()
        self.assertEqual(self.measurement.polyp_count, 7)
        self.assertEqual(self.measurement.measured_on, self.now.date())
        self.temperature.refresh_from_db()
        self.assertEqual(str(self.temperature.temperature_c), "20.50")
        self.assertEqual(
            self.temperature.raw_data,
            {"device_sn": "IMN-001", "readings": [20.5, 20.6]},
        )
        self.historical_movement.refresh_from_db()
        self.assertEqual(self.historical_movement.evidence, {"reviewed": True})
        self.assertEqual(Box.objects.count(), counts_before["boxes"])
        self.assertEqual(
            BiologicalMeasurement.objects.count(), counts_before["measurements"]
        )
        self.assertEqual(
            TemperatureMeasurement.objects.count(), counts_before["temperatures"]
        )
        self.assertEqual(BoxLineage.objects.count(), counts_before["lineages"])
        self.assertEqual(BoxMovement.objects.count(), counts_before["movements"])
        self.assertEqual(BoxLocation.objects.count(), counts_before["locations"])
        self.assertEqual(BoxHistoryRevision.objects.count(), counts_before["revisions"])
        self.assertEqual(self.box.pk, ids_before["box"])
        self.assertEqual(self.measurement.pk, ids_before["measurement"])
        self.assertEqual(self.temperature.pk, ids_before["temperature"])
        self.assertEqual(self.revision.pk, ids_before["revision"])

    def test_is_idempotent(self):
        self._anonymize()
        first = self._full_state()
        self._anonymize()
        self.assertEqual(self._full_state(), first)

    def test_prints_counts_only(self):
        output = StringIO()
        call_command("anonymize_prod_copy", stdout=output)
        lines = output.getvalue().strip().splitlines()
        self.assertEqual(lines[-1], "Production copy anonymized.")
        for line in lines[:-1]:
            self.assertRegex(line, r"^[a-zA-Z0-9 ]+: \d+$")
        text = "\n".join(lines)
        for secret in (
            "marine@example.org",
            "Labbé",
            "AUR-2026-001",
            "IMN-001",
            "secret",
        ):
            self.assertNotIn(secret, text)

    def test_verification_catches_a_retained_user_value_and_rolls_back(self):
        # Simulate a step that failed to anonymize: the original personal
        # values must be detected inside the transaction and rolled back.
        with mock.patch.object(Command, "_anonymize_users", lambda self: 0):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("post-anonymization check", str(raised.exception))
        self.assertNotIn("marine@example.org", str(raised.exception))
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.assertEqual(self.user.email, "marine@example.org")
        self.assertTrue(Session.objects.exists())

    def test_verification_catches_a_value_retained_in_another_column(self):
        # The same distinct synthetic secret sits in an email and in a
        # free-text field; skipping the cultures step must still be caught.
        self.box.notes = "reach marine@example.org for the transfer"
        self.box.save(update_fields=["notes"])
        with mock.patch.object(Command, "_anonymize_cultures", lambda self: []):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("post-anonymization check", str(raised.exception))
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "reach marine@example.org for the transfer")
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")

    def _anonymize_then(self, step, damage):
        """Run the command with ``damage()`` applied right after ``step``."""
        original = getattr(Command, step)

        def damaged(command):
            result = original(command)
            damage()
            return result

        with mock.patch.object(Command, step, damaged):
            with self.assertRaises(CommandError) as raised:
                self._anonymize()
        self.assertIn("post-anonymization check", str(raised.exception))

    def test_verification_catches_fake_shaped_values_in_cleared_columns(self):
        # "Prod" and "!..." were excluded by the former fake-value pattern;
        # in a cleared column they are retentions.
        self.box.notes = "Prod"
        self.box.save(update_fields=["notes"])
        self.measurement.notes = "!call Marine"
        self.measurement.save()
        with mock.patch.object(Command, "_anonymize_cultures", lambda self: []):
            with self.assertRaises(CommandError):
                self._anonymize()
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Prod")
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")

    def test_verification_catches_another_rows_fake(self):
        other_pk = self.user.pk + 1000
        self._anonymize_then(
            "_anonymize_users",
            lambda: (
                get_user_model()
                .objects.filter(pk=self.user.pk)
                .update(last_name=f"Copy-{other_pk}")
            ),
        )
        self.user.refresh_from_db()
        self.assertEqual(self.user.last_name, "Labbé")

    def test_verification_catches_a_retained_unusable_password(self):
        # The restored hash is already unusable ("!..."); losing the
        # password write must still be caught, since only the exact value
        # generated for this run is accepted.
        self.user.set_unusable_password()
        self.user.save()
        restored = self.user.password
        self._anonymize_then(
            "_anonymize_users",
            lambda: (
                get_user_model()
                .objects.filter(pk=self.user.pk)
                .update(password=restored)
            ),
        )
        self.user.refresh_from_db()
        self.assertEqual(self.user.password, restored)
        self.assertEqual(self.user.username, "mlabbe")

    def test_verification_covers_account_audit_object_ids(self):
        for retained in ("mlabbe", "user-999999"):
            with self.subTest(retained=retained):
                self._anonymize_then(
                    "_anonymize_users",
                    lambda value=retained: AuditLog.objects.filter(
                        pk=self.account_audit.pk
                    ).update(object_id=value),
                )
                self.account_audit.refresh_from_db()
                self.assertEqual(self.account_audit.object_id, "mlabbe")

    def test_verification_refuses_a_reference_remapped_to_another_users_fake(self):
        # User A's audit entry ends up holding user B's fake username, which
        # is a valid fake of an existing user but not A's: it must fail and
        # roll everything back.
        self._anonymize_then(
            "_anonymize_users",
            lambda: AuditLog.objects.filter(pk=self.account_audit.pk).update(
                object_id=f"user-{self.marker_user.pk}"
            ),
        )
        self.account_audit.refresh_from_db()
        self.assertEqual(self.account_audit.object_id, "mlabbe")
        self.user.refresh_from_db()
        self.assertEqual(self.user.username, "mlabbe")
        self.assertTrue(Session.objects.exists())

    def test_clears_a_fake_shaped_reference_that_matches_no_username(self):
        # "user-<pk>" of an existing user, but no user had that username at
        # the start: the reference must be cleared, not kept.
        stray = AuditLog.objects.create(
            organization=self.organization,
            user=self.user,
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id=f"user-{self.marker_user.pk}",
        )
        self._anonymize()
        stray.refresh_from_db()
        self.assertEqual(stray.object_id, "")
        self.account_audit.refresh_from_db()
        self.assertEqual(self.account_audit.object_id, f"user-{self.user.pk}")

    def _full_state(self):
        state = {
            "users": [
                (
                    *user,
                    get_user_model().objects.get(pk=user[0]).has_usable_password(),
                )
                for user in get_user_model()
                .objects.order_by("pk")
                .values_list("pk", "username", "first_name", "last_name", "email")
            ],
            "memberships": list(
                OrganizationMembership.objects.order_by("pk").values_list("pk", "role")
            ),
            "organizations": list(
                Organization.objects.order_by("pk").values_list(
                    "pk", "name", "contact_email", "notes"
                )
            ),
            "partners": list(
                PartnerInstitution.objects.order_by("pk").values_list(
                    "pk", "name", "contact_name", "contact_email", "notes"
                )
            ),
            "boxes": list(
                Box.objects.order_by("pk").values_list(
                    "pk", "global_code", "box_number", "notes", "stop_reason"
                )
            ),
            "measurements": list(
                BiologicalMeasurement.objects.order_by("pk").values_list(
                    "pk", "polyp_count", "notes"
                )
            ),
            "temperatures": list(
                TemperatureMeasurement.objects.order_by("pk").values_list(
                    "pk", "temperature_c", "raw_data"
                )
            ),
            "subcultures": list(
                SubcultureEvent.objects.order_by("pk").values_list(
                    "pk", "occurred_at", "reason", "notes", "author_name"
                )
            ),
            "probes": list(
                Probe.objects.order_by("pk").values_list(
                    "pk", "notes", "location", "external_serial", "external_channel"
                )
            ),
            "receipts": list(
                MeasurementImportReceipt.objects.order_by("pk").values_list(
                    "pk",
                    "source_sha256",
                    "source_bytes",
                    "preparation",
                    "accepted_plan",
                    "result",
                )
            ),
            "temperature_receipts": list(
                HistoricalTemperatureImportReceipt.objects.order_by("pk").values_list(
                    "pk",
                    "plan_fingerprint",
                    "source_archive",
                    "accepted_plan",
                    "results",
                )
            ),
            "audit": list(
                AuditLog.objects.order_by("pk").values_list(
                    "pk",
                    "object_type",
                    "object_id",
                    "description",
                    "metadata",
                    "original_values",
                )
            ),
            "revisions": list(
                BoxHistoryRevision.objects.order_by("pk").values_list(
                    "pk",
                    "sequence",
                    "author_identifier",
                    "author_label",
                    "reason",
                    "source_fingerprint",
                )
            ),
            "shares": list(
                BoxReaderShare.objects.order_by("pk").values_list(
                    "pk", "recipient_email", "invitation_token_hash"
                )
            ),
            "species": list(Species.objects.order_by("pk").values_list("pk", "notes")),
            "strains": list(
                Strain.objects.order_by("pk").values_list("pk", "code", "notes")
            ),
            "origins": list(
                Origin.objects.order_by("pk").values_list(
                    "pk", "description", "technicians", "technique"
                )
            ),
            "transfer_imports": list(
                BoxTransferImport.objects.order_by("pk").values_list(
                    "pk", "source_global_code", "source_data"
                )
            ),
        }
        return state
