"""Tests for the institution creation service, command, audit, and empty-institution APIs."""

from decimal import Decimal
from io import StringIO
import json
from unittest.mock import patch
import uuid

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import (
    get_authorized_organization_ids,
    user_can_administer_organization,
    user_can_write_lab_data,
)
from apps.audit.journal_api import _author_key
from apps.audit.models import AuditLog
from apps.cultures.data_health import run_data_health
from apps.cultures.models import Box, LocationBlock, ThermalZone
from apps.measurements.models import Probe
from apps.taxonomy.countries import ISO_3166_ALPHA2_CODES
from apps.taxonomy.models import (
    BiologicalProvenance,
    InstitutionSpecies,
    OrganizationProvenanceCode,
    OrganizationSpeciesCode,
    Species,
    Strain,
)

from .calendar import institution_zone
from .institution_creation import (
    InstitutionCreationInvalid,
    create_institution,
    validate_institution_creation,
)
from .models import Organization


class InstitutionCreationServiceTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.existing = Organization.objects.create(
            name="Existing Aquarium",
            city="Paris",
            country="France",
            time_zone="Europe/Paris",
            temperature_watch_threshold_c=Decimal("0.6"),
            temperature_out_threshold_c=Decimal("1.8"),
        )
        self.existing_zone = ThermalZone.objects.create(
            organization=self.existing,
            name="Existing cabinet",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        self.existing_species = Species.objects.create(
            scientific_name="Aurelia existing"
        )
        InstitutionSpecies.objects.create(
            organization=self.existing,
            species=self.existing_species,
            scientific_name="Aurelia existing",
        )
        self.existing_strain = Strain.objects.create(
            organization=self.existing,
            species=self.existing_species,
            code="EXS-PAR-1",
        )
        Box.objects.create(
            organization=self.existing,
            strain=self.existing_strain,
            global_code="EXS-PAR-1.001",
            box_number="001",
            thermal_zone=self.existing_zone,
        )
        self.existing_admin = user_model.objects.create_user(
            username="existing-admin",
            email="existing-admin@example.invalid",
            first_name="Elen",
            last_name="Existing",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=self.existing_admin,
            organization=self.existing,
            role=OrganizationMembership.Role.ADMIN,
        )
        self.actor = user_model.objects.create_user(
            username="platform-creator",
            email="platform-creator@example.invalid",
            first_name="Cora",
            last_name="Creator",
            password="secret",
        )
        self.superuser = user_model.objects.create_superuser(
            username="platform-operator",
            email="platform-operator@example.invalid",
            first_name="Otto",
            last_name="Operator",
            password="secret",
        )

    def test_valid_creation_creates_empty_isolated_institution_and_audit(self):
        organization = create_institution(
            name="  Pacific Marine Station  ",
            city="  Tokyo  ",
            country=" jp ",
            time_zone="Asia/Tokyo",
            actor=self.actor,
        )
        organization.refresh_from_db()

        self.assertEqual(organization.name, "Pacific Marine Station")
        self.assertEqual(organization.city, "Tokyo")
        self.assertEqual(organization.country, "JP")
        self.assertIn(organization.country, ISO_3166_ALPHA2_CODES)
        self.assertEqual(organization.time_zone, "Asia/Tokyo")
        self.assertEqual(institution_zone(organization).key, "Asia/Tokyo")
        self.assertTrue(organization.is_active)
        self.assertIsNone(organization.slug)
        self.assertEqual(organization.contact_email, "")
        self.assertEqual(organization.notes, "")
        self.assertIsInstance(organization.portable_id, uuid.UUID)
        self.assertNotEqual(organization.portable_id, self.existing.portable_id)
        self.assertEqual(organization.temperature_watch_threshold_c, Decimal("0.5"))
        self.assertEqual(organization.temperature_out_threshold_c, Decimal("1.5"))

        # Nothing is copied from the existing institution and no member is created.
        self.assertFalse(
            OrganizationMembership.objects.filter(organization=organization).exists()
        )
        self.assertFalse(ThermalZone.objects.filter(organization=organization).exists())
        self.assertFalse(
            LocationBlock.objects.filter(organization=organization).exists()
        )
        self.assertFalse(
            InstitutionSpecies.objects.filter(organization=organization).exists()
        )
        self.assertFalse(
            OrganizationSpeciesCode.objects.filter(organization=organization).exists()
        )
        self.assertFalse(
            OrganizationProvenanceCode.objects.filter(
                organization=organization
            ).exists()
        )
        self.assertFalse(Strain.objects.filter(organization=organization).exists())
        self.assertFalse(Box.objects.filter(organization=organization).exists())
        self.assertFalse(Probe.objects.filter(organization=organization).exists())

        # Existing institution and its settings stay unchanged.
        self.existing.refresh_from_db()
        self.assertEqual(self.existing.time_zone, "Europe/Paris")
        self.assertEqual(self.existing.temperature_watch_threshold_c, Decimal("0.6"))
        self.assertEqual(self.existing.temperature_out_threshold_c, Decimal("1.8"))

        # Creation is audited inside the new institution and names the actor.
        audit = AuditLog.objects.get(organization=organization)
        self.assertEqual(audit.user_id, self.actor.pk)
        self.assertEqual(audit.action, AuditLog.Action.CREATION)
        self.assertEqual(audit.object_type, "organization")
        self.assertEqual(audit.object_id, str(organization.pk))
        self.assertEqual(audit.metadata["event"], "institution_created")
        self.assertEqual(
            audit.metadata["catalogue_action"],
            {
                "code": "institution_created",
                "fact_schema_version": 1,
                "facts": {},
            },
        )
        self.assertEqual(
            audit.metadata["valeurs"],
            {
                "nom": "Pacific Marine Station",
                "ville": "Tokyo",
                "pays": "JP",
                "time_zone": "Asia/Tokyo",
            },
        )

    def test_invalid_values_are_rejected_without_writing(self):
        valid = {
            "name": "Atlantic Marine Lab",
            "city": "Brest",
            "country": "FR",
            "time_zone": "Europe/Paris",
        }
        cases = [
            ({"name": None}, {"name": "required"}),
            ({"name": ""}, {"name": "required"}),
            ({"name": "   "}, {"name": "required"}),
            ({"name": 123}, {"name": "invalid"}),
            ({"name": "Line1\nLine2"}, {"name": "invalid"}),
            ({"name": "Bad\x00Name"}, {"name": "invalid"}),
            ({"name": "A" * 151}, {"name": "too_long"}),
            ({"city": None}, {"city": "required"}),
            ({"city": ""}, {"city": "required"}),
            ({"city": "   "}, {"city": "required"}),
            ({"city": True}, {"city": "invalid"}),
            ({"city": "City\tTab"}, {"city": "invalid"}),
            ({"city": "B" * 121}, {"city": "too_long"}),
            ({"country": None}, {"country": "required"}),
            ({"country": ""}, {"country": "required"}),
            ({"country": "   "}, {"country": "required"}),
            ({"country": "France"}, {"country": "invalid"}),
            ({"country": "XX"}, {"country": "invalid"}),
            ({"country": 42}, {"country": "invalid"}),
            ({"time_zone": None}, {"time_zone": "required"}),
            ({"time_zone": ""}, {"time_zone": "required"}),
            ({"time_zone": "   "}, {"time_zone": "required"}),
            ({"time_zone": "Mars/Olympus"}, {"time_zone": "invalid_time_zone"}),
            ({"time_zone": "+09:00"}, {"time_zone": "invalid_time_zone"}),
            ({"time_zone": "../UTC"}, {"time_zone": "invalid_time_zone"}),
            ({"time_zone": "localtime"}, {"time_zone": "invalid_time_zone"}),
            ({"time_zone": "right/UTC"}, {"time_zone": "invalid_time_zone"}),
            ({"time_zone": " Asia/Tokyo "}, {"time_zone": "invalid_time_zone"}),
        ]

        for overrides, expected_errors in cases:
            with self.subTest(overrides=overrides):
                with self.assertRaises(InstitutionCreationInvalid) as raised:
                    create_institution(**(valid | overrides), actor=self.actor)
                self.assertEqual(raised.exception.errors, expected_errors)

        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())

    def test_invalid_actor_is_rejected_without_writing(self):
        user_model = get_user_model()
        unsaved = user_model(
            username="unsaved-actor",
            email="unsaved@example.invalid",
            is_active=True,
        )
        inactive = user_model.objects.create_user(
            username="inactive-actor",
            email="inactive@example.invalid",
            is_active=False,
        )
        for actor, expected_code in (
            (None, "required"),
            ("not-a-user", "invalid"),
            (unsaved, "invalid"),
            (inactive, "inactive"),
        ):
            with self.subTest(actor=actor):
                with self.assertRaises(InstitutionCreationInvalid) as raised:
                    create_institution(
                        name="Rejected Actor Lab",
                        city="Lyon",
                        country="FR",
                        time_zone="Europe/Paris",
                        actor=actor,
                    )
                self.assertEqual(raised.exception.errors, {"actor": expected_code})

        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())

    def test_duplicate_name_is_refused_clearly(self):
        for duplicate_name in (
            "Existing Aquarium",
            "  Existing Aquarium  ",
            "existing aquarium",
        ):
            with self.subTest(duplicate_name=duplicate_name):
                with self.assertRaises(InstitutionCreationInvalid) as raised:
                    create_institution(
                        name=duplicate_name,
                        city="Brest",
                        country="FR",
                        time_zone="Europe/Paris",
                        actor=self.actor,
                    )
                self.assertEqual(raised.exception.errors, {"name": "duplicate"})
                with self.assertRaises(InstitutionCreationInvalid) as dry_raised:
                    validate_institution_creation(
                        name=duplicate_name,
                        city="Brest",
                        country="FR",
                        time_zone="Europe/Paris",
                    )
                self.assertEqual(dry_raised.exception.errors, {"name": "duplicate"})

        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())

    def test_rollback_on_audit_failure(self):
        with patch(
            "apps.organizations.institution_creation.write_institution_created",
            side_effect=RuntimeError("Audit unavailable"),
        ):
            with self.assertRaisesMessage(RuntimeError, "Audit unavailable"):
                create_institution(
                    name="Rolled Back Lab",
                    city="Marseille",
                    country="FR",
                    time_zone="Europe/Paris",
                    actor=self.actor,
                )

        self.assertFalse(Organization.objects.filter(name="Rolled Back Lab").exists())
        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())

    def test_actor_gets_no_membership_or_access(self):
        organization = create_institution(
            name="Isolated Lab",
            city="Osaka",
            country="JP",
            time_zone="Asia/Tokyo",
            actor=self.actor,
        )

        self.assertFalse(
            OrganizationMembership.objects.filter(
                user=self.actor, organization=organization
            ).exists()
        )
        self.assertNotIn(organization.pk, get_authorized_organization_ids(self.actor))
        self.assertFalse(user_can_administer_organization(self.actor, organization))
        self.assertFalse(user_can_write_lab_data(self.actor, organization))

        client = APIClient()
        client.force_login(self.actor)
        headers = {"HTTP_X_ORGANIZATION_ID": str(organization.pk)}
        for route in (
            reverse("api_institution_settings"),
            reverse("api_box_list"),
            reverse("api_thermal_zone_list"),
            reverse("api_account_members"),
            reverse("api_account_audit_journal"),
            reverse("api_profile_journal"),
        ):
            with self.subTest(route=route):
                response = client.get(route, **headers)
                self.assertEqual(response.status_code, 403)

    def test_time_zone_is_locked_after_creation(self):
        organization = create_institution(
            name="Locked Zone Lab",
            city="Tokyo",
            country="JP",
            time_zone="Asia/Tokyo",
            actor=self.actor,
        )
        organization.time_zone = "Europe/Paris"
        with self.assertRaises(ValidationError) as save_error:
            organization.save()
        self.assertEqual(save_error.exception.code, "time_zone_locked")

        with self.assertRaises(ValidationError) as update_error:
            Organization.objects.filter(pk=organization.pk).update(
                time_zone="Europe/Paris"
            )
        self.assertEqual(update_error.exception.code, "time_zone_locked")

        admin_user = get_user_model().objects.create_user(
            username="locked-zone-admin",
            email="locked-zone-admin@example.invalid",
            first_name="Aki",
            last_name="Admin",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=admin_user,
            organization=organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        client = APIClient()
        client.force_login(admin_user)
        response = client.put(
            reverse("api_institution_settings"),
            {
                "time_zone": "Europe/Paris",
                "temperature_watch_threshold_c": "0.5",
                "temperature_out_threshold_c": "1.5",
            },
            format="json",
            HTTP_X_ORGANIZATION_ID=str(organization.pk),
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["code"], "time_zone_locked")

        organization.refresh_from_db()
        self.assertEqual(organization.time_zone, "Asia/Tokyo")

    def test_admin_journal_names_actor_without_leaking_other_nonmember_rows(self):
        organization = create_institution(
            name="Audited Lab",
            city="Sendai",
            country="JP",
            time_zone="Asia/Tokyo",
            actor=self.actor,
        )
        admin_user = get_user_model().objects.create_user(
            username="audited-admin",
            email="audited-admin@example.invalid",
            first_name="Ada",
            last_name="Admin",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=admin_user,
            organization=organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        client = APIClient()
        client.force_login(admin_user)
        response = client.get(
            f"{reverse('api_account_audit_journal')}?period=all",
            HTTP_X_ORGANIZATION_ID=str(organization.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        payload = response.json()
        self.assertEqual(payload["total_count"], 1)
        row = payload["results"][0]
        self.assertEqual(row["action_code"], "institution_created")
        self.assertEqual(row["group"], "references")
        self.assertEqual(row["sentence_key"], "auditDescriptionOrganizationCreated")
        self.assertEqual(
            row["person"],
            {
                "name": "Cora Creator",
                "key": _author_key(organization.pk, self.actor.pk),
                "photo_url": None,
            },
        )
        self.assertNotIn(self.actor.email, json.dumps(payload))
        self.assertEqual(payload["people"], [{"name": "Cora Creator"}])

        # A creator without both name fields never falls back to email or username.
        nameless = get_user_model().objects.create_user(
            username="nameless-creator",
            email="nameless-creator@example.invalid",
            password="secret",
        )
        other_org = create_institution(
            name="Nameless Actor Lab",
            city="Kobe",
            country="JP",
            time_zone="Asia/Tokyo",
            actor=nameless,
        )
        OrganizationMembership.objects.create(
            user=admin_user,
            organization=other_org,
            role=OrganizationMembership.Role.ADMIN,
        )
        other_response = client.get(
            f"{reverse('api_account_audit_journal')}?period=all",
            HTTP_X_ORGANIZATION_ID=str(other_org.pk),
        )
        self.assertEqual(other_response.status_code, 200, other_response.content)
        other_payload = other_response.json()
        self.assertEqual(
            other_payload["results"][0]["person"],
            {"label_key": "auditPersonUnknownAuthor", "photo_url": None},
        )
        self.assertNotIn(nameless.email, json.dumps(other_payload))
        self.assertNotIn(nameless.username, json.dumps(other_payload))

    def test_member_apis_and_data_health_work_on_empty_institution(self):
        organization = create_institution(
            name="Empty Ready Lab",
            city="Brest",
            country="FR",
            time_zone="America/New_York",
            actor=self.superuser,
        )
        user_model = get_user_model()
        admin_user = user_model.objects.create_user(
            username="empty-admin",
            email="empty-admin@example.invalid",
            first_name="Nora",
            last_name="Admin",
            password="secret",
        )
        viewer_user = user_model.objects.create_user(
            username="empty-viewer",
            email="empty-viewer@example.invalid",
            first_name="Vero",
            last_name="Viewer",
            password="secret",
        )
        technician_user = user_model.objects.create_user(
            username="empty-tech",
            email="empty-tech@example.invalid",
            first_name="Timo",
            last_name="Tech",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=admin_user,
            organization=organization,
            role=OrganizationMembership.Role.ADMIN,
            is_responsable=True,
        )
        OrganizationMembership.objects.create(
            user=technician_user,
            organization=organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        OrganizationMembership.objects.create(
            user=viewer_user,
            organization=organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        headers = {"HTTP_X_ORGANIZATION_ID": str(organization.pk)}

        viewer_client = APIClient()
        viewer_client.force_login(viewer_user)
        for route in (
            reverse("api_profile"),
            reverse("api_dashboard"),
            reverse("api_overview_active_boxes"),
            reverse("api_box_list"),
            reverse("api_thermal_zone_list"),
            reverse("api_location_block_list"),
            reverse("api_institution_settings"),
            f"{reverse('api_profile_journal')}?period=all",
            reverse("api_export_options"),
            reverse("api_export_eligible_boxes"),
        ):
            with self.subTest(role="viewer", route=route):
                response = viewer_client.get(route, **headers)
                self.assertEqual(response.status_code, 200, response.content)

        tech_client = APIClient()
        tech_client.force_login(technician_user)
        for route in (
            reverse("api_taxonomy_biological_provenances"),
            reverse("api_taxonomy_provenance_codes"),
            reverse("api_taxonomy_species_codes"),
            reverse("api_taxonomy_references"),
            reverse("api_box_automatic_strains"),
        ):
            with self.subTest(role="lab_technician", route=route):
                response = tech_client.get(route, **headers)
                self.assertEqual(response.status_code, 200, response.content)

        settings_payload = viewer_client.get(
            reverse("api_institution_settings"), **headers
        ).json()
        self.assertEqual(settings_payload["time_zone"], "America/New_York")
        self.assertFalse(settings_payload["can_edit"])

        boxes_payload = viewer_client.get(reverse("api_box_list"), **headers).json()
        self.assertEqual(boxes_payload["results"], [])

        admin_client = APIClient()
        admin_client.force_login(admin_user)
        for route in (
            reverse("api_account_members"),
            reverse("api_account_invitations"),
            f"{reverse('api_account_audit_journal')}?period=all",
            reverse("api_admin_institution_species"),
            reverse("api_admin_box_inventory"),
            reverse("api_admin_lineage_suggestions"),
            reverse("api_box_donation_destinations"),
            reverse("api_box_donation_incoming"),
            reverse("api_box_donation_outgoing"),
        ):
            with self.subTest(role="admin", route=route):
                response = admin_client.get(route, **headers)
                self.assertEqual(response.status_code, 200, response.content)

        # Shared biological provenances must not appear without an institutional link.
        BiologicalProvenance.objects.create(name="Foreign coast")
        self.assertEqual(
            tech_client.get(
                reverse("api_taxonomy_biological_provenances"), **headers
            ).json(),
            [],
        )

        # Admin journal shows the creation audit with the superuser operator's name.
        journal = admin_client.get(
            f"{reverse('api_account_audit_journal')}?period=all", **headers
        ).json()
        self.assertEqual(journal["total_count"], 1)
        self.assertEqual(journal["results"][0]["action_code"], "institution_created")
        self.assertEqual(
            journal["results"][0]["person"],
            {
                "name": "Otto Operator",
                "key": _author_key(organization.pk, self.superuser.pk),
                "photo_url": None,
            },
        )

        # Data health checks succeed cleanly on the new empty institution.
        report = run_data_health(organization_id=organization.pk)
        self.assertEqual(report["summary"]["status"], "OK")
        self.assertEqual(report["summary"]["failing"], 0)
        self.assertEqual(report["summary"]["warnings"], 0)


class CreateInstitutionCommandTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.existing = Organization.objects.create(
            name="Existing Command Lab",
            city="Paris",
            country="France",
            time_zone="Europe/Paris",
        )
        self.superuser = user_model.objects.create_superuser(
            username="cmd-super-actor",
            email="cmd-super-actor@example.invalid",
            first_name="Sora",
            last_name="Superuser",
        )
        self.regular_user = user_model.objects.create_user(
            username="cmd-regular-actor",
            email="cmd-regular-actor@example.invalid",
            first_name="Rina",
            last_name="Regular",
        )
        self.inactive_superuser = user_model.objects.create_superuser(
            username="cmd-inactive-super",
            email="cmd-inactive-super@example.invalid",
            first_name="Ina",
            last_name="Inactive",
        )
        self.inactive_superuser.is_active = False
        self.inactive_superuser.save(update_fields=["is_active"])

    def _run(self, *, apply=False, **overrides):
        params = {
            "name": "Nordic Marine Lab",
            "city": "Bergen",
            "country": "NO",
            "time_zone": "Europe/Oslo",
            "actor_user_id": self.superuser.id,
        } | overrides
        args = [
            "--name",
            str(params["name"]),
            "--city",
            str(params["city"]),
            "--country",
            str(params["country"]),
            "--time-zone",
            str(params["time_zone"]),
            "--actor-user-id",
            str(params["actor_user_id"]),
        ]
        if apply:
            args.append("--apply")
        stdout = StringIO()
        call_command("create_institution", *args, stdout=stdout)
        return stdout.getvalue()

    def _assert_no_personal_data(self, output):
        for secret in (
            self.superuser.email,
            self.superuser.username,
            self.superuser.first_name,
            self.superuser.last_name,
        ):
            self.assertNotIn(secret, output)

    def test_dry_run_is_default_and_writes_nothing(self):
        output = self._run()

        self.assertIn("DRY RUN", output)
        self.assertIn("Nordic Marine Lab", output)
        self.assertIn("Europe/Oslo", output)
        self._assert_no_personal_data(output)
        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())

    def test_apply_creates_institution_prints_id_and_never_personal_data(self):
        output = self._run(apply=True)

        organization = Organization.objects.get(name="Nordic Marine Lab")
        self.assertIn(str(organization.id), output)
        self._assert_no_personal_data(output)
        self.assertEqual(organization.city, "Bergen")
        self.assertEqual(organization.country, "NO")
        self.assertEqual(organization.time_zone, "Europe/Oslo")
        self.assertFalse(
            OrganizationMembership.objects.filter(organization=organization).exists()
        )
        audit = AuditLog.objects.get(organization=organization)
        self.assertEqual(audit.user_id, self.superuser.id)
        self.assertEqual(audit.metadata["event"], "institution_created")

    def test_requires_active_superuser_actor_in_dry_run_and_apply(self):
        for actor_id in (
            self.regular_user.id,
            self.inactive_superuser.id,
            999999,
        ):
            for apply in (False, True):
                with (
                    self.subTest(actor_id=actor_id, apply=apply),
                    self.assertRaises(CommandError),
                ):
                    self._run(apply=apply, actor_user_id=actor_id)

        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())

    def test_requires_explicit_time_zone_argument(self):
        with self.assertRaises(CommandError):
            call_command(
                "create_institution",
                "--name",
                "Missing TZ Lab",
                "--city",
                "Paris",
                "--country",
                "FR",
                "--actor-user-id",
                str(self.superuser.id),
            )
        self.assertEqual(Organization.objects.count(), 1)

    def test_invalid_inputs_and_duplicates_fail_in_dry_run_and_apply(self):
        for overrides in (
            {"name": ""},
            {"name": "Existing Command Lab"},
            {"name": "existing command lab"},
            {"city": ""},
            {"country": "Norway"},
            {"time_zone": ""},
            {"time_zone": "Invalid/Zone"},
        ):
            for apply in (False, True):
                with (
                    self.subTest(overrides=overrides, apply=apply),
                    self.assertRaises(CommandError),
                ):
                    self._run(apply=apply, **overrides)

        self.assertEqual(Organization.objects.count(), 1)
        self.assertFalse(AuditLog.objects.exists())
