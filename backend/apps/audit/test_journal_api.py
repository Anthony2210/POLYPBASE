import json
from datetime import date, datetime, timedelta, timezone as datetime_timezone
from io import StringIO
from time import perf_counter
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlencode

from django.contrib.auth import get_user_model
from django.core import signing
from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.management import call_command
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse

from apps.accounts.models import OrganizationMembership, UserProfilePhoto
from apps.accounts.profile_photo_api import photo_url_for_version
from apps.accounts.test_profile_photo import flat_jpeg
from apps.audit import journal_api
from apps.audit.box_lookup import box_audits
from apps.cultures.models import Box, BoxDnaValidation, BoxLineage, ThermalZone
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy import institution_species_services as species_services
from apps.taxonomy.models import InstitutionSpecies, Species, Strain

from .journal_projection import (
    ACTIONS,
    GENERIC_ACTION,
    _classification,
    _detail_facts,
)
from .legacy_audit_fixtures import load_legacy_audit_cases
from .models import AuditJournalProjection, AuditLog


_DEFAULT_USER = object()


class AuditJournalApiTests(TestCase):
    def setUp(self):
        self.organization = Organization.objects.create(name="Journal Institution")
        self.other_organization = Organization.objects.create(
            name="Foreign Institution"
        )
        self.admin = get_user_model().objects.create_user(
            username="journal-admin",
            email="journal-admin@example.invalid",
            first_name="Ari",
            last_name="Admin",
            password="secret",
        )
        self.member = get_user_model().objects.create_user(
            username="journal-member",
            email="journal-member@example.invalid",
            first_name="Mina",
            last_name="Member",
            password="secret",
        )
        self.foreign_member = get_user_model().objects.create_user(
            username="foreign-member",
            email="foreign-member@example.invalid",
            first_name="Faye",
            last_name="Foreign",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.member,
            organization=self.organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        OrganizationMembership.objects.create(
            user=self.foreign_member,
            organization=self.other_organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        species = Species.objects.create(scientific_name="Aurelia fixture")
        strain = Strain.objects.create(
            organization=self.organization, species=species, code="JRN-AAA-1"
        )
        foreign_strain = Strain.objects.create(
            organization=self.other_organization, species=species, code="JRN-BBB-1"
        )
        self.location = ThermalZone.objects.create(
            organization=self.organization,
            name="Journal cabinet",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        self.foreign_location = ThermalZone.objects.create(
            organization=self.other_organization,
            name="Foreign cabinet",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        self.box = Box.objects.create(
            organization=self.organization,
            strain=strain,
            global_code="JRN-AAA-1.001",
            previous_global_code="JRN-OLD-1.001",
            box_number="001",
            thermal_zone=self.location,
        )
        self.foreign_box = Box.objects.create(
            organization=self.other_organization,
            strain=foreign_strain,
            global_code="JRN-BBB-1.001",
            box_number="001",
            thermal_zone=self.foreign_location,
        )
        self.admin_client = self.client
        self.admin_client.force_login(self.admin)

    def _log(
        self,
        *,
        action=AuditLog.Action.UPDATE,
        object_type="box",
        object_id=None,
        description="Synthetic audit description",
        metadata=None,
        organization=None,
        user=_DEFAULT_USER,
        created_at=None,
    ):
        values = {
            "organization": organization or self.organization,
            "user": self.member if user is _DEFAULT_USER else user,
            "action": action,
            "object_type": object_type,
            "object_id": self.box.global_code if object_id is None else object_id,
            "description": description,
            "metadata": {} if metadata is None else metadata,
        }
        log = AuditLog.objects.create(**values)
        if created_at is not None:
            AuditLog.objects.filter(pk=log.pk).update(created_at=created_at)
            log.created_at = created_at
        return log

    def _admin_get(self, query="", organization=None, client=None):
        client = client or self.admin_client
        return client.get(
            f"{reverse('api_account_audit_journal')}{query}",
            HTTP_X_ORGANIZATION_ID=str((organization or self.organization).pk),
        )

    def _personal_get(self, query="", organization=None, user=None):
        client = self.client if user is None else self.client_class()
        if user is not None:
            client.force_login(user)
        else:
            client.force_login(self.member)
        return client.get(
            f"{reverse('api_profile_journal')}{query}",
            HTTP_X_ORGANIZATION_ID=str((organization or self.organization).pk),
        )

    def _author_key(self, user, organization=None):
        return journal_api._author_key((organization or self.organization).pk, user.pk)

    def _results(self, response):
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()["results"]

    def test_first_species_edit_shows_one_row_and_rebuild_preserves_author(self):
        species = self.box.strain.species
        with patch.object(species_services, "_verify_reference"):
            profile, changed = species_services.edit_existing_species(
                user=self.admin,
                organization=self.organization,
                species_id=species.pk,
                data={
                    "scientific_name": species.scientific_name,
                    "worms_aphia_id": 1001,
                },
            )
        self.assertTrue(changed)
        audits = AuditLog.objects.filter(
            organization=self.organization,
            object_type="institution_species",
            object_id=profile.pk,
        ).order_by("pk")
        original = list(audits.values())
        self.assertEqual([row["action"] for row in original], ["creation", "update"])
        self.assertEqual(original[0]["metadata"]["source"], "institution_species_edit")

        update_code = "institution_species_updated"
        hidden_code = "institution_species_enabled_on_edit"
        query = "?period=all"
        admin = self._admin_get(query)
        rows = self._results(admin)
        self.assertEqual(admin.json()["total_count"], 1)
        self.assertEqual([row["action_code"] for row in rows], [update_code])
        self.assertEqual(
            rows[0]["sentence_key"], "auditActionInstitutionSpeciesWormsLinkedText"
        )
        self.assertEqual(rows[0]["details"], {"worms_aphia_id": 1001})
        self.assertIsNone(rows[0]["box"])
        self.assertFalse(
            box_audits(
                organization_id=self.organization.pk,
                box_ids=[self.box.pk],
                codes=[self.box.global_code],
            )
            .filter(pk=original[0]["id"])
            .exists()
        )
        self.assertEqual(
            rows[0]["person"],
            {
                "name": "Ari Admin",
                "key": self._author_key(self.admin),
                "photo_url": None,
                "member": {
                    "role": OrganizationMembership.Role.ADMIN,
                    "role_label": OrganizationMembership.Role.ADMIN.label,
                    "is_responsable": False,
                    "organization_name": self.organization.name,
                },
            },
        )
        counts = {option["code"]: option["count"] for option in admin.json()["types"]}
        self.assertEqual(counts[update_code], 1)
        self.assertNotIn(hidden_code, counts)
        personal = self._personal_get(query, user=self.admin)
        self.assertEqual(personal.json()["total_count"], 1)
        personal_rows = self._results(personal)
        self.assertEqual([row["action_code"] for row in personal_rows], [update_code])
        self.assertNotIn(
            hidden_code, {option["code"] for option in personal.json()["types"]}
        )
        self.assertEqual(
            self._results(
                self._personal_get(query + "&search=Aurelia", user=self.admin)
            ),
            personal_rows,
        )
        self.assertEqual(
            self._results(self._admin_get(query + "&search=Aurelia")), rows
        )
        self.assertEqual(self._results(self._admin_get(query + "&search=1001")), rows)
        self.assertEqual(
            self._admin_get(query + f"&type={hidden_code}").status_code, 400
        )

        # Simulate projections stored before the rollout, then rename the author.
        AuditJournalProjection.objects.filter(
            audit_id=original[0]["id"]
        ).replace_derived_fields(admin_visible=True)
        AuditJournalProjection.objects.filter(
            audit_id=original[1]["id"]
        ).replace_derived_fields(detail_facts={})
        self.admin.first_name = "Renamed"
        self.admin.save(update_fields=["first_name"])
        call_command(
            "project_audit_journal",
            rebuild=True,
            organization_id=self.organization.pk,
            stdout=StringIO(),
        )
        self.assertEqual(self._results(self._admin_get(query)), rows)
        self.assertEqual(
            self._results(self._personal_get(query, user=self.admin)),
            self._results(personal),
        )
        self.assertEqual(list(audits.values()), original)

    def test_detail_projection_order_is_stable_across_input_order(self):
        fields = {
            "note": {"avant": "old note", "apres": "new note"},
            "polypes": {"avant": 1, "apres": 2},
            "date": {"avant": "2026-01-01", "apres": "2026-01-02"},
            "polypes_estime": {"avant": False, "apres": True},
            "ephyrules": {"avant": 3, "apres": 4},
            "ephyrules_estime": {"avant": False, "apres": True},
            "salinite_psu": {"avant": 32, "apres": 33},
            "notes": {"avant": "older note", "apres": "latest note"},
        }
        forward = SimpleNamespace(
            metadata={"modifications": fields}, original_values={}
        )
        reversed_fields = dict(reversed(list(fields.items())))
        reverse = SimpleNamespace(
            metadata={"modifications": reversed_fields}, original_values={}
        )

        forward_details = _detail_facts(
            forward, "measurements", "biological_measurement_corrected"
        )
        reverse_details = _detail_facts(
            reverse, "measurements", "biological_measurement_corrected"
        )

        expected_order = [
            "date",
            "polypes",
            "polypes_estime",
            "ephyrules",
            "ephyrules_estime",
            "salinite_psu",
            "note",
            "notes",
        ]
        self.assertEqual(forward_details, reverse_details)
        self.assertEqual(list(forward_details), expected_order)

    def test_existing_profile_edits_choose_titles_and_details_from_changes(self):
        species = self.box.strain.species
        old_name, new_name, final_name = (
            species.scientific_name,
            "Fixture alpha",
            "Fixture beta",
        )
        profile = InstitutionSpecies.objects.create(
            organization=self.organization,
            species=species,
            scientific_name=old_name,
            worms_aphia_id=1001,
        )
        InstitutionSpecies.objects.create(
            organization=self.other_organization,
            species=species,
            scientific_name="Foreign fixture",
        )
        cases = (
            (
                old_name,
                1002,
                "WormsChanged",
                {"worms_aphia_id": {"before": 1001, "after": 1002}},
                {"species": old_name},
            ),
            (
                old_name,
                None,
                "WormsRemoved",
                {"worms_aphia_id": 1002},
                {"species": old_name},
            ),
            (
                new_name,
                None,
                "NameChanged",
                {},
                {"before": old_name, "after": new_name},
            ),
            (
                final_name,
                1003,
                "Updated",
                {
                    "scientific_name": {"before": new_name, "after": final_name},
                    "worms_aphia_id": {"before": None, "after": 1003},
                },
                {"species": final_name},
            ),
            (
                final_name,
                1004,
                "WormsChanged",
                {"worms_aphia_id": {"before": 1003, "after": 1004}},
                {"species": final_name},
            ),
            (
                "Fixture gamma",
                None,
                "Updated",
                {
                    "scientific_name": {"before": final_name, "after": "Fixture gamma"},
                    "worms_aphia_id": {"before": 1004, "after": None},
                },
                {"species": "Fixture gamma"},
            ),
        )
        with patch.object(species_services, "_verify_reference"):
            for count, (name, aphia, variant, details, facts) in enumerate(
                cases, start=1
            ):
                with self.subTest(variant=variant):
                    profile, changed = species_services.update_institution_species(
                        user=self.admin,
                        organization=self.organization,
                        pk=profile.pk,
                        data={
                            "scientific_name": name,
                            "worms_aphia_id": aphia,
                            "expected_revision": profile.revision,
                        },
                    )
                    self.assertTrue(changed)
                    rows = self._results(
                        self._admin_get("?period=all&type=institution_species_updated")
                    )
                    self.assertEqual(len(rows), count)
                    self.assertEqual(
                        rows[0]["sentence_key"],
                        f"auditActionInstitutionSpecies{variant}Text",
                    )
                    self.assertEqual(rows[0]["details"], details)
                    for key, value in facts.items():
                        self.assertEqual(rows[0]["facts"][key], value)

    def test_species_fallback_and_legacy_association_stay_visible(self):
        species = self.box.strain.species
        InstitutionSpecies.objects.create(
            organization=self.organization,
            species=species,
            scientific_name=species.scientific_name,
        )
        self._log(
            action=AuditLog.Action.CREATION,
            object_type="institution_species",
            object_id="999",
            metadata={
                "source": "institution_species_resolution",
                "species_id": species.pk,
            },
        )
        self._log(
            object_type="institution_species",
            object_id="999",
            metadata={
                "species_id": species.pk,
                "changes": {
                    "scientific_name": {
                        "before": "Fixture alpha",
                        "after": "Fixture alpha",
                    },
                    "worms_aphia_id": {"after": 1001},
                    "private_note": {"before": None, "after": "Not for the journal"},
                },
            },
        )
        response = self._admin_get("?period=all")
        admin = self._results(response)
        types = {row["code"]: row["sentence_key"] for row in response.json()["types"]}
        self.assertNotEqual(
            types["institution_species_enabled_legacy"],
            types["institution_species_registered"],
        )
        self.assertEqual(
            admin[1]["sentence_key"], "auditActionInstitutionSpeciesEnabledLegacyText"
        )
        self.assertEqual(
            [row["action_code"] for row in admin],
            ["institution_species_updated", "institution_species_enabled_legacy"],
        )
        self.assertEqual(
            admin[0]["sentence_key"], "auditActionInstitutionSpeciesUpdatedText"
        )
        self.assertEqual(admin[0]["details"], {})
        personal_rows = self._results(self._personal_get("?period=all"))
        self.assertEqual(len(personal_rows), 1)
        self.assertEqual(
            personal_rows[0]["person"],
            {"name": "Mina Member", "key": self._author_key(self.member)},
        )
        self.assertEqual(
            {k: v for k, v in personal_rows[0].items() if k != "person"},
            {k: v for k, v in admin[0].items() if k != "person"},
        )

    def test_invalid_aphia_ids_are_not_projected(self):
        for invalid in (0, -1, "", "1001", True, 1001.0):
            self._log(
                object_type="institution_species",
                object_id="999",
                metadata={
                    "changes": {"worms_aphia_id": {"before": 1002, "after": invalid}}
                },
            )
        rows = self._results(self._admin_get("?period=all"))
        self.assertEqual(len(rows), 6)
        for row in rows:
            self.assertEqual(row["details"], {})
            self.assertEqual(
                row["sentence_key"], "auditActionInstitutionSpeciesUpdatedFallbackText"
            )

    def test_admin_journal_exposes_only_currently_eligible_measurements(self):
        measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 12, 14),
            polyp_count=0,
            ephyrae_count=3,
            salinity_psu=None,
            notes="",
        )
        duplicate_measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=measurement.measured_on,
            duplicate_of=measurement,
            polyp_count=0,
            ephyrae_count=3,
        )
        foreign_measurement = BiologicalMeasurement.objects.create(
            box=self.foreign_box,
            measured_on=date(2026, 12, 14),
            polyp_count=8,
        )
        deleted_measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 12, 21),
            polyp_count=4,
        )
        deleted_measurement_id = deleted_measurement.pk
        deleted_measurement.delete()

        entry = self._log(
            action=AuditLog.Action.ENTRY,
            description="Biological measurement recorded",
            metadata={"measurement_id": measurement.pk},
            created_at=datetime(2026, 12, 15, 10, tzinfo=datetime_timezone.utc),
        )
        update = self._log(
            action=AuditLog.Action.UPDATE,
            description="Biological measurement edited for 2026-12-14",
            metadata={"measurement_id": measurement.pk},
            created_at=datetime(2026, 12, 15, 11, tzinfo=datetime_timezone.utc),
        )
        duplicate_entry = self._log(
            action=AuditLog.Action.ENTRY,
            description="Duplicate measurement evidence recorded",
            metadata={"measurement_id": duplicate_measurement.pk},
            created_at=datetime(2026, 12, 15, 12, tzinfo=datetime_timezone.utc),
        )
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Entry without explicit measurement",
        )
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Entry with invalid measurement reference",
            metadata={"measurement_id": str(measurement.pk)},
        )
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Entry with another institution's measurement",
            metadata={"measurement_id": foreign_measurement.pk},
        )
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Entry with deleted measurement",
            metadata={"measurement_id": deleted_measurement_id},
        )
        self._log(
            action=AuditLog.Action.EXPORT,
            description="Measurement export",
            metadata={"measurement_id": measurement.pk},
        )
        self._log(
            action=AuditLog.Action.TRANSFER,
            description="Measurement transfer",
            metadata={"measurement_id": measurement.pk},
        )

        response = self._admin_get("?period=all")
        rows = self._results(response)
        by_audit_time = {row["created_at"]: row for row in rows}
        handle = {
            "id": measurement.pk,
            "box_id": self.box.pk,
            "box_code": self.box.global_code,
        }
        self.assertEqual(
            by_audit_time[entry.created_at.isoformat()]["editable_measurement"],
            handle,
        )
        self.assertEqual(
            by_audit_time[update.created_at.isoformat()]["editable_measurement"],
            handle,
        )
        duplicate_row = next(
            row
            for row in rows
            if row["created_at"] == duplicate_entry.created_at.isoformat()
        )
        self.assertNotIn("editable_measurement", duplicate_row)
        eligible_rows = [row for row in rows if "editable_measurement" in row]
        self.assertEqual(len(eligible_rows), 2)
        projection = AuditJournalProjection.objects.get(audit=entry)
        self.assertNotIn("measurement_id", projection.facts)
        self.assertNotIn("editable_measurement", projection.facts)

        non_admin = self.client_class()
        non_admin.force_login(self.member)
        self.assertEqual(self._admin_get(client=non_admin).status_code, 403)

        personal_row = self._log(
            action=AuditLog.Action.ENTRY,
            description="Member measurement entry",
            metadata={"measurement_id": measurement.pk},
            user=self.member,
        )
        personal = self._results(self._personal_get("?period=all"))
        member_row = next(
            row
            for row in personal
            if row["created_at"] == personal_row.created_at.isoformat()
        )
        self.assertNotIn("editable_measurement", member_row)

    def test_journal_record_lookups_have_constant_query_count_and_personal_skips_them(
        self,
    ):
        def add_record_entry(week_offset):
            measured_on = date(2026, 12, 14) + timedelta(days=7 * week_offset)
            measurement = BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=measured_on,
                polyp_count=week_offset,
            )
            self._log(
                action=AuditLog.Action.ENTRY,
                description="Biological measurement recorded",
                metadata={"measurement_id": measurement.pk},
            )
            return measurement

        first_measurement = add_record_entry(0)
        self._results(self._admin_get("?period=all"))
        with self.assertNumQueries(22):
            one_record_rows = self._results(self._admin_get("?period=all"))
        self.assertEqual(
            sum("editable_measurement" in row for row in one_record_rows),
            1,
        )

        for week_offset in range(1, 4):
            add_record_entry(week_offset)
        self._results(self._admin_get("?period=all"))
        with self.assertNumQueries(22):
            many_record_rows = self._results(self._admin_get("?period=all"))
        self.assertEqual(
            sum("editable_measurement" in row for row in many_record_rows),
            4,
        )

        self._log(
            action=AuditLog.Action.ENTRY,
            description="Member measurement entry",
            metadata={"measurement_id": first_measurement.pk},
            user=self.member,
        )
        self._results(self._personal_get("?period=all"))
        with patch("apps.audit.journal_api.resolve_audit_measurements") as lookup:
            personal_rows = self._results(self._personal_get("?period=all"))
        self.assertTrue(all("editable_measurement" not in row for row in personal_rows))
        lookup.assert_not_called()

    def test_admin_journal_requires_explicit_organization_context(self):
        local = self._log(description="Local synthetic audit entry")
        foreign = self._log(
            description="Foreign synthetic audit entry",
            organization=self.other_organization,
            object_id=self.foreign_box.global_code,
            user=self.foreign_member,
        )
        superuser = get_user_model().objects.create_superuser(
            username="journal-context-root",
            email="journal-context-root@example.invalid",
        )
        root_client = self.client_class()
        root_client.force_login(superuser)
        member_client = self.client_class()
        member_client.force_login(self.member)
        url = reverse("api_account_audit_journal")
        context_required = {"detail": "Organization context is required."}

        def assert_denied(client, body, **headers):
            response = client.get(url, {"period": "all"}, **headers)
            self.assertEqual((response.status_code, response.json()), (403, body))

        with self.subTest(actor="single-institution Admin"):
            assert_denied(self.admin_client, context_required)
            assert_denied(
                self.admin_client,
                {"detail": "This account cannot access this organization."},
                HTTP_X_ORGANIZATION_ID=str(self.other_organization.pk),
            )
        other_membership = OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.other_organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        assert_denied(
            self.admin_client,
            {"detail": "This account cannot view the selected institution's journal."},
            HTTP_X_ORGANIZATION_ID=str(self.other_organization.pk),
        )
        other_membership.role = OrganizationMembership.Role.ADMIN
        other_membership.save(update_fields=["role"])
        for actor, client in (
            ("two-institution Admin", self.admin_client),
            ("superuser", root_client),
        ):
            with self.subTest(actor=actor, header="missing"):
                assert_denied(client, context_required)
            with self.subTest(actor=actor, header="empty"):
                assert_denied(client, context_required, HTTP_X_ORGANIZATION_ID="")
            with self.subTest(actor=actor, header="invalid"):
                assert_denied(
                    client,
                    {"detail": "Invalid organization context."},
                    HTTP_X_ORGANIZATION_ID="not-an-id",
                )
        for headers in ({}, {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}):
            assert_denied(
                member_client,
                {"detail": "This account cannot view the audit journal."},
                **headers,
            )
        self.assertFalse(AuditJournalProjection.objects.exists())

        for organization, log in (
            (self.organization, local),
            (self.other_organization, foreign),
        ):
            with self.subTest(organization=organization.pk):
                response = self._admin_get("?period=all", organization)
                self.assertEqual(
                    [row["recorded_text"] for row in self._results(response)],
                    [log.description],
                )
                self.assertEqual(response.json()["total_count"], 1)
                root_response = self._admin_get(
                    "?period=all", organization, root_client
                )
                self.assertEqual(
                    (root_response.status_code, root_response.json()),
                    (response.status_code, response.json()),
                )

    def test_authorization_scopes_rows_counts_and_lazy_projection(self):
        own_by_member = self._log(description="Own member action", user=self.member)
        own_by_admin = self._log(description="Admin action", user=self.admin)
        foreign = self._log(
            organization=self.other_organization,
            object_id=self.foreign_box.global_code,
            description="Foreign-only action",
            user=self.foreign_member,
        )

        member_client = self.client_class()
        member_client.force_login(self.member)
        denied = self._admin_get(client=member_client)
        self.assertEqual(denied.status_code, 403)
        self.assertFalse(AuditJournalProjection.objects.exists())

        admin_response = self._admin_get()
        admin_results = self._results(admin_response)
        self.assertEqual(len(admin_results), 2)
        self.assertEqual(admin_response.json()["total_count"], 2)
        admin_counts = {
            item["code"]: item["count"] for item in admin_response.json()["types"]
        }
        self.assertEqual(admin_counts[GENERIC_ACTION], 2)
        self.assertNotIn(
            self.foreign_box.global_code, json.dumps(admin_response.json())
        )
        self.assertFalse(AuditJournalProjection.objects.filter(audit=foreign).exists())

        personal_response = self._personal_get()
        personal_results = self._results(personal_response)
        self.assertEqual(personal_response.json()["total_count"], 1)
        self.assertEqual(len(personal_results), 1)
        self.assertEqual(
            personal_results[0]["person"],
            {"name": "Mina Member", "key": self._author_key(self.member)},
        )
        self.assertEqual(
            AuditJournalProjection.objects.filter(
                audit__organization=self.organization
            ).count(),
            2,
        )
        self.assertTrue(
            AuditJournalProjection.objects.filter(audit=own_by_member).exists()
        )
        self.assertTrue(
            AuditJournalProjection.objects.filter(audit=own_by_admin).exists()
        )

        wrong_org = self._admin_get(organization=self.other_organization)
        self.assertEqual(wrong_org.status_code, 403)
        self.assertFalse(AuditJournalProjection.objects.filter(audit=foreign).exists())

    def test_projection_management_command_is_scoped_and_idempotent(self):
        self._log(description="Local row one")
        self._log(description="Local row two")
        foreign = self._log(
            organization=self.other_organization,
            object_id=self.foreign_box.global_code,
            description="Foreign row",
            user=self.foreign_member,
        )

        output = StringIO()
        call_command(
            "project_audit_journal",
            organization_id=self.organization.pk,
            stdout=output,
        )
        self.assertEqual(
            AuditJournalProjection.objects.filter(
                audit__organization=self.organization
            ).count(),
            2,
        )
        self.assertFalse(AuditJournalProjection.objects.filter(audit=foreign).exists())
        self.assertIn("Total rows processed: 2", output.getvalue())

        output = StringIO()
        call_command(
            "project_audit_journal",
            organization_id=self.organization.pk,
            stdout=output,
        )
        self.assertIn("Total rows processed: 0", output.getvalue())
        self.assertEqual(AuditJournalProjection.objects.count(), 2)

    def test_management_command_projects_a_synthetic_history_in_batches(self):
        row_count = 2500
        for index in range(row_count):
            self._log(description=f"Synthetic history row {index}")

        started = perf_counter()
        call_command(
            "project_audit_journal",
            organization_id=self.organization.pk,
            stdout=StringIO(),
        )
        elapsed = perf_counter() - started

        self.assertEqual(
            AuditJournalProjection.objects.filter(
                audit__organization=self.organization
            ).count(),
            row_count,
        )
        print(
            f"Synthetic audit journal projection: {row_count} rows in "
            f"{elapsed:.3f}s (isolated SQLite)."
        )

    def test_nonmember_author_and_target_person_names_remain_hidden(self):
        outsider_row = self._log(
            description="Out-of-scope author",
            user=self.foreign_member,
            metadata={"user_id": self.foreign_member.pk},
        )
        payload = self._results(self._admin_get())[0]
        serialized = json.dumps(payload)
        self.assertEqual(
            payload["person"],
            {"label_key": "auditPersonUnknownAuthor", "photo_url": None},
        )
        self.assertNotIn("Faye Foreign", serialized)
        self.assertNotIn(self.foreign_member.email, serialized)
        projection = AuditJournalProjection.objects.get(audit=outsider_row)
        self.assertEqual(projection.author_name, "")
        self.assertNotIn("person", projection.facts)

    def test_superuser_author_name_does_not_require_institution_membership(self):
        users = get_user_model().objects
        superuser = users.create_user(
            username="journal-superuser",
            email="journal-superuser@example.invalid",
            first_name="Sage",
            last_name="Superuser",
            password="secret",
            is_staff=True,
            is_superuser=True,
        )
        nameless_superuser = users.create_user(
            username="journal-nameless-superuser",
            email="journal-nameless@example.invalid",
            password="secret",
            is_staff=True,
            is_superuser=True,
        )
        named_row = self._log(
            object_type="legacy_widget",
            description="Superuser action",
            user=superuser,
            metadata={"user_id": self.foreign_member.pk},
        )
        nameless_row = self._log(
            object_type="legacy_widget",
            description="Nameless superuser action",
            user=nameless_superuser,
        )
        self.assertFalse(
            OrganizationMembership.objects.filter(
                organization=self.organization, user__in=(superuser, nameless_superuser)
            ).exists()
        )

        payloads = self._results(self._admin_get("?period=all"))
        rows = {row["created_at"]: row for row in payloads}
        named = rows[named_row.created_at.isoformat()]
        nameless = rows[nameless_row.created_at.isoformat()]
        self.assertEqual(
            named["person"],
            {
                "name": "Sage Superuser",
                "key": self._author_key(superuser),
                "photo_url": None,
            },
        )
        self.assertEqual(
            nameless["person"],
            {"label_key": "auditPersonUnknownAuthor", "photo_url": None},
        )
        serialized = json.dumps(payloads)
        self.assertNotIn(superuser.email, serialized)
        self.assertNotIn(nameless_superuser.email, serialized)
        self.assertNotIn("Faye Foreign", serialized)

    def test_prelaunch_box_archive_transitions_are_hidden_only_for_july_and_august(
        self,
    ):
        july_archive = self._log(
            action=AuditLog.Action.ARCHIVE,
            description=f"Box archived: {self.box.global_code}",
            metadata={
                "modifications": {"statut": {"avant": "active", "apres": "archived"}}
            },
            created_at=datetime(2026, 7, 16, 12, tzinfo=datetime_timezone.utc),
        )
        august_archive = self._log(
            action=AuditLog.Action.UPDATE,
            description=f"Box archived: {self.box.global_code}",
            metadata={
                "modifications": {"statut": {"avant": "active", "apres": "archived"}}
            },
            created_at=datetime(2026, 8, 27, 12, tzinfo=datetime_timezone.utc),
        )
        current_archive = self._log(
            action=AuditLog.Action.ARCHIVE,
            description=f"Box archived: {self.box.global_code}",
            metadata={
                "modifications": {"statut": {"avant": "active", "apres": "archived"}}
            },
            created_at=datetime(2026, 9, 1, 12, tzinfo=datetime_timezone.utc),
        )
        unchanged_archive = self._log(
            action=AuditLog.Action.UPDATE,
            description=f"Box archived: {self.box.global_code}",
            metadata={"modifications": {"statut": {"avant": "lost", "apres": "lost"}}},
            created_at=datetime(2026, 8, 15, 12, tzinfo=datetime_timezone.utc),
        )

        for journal_payload in (
            self._admin_get("?period=all").json(),
            self._personal_get("?period=all", user=self.member).json(),
        ):
            row_ids = {row["created_at"] for row in journal_payload["results"]}
            self.assertEqual(
                row_ids,
                {
                    current_archive.created_at.isoformat(),
                    unchanged_archive.created_at.isoformat(),
                },
            )
            self.assertEqual(journal_payload["total_count"], 2)

        self.assertEqual(AuditLog.objects.count(), 4)
        for hidden_log, action in (
            (july_archive, AuditLog.Action.ARCHIVE),
            (august_archive, AuditLog.Action.UPDATE),
        ):
            projection = AuditJournalProjection.objects.get(audit=hidden_log)
            self.assertFalse(projection.admin_visible)
            self.assertFalse(projection.personal_visible)
            self.assertEqual(hidden_log.action, action)
            self.assertEqual(
                hidden_log.description, f"Box archived: {self.box.global_code}"
            )
            self.assertTrue(AuditLog.objects.filter(pk=hidden_log.pk).exists())
            self.assertEqual(projection.action_code, "box_deactivated")

    def test_search_covers_box_former_code_species_location_person_and_note(self):
        log = self._log(
            description="Text is not serialized",
            metadata={
                "valeurs": {"note": "Fragile culture reference"},
                "thermal_zone_id": self.location.pk,
            },
        )
        self._results(self._admin_get())
        for term in (
            "JRN-OLD-1.001",
            "Aurelia fixture",
            "Journal cabinet",
            "Mina Member",
            "Fragile",
        ):
            with self.subTest(term=term):
                results = self._results(
                    self._admin_get(f"?period=all&search={term.replace(' ', '%20')}")
                )
                self.assertEqual(
                    [row["created_at"] for row in results], [log.created_at.isoformat()]
                )

    def test_person_filter_is_admin_only_and_filters_by_full_name(self):
        self._log(description="Member action", user=self.member)
        self._log(description="Admin action", user=self.admin)
        response = self._admin_get("?period=all&person=Ari%20Admin")
        results = self._results(response)
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["person"]["name"], "Ari Admin")
        self.assertIsNone(results[0]["person"]["photo_url"])
        self.assertEqual(
            response.json()["people"], [{"name": "Ari Admin"}, {"name": "Mina Member"}]
        )
        personal = self._personal_get("?period=all&person=Mina%20Member")
        self.assertEqual(personal.status_code, 400)

    def test_type_filter_counts_shortcuts_and_pagination(self):
        recorded = self._log(
            action=AuditLog.Action.ENTRY,
            description="Biological measurement recorded",
            metadata={"valeurs": {"polypes": 0}},
        )
        correction = self._log(
            action=AuditLog.Action.UPDATE,
            description="Biological measurement edited for 2026-12-10",
            metadata={
                "modifications": {"polypes": {"avant": 2, "apres": 0}},
            },
        )
        self._log(description="Generic legacy action")

        all_rows = self._results(self._admin_get("?period=all&limit=1"))
        self.assertEqual(len(all_rows), 1)
        page = self._admin_get("?period=all&limit=1")
        self.assertTrue(page.json()["has_more"])
        self.assertTrue(page.json()["next_cursor"])
        self.assertNotIn("next_offset", page.json())

        recorded_type = self._admin_get(
            "?period=all&type=biological_measurement_recorded"
        ).json()
        self.assertEqual(recorded_type["total_count"], 1)
        counts = {item["code"]: item["count"] for item in recorded_type["types"]}
        self.assertEqual(counts["biological_measurement_recorded"], 1)
        self.assertEqual(counts["biological_measurement_corrected"], 1)
        recorded_row = next(
            row
            for row in self._results(self._admin_get("?period=all"))
            if row["action_code"] == "biological_measurement_recorded"
        )
        self.assertEqual(recorded_row["details"]["polypes"], 0)
        self.assertEqual(
            self._admin_get("?period=all&shortcut=corrections_only").json()[
                "total_count"
            ],
            1,
        )
        except_recorded = self._admin_get(
            "?period=all&shortcut=all_except_recorded_measurements"
        ).json()
        self.assertEqual(except_recorded["total_count"], 2)
        codes = {row["action_code"] for row in except_recorded["results"]}
        self.assertNotIn("biological_measurement_recorded", codes)
        self.assertIn("biological_measurement_corrected", codes)
        self.assertIn("legacy_generic", codes)
        self.assertNotEqual(recorded.pk, correction.pk)

    def test_measurement_estimates_appear_in_record_and_correction_details(self):
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Biological measurement recorded",
            metadata={"valeurs": {"polypes": 8, "polypes_estime": True}},
        )
        self._log(
            action=AuditLog.Action.UPDATE,
            description="Biological measurement edited for 2026-12-10",
            metadata={
                "before": {"polypes": 7, "polypes_estime": False},
                "after": {"polypes": 8, "polypes_estime": True},
                "modifications": {
                    "polypes": {"avant": 7, "apres": 8},
                    "polypes_estime": {"avant": False, "apres": True},
                },
            },
        )

        rows = self._results(self._admin_get("?period=all"))
        recorded = next(
            row
            for row in rows
            if row["action_code"] == "biological_measurement_recorded"
        )
        corrected = next(
            row
            for row in rows
            if row["action_code"] == "biological_measurement_corrected"
        )
        self.assertEqual(recorded["details"]["polypes"], 8)
        self.assertIs(recorded["details"]["polypes_estime"], True)
        self.assertEqual(corrected["details"]["polypes"], {"before": 7, "after": 8})
        self.assertEqual(
            corrected["details"]["polypes_estime"],
            {"before": False, "after": True},
        )
        self.assertTrue(corrected["comparison"]["available"])
        self.assertIs(corrected["comparison"]["before"]["polypes_estime"], False)
        self.assertIs(corrected["comparison"]["after"]["polypes_estime"], True)

    def test_estimate_only_corrections_include_count_pairs_and_comparisons(self):
        cases = ((True, False), (False, True), (None, True))
        for index, (before_estimate, after_estimate) in enumerate(cases):
            snapshot_before = {
                "polypes": 8,
                "polypes_estime": before_estimate,
                "ephyrules": 2,
                "ephyrules_estime": False,
            }
            snapshot_after = {
                **snapshot_before,
                "polypes_estime": after_estimate,
            }
            self._log(
                action=AuditLog.Action.UPDATE,
                description="Biological measurement edited for 2026-12-10",
                metadata={
                    "before": snapshot_before,
                    "after": snapshot_after,
                    "modifications": {
                        "polypes_estime": {
                            "avant": before_estimate,
                            "apres": after_estimate,
                        }
                    },
                },
                created_at=datetime(
                    2026, 12, 10, 12 + index, tzinfo=datetime_timezone.utc
                ),
            )

        rows = self._results(self._admin_get("?period=all"))
        corrections = [
            row
            for row in rows
            if row["action_code"] == "biological_measurement_corrected"
        ]
        self.assertEqual(len(corrections), len(cases))
        actual = {
            (
                row["details"]["polypes_estime"]["before"],
                row["details"]["polypes_estime"]["after"],
            ): row
            for row in corrections
        }
        for before_estimate, after_estimate in cases:
            with self.subTest(before=before_estimate, after=after_estimate):
                row = actual[(before_estimate, after_estimate)]
                expected_count_pair = {"before": 8, "after": 8}
                self.assertEqual(row["details"]["polypes"], expected_count_pair)
                self.assertEqual(row["comparison"]["before"]["polypes"], 8)
                self.assertEqual(row["comparison"]["after"]["polypes"], 8)
                self.assertIs(
                    row["comparison"]["before"]["polypes_estime"], before_estimate
                )
                self.assertIs(
                    row["comparison"]["after"]["polypes_estime"], after_estimate
                )

    def test_timezone_period_boundaries_and_default_last_seven_days(self):
        from datetime import timedelta

        start = datetime(2026, 12, 1, 8, tzinfo=datetime_timezone.utc)
        end = datetime(2026, 12, 3, 8, tzinfo=datetime_timezone.utc)
        included_start = self._log(description="Included start", created_at=start)
        self._log(
            description="Excluded before", created_at=start - timedelta(seconds=1)
        )
        included_end_day = self._log(
            description="Included final instant", created_at=end - timedelta(seconds=1)
        )
        self._log(description="Excluded end", created_at=end)

        response = self._admin_get(
            "?period=custom&from=2026-12-01&to=2026-12-02&timezone=America%2FLos_Angeles"
        )
        ids = {row["created_at"] for row in self._results(response)}
        self.assertEqual(
            ids,
            {
                included_start.created_at.isoformat(),
                included_end_day.created_at.isoformat(),
            },
        )
        self.assertEqual(response.json()["timezone"], "America/Los_Angeles")

        now = datetime(2026, 12, 14, 12, tzinfo=datetime_timezone.utc)
        # Isolate the patched clock's session expiry from self.admin_client.
        patched_clock_client = self.client_class()
        patched_clock_client.force_login(self.admin)
        with patch("apps.audit.journal_api.timezone.now", return_value=now):
            default = self._admin_get(client=patched_clock_client)
        self.assertEqual(default.json()["period"], "7d")
        self.assertEqual(default.json()["total_count"], 0)
        self.assertEqual(
            self._admin_get("?period=this_month&timezone=UTC").json()["period"],
            "this_month",
        )
        self.assertEqual(
            self._admin_get("?period=30d&timezone=UTC").json()["period"], "30d"
        )

    def test_named_periods_include_their_calendar_day_boundaries(self):
        now = datetime(2026, 12, 14, 12, tzinfo=datetime_timezone.utc)
        included_30d_start = self._log(
            description="Thirty-day lower boundary",
            created_at=datetime(2026, 11, 15, 0, tzinfo=datetime_timezone.utc),
        )
        self._log(
            description="Before thirty-day lower boundary",
            created_at=datetime(2026, 11, 14, 23, 59, tzinfo=datetime_timezone.utc),
        )
        included_month_start = self._log(
            description="Month lower boundary",
            created_at=datetime(2026, 12, 1, 0, tzinfo=datetime_timezone.utc),
        )
        included_7d_start = self._log(
            description="Seven-day lower boundary",
            created_at=datetime(2026, 12, 8, 0, tzinfo=datetime_timezone.utc),
        )
        included_today = self._log(
            description="Today boundary",
            created_at=datetime(2026, 12, 14, 23, 59, tzinfo=datetime_timezone.utc),
        )

        with patch("apps.audit.journal_api.timezone.now", return_value=now):
            seven_days = self._admin_get("?period=7d&timezone=UTC").json()
            thirty_days = self._admin_get("?period=30d&timezone=UTC").json()
            this_month = self._admin_get("?period=this_month&timezone=UTC").json()

        self.assertEqual(seven_days["total_count"], 2)
        self.assertEqual(thirty_days["total_count"], 4)
        self.assertEqual(this_month["total_count"], 3)
        self.assertIn(
            included_30d_start.created_at.isoformat(),
            {row["created_at"] for row in thirty_days["results"]},
        )
        self.assertIn(
            included_month_start.created_at.isoformat(),
            {row["created_at"] for row in this_month["results"]},
        )
        self.assertIn(
            included_7d_start.created_at.isoformat(),
            {row["created_at"] for row in seven_days["results"]},
        )
        self.assertIn(
            included_today.created_at.isoformat(),
            {row["created_at"] for row in seven_days["results"]},
        )

    def test_cursor_pagination_is_stable_when_a_new_row_arrives(self):
        self._log(
            description="Oldest row",
            metadata={"valeurs": {"note": "oldest"}},
            created_at=datetime(2026, 12, 1, 12, tzinfo=datetime_timezone.utc),
        )
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Biological measurement recorded",
            metadata={"valeurs": {"polypes": 0}},
            created_at=datetime(2026, 12, 2, 12, tzinfo=datetime_timezone.utc),
        )
        newest = self._log(
            action=AuditLog.Action.UPDATE,
            description="Biological measurement edited for 2026-12-02",
            metadata={"modifications": {"polypes": {"avant": 2, "apres": 0}}},
            created_at=datetime(2026, 12, 2, 12, tzinfo=datetime_timezone.utc),
        )

        first_page = self._admin_get("?period=all&limit=1").json()
        self.assertEqual(
            first_page["results"][0]["action_code"],
            "biological_measurement_corrected",
        )
        cursor_payload = signing.loads(
            first_page["next_cursor"], salt="audit.journal.cursor.v1"
        )
        self.assertEqual(set(cursor_payload), {"created_at", "audit_key"})
        self.assertNotIn(newest.pk, cursor_payload.values())
        self._log(
            description="Inserted between pages",
            metadata={"valeurs": {"note": "inserted"}},
            created_at=datetime(2026, 12, 4, 12, tzinfo=datetime_timezone.utc),
        )

        cursor = first_page["next_cursor"]
        second_response = self._admin_get(
            "?" + urlencode({"period": "all", "limit": 1, "cursor": cursor})
        )
        self.assertEqual(second_response.status_code, 200, second_response.content)
        second_page = second_response.json()
        third_page = self._admin_get(
            "?"
            + urlencode(
                {
                    "period": "all",
                    "limit": 1,
                    "cursor": second_page["next_cursor"],
                }
            )
        ).json()
        returned_codes = [
            first_page["results"][0]["action_code"],
            second_page["results"][0]["action_code"],
            third_page["results"][0]["action_code"],
        ]
        self.assertEqual(
            returned_codes,
            [
                "biological_measurement_corrected",
                "biological_measurement_recorded",
                GENERIC_ACTION,
            ],
        )
        self.assertEqual(second_page["total_count"], 4)

    def test_technical_rows_are_never_projected_into_either_journal(self):
        for action, kind, description in (
            (AuditLog.Action.LOGIN, "account", "Failed login attempt"),
            (AuditLog.Action.SCAN, "box", "QR scan of JRN-AAA-1.001"),
            (AuditLog.Action.VIEW, "box", "Box opened: JRN-AAA-1.001"),
            (AuditLog.Action.VIEW, "box_reader_share", "Shared Box data served"),
        ):
            self._log(action=action, object_type=kind, description=description)
        self.assertEqual(self._results(self._admin_get("?period=all")), [])
        self.assertEqual(self._results(self._personal_get("?period=all")), [])
        self.assertEqual(AuditJournalProjection.objects.count(), 4)
        self.assertFalse(
            AuditJournalProjection.objects.filter(admin_visible=True).exists()
        )

    def test_missing_author_and_explicit_legacy_import_labels(self):
        self._log(
            user=None,
            description="Sensitive raw text should stay private",
            metadata={"email": "hidden@example.invalid", "token": "not-public"},
        )
        self._log(
            action=AuditLog.Action.IMPORT,
            object_type="database",
            object_id="legacy-import",
            user=None,
            description="Historical data restored from the verified backup",
            metadata={"source_backup_sha256": "a" * 64},
        )
        response = self._admin_get("?period=all").json()
        rows = {row["action_code"]: row for row in response["results"]}
        self.assertEqual(
            rows[GENERIC_ACTION]["person"],
            {"label_key": "auditPersonUnknownAuthor", "photo_url": None},
        )
        # An unknown row is shown as it was recorded; catalogue rows never are.
        self.assertEqual(
            rows[GENERIC_ACTION]["recorded_text"],
            "Sensitive raw text should stay private",
        )
        self.assertEqual(
            rows["historical_data_restored"]["person"],
            {"label_key": "auditPersonLegacyImport", "photo_url": None},
        )
        self.assertIsNone(rows["historical_data_restored"]["recorded_text"])
        serialized = json.dumps(response)
        for forbidden in (
            "hidden@example.invalid",
            "Historical data restored from the verified backup",
            "not-public",
            "metadata",
            "object_id",
            "organization_id",
        ):
            self.assertNotIn(forbidden, serialized)

    def test_author_key_tells_same_names_apart_and_never_crosses_institutions(self):
        namesake = get_user_model().objects.create_user(
            username="journal-namesake",
            email="journal-namesake@example.invalid",
            first_name="Mina",
            last_name="Member",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=namesake,
            organization=self.organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        OrganizationMembership.objects.create(
            user=self.member,
            organization=self.other_organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.other_organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        start = datetime(2026, 12, 14, 9, 0, tzinfo=datetime_timezone.utc)
        member_logs = [
            self._log(created_at=start + timedelta(minutes=minute))
            for minute in range(2)
        ]
        namesake_log = self._log(user=namesake, created_at=start + timedelta(minutes=3))
        self._log(user=None, created_at=start + timedelta(minutes=4))
        self._log(
            action=AuditLog.Action.IMPORT,
            object_type="database",
            object_id="legacy-import",
            user=None,
            description="Historical data restored from the verified backup",
            metadata={"source_backup_sha256": "b" * 64},
            created_at=start + timedelta(minutes=5),
        )
        foreign_log = self._log(
            organization=self.other_organization,
            object_id=self.foreign_box.global_code,
            created_at=start + timedelta(minutes=6),
        )

        rows = {
            row["created_at"]: row["person"]
            for row in self._results(self._admin_get("?period=all"))
        }
        member_keys = {rows[log.created_at.isoformat()]["key"] for log in member_logs}
        namesake_person = rows[namesake_log.created_at.isoformat()]
        self.assertEqual(len(member_keys), 1)
        member_key = member_keys.pop()
        self.assertRegex(member_key, r"^[0-9a-f]{32}$")
        self.assertEqual(namesake_person["name"], "Mina Member")
        self.assertNotEqual(namesake_person["key"], member_key)
        # Unknown and imported authors have no key, so they are never grouped.
        self.assertEqual(
            sorted(
                person["label_key"] for person in rows.values() if "key" not in person
            ),
            ["auditPersonLegacyImport", "auditPersonUnknownAuthor"],
        )

        foreign_rows = self._results(
            self._admin_get("?period=all", organization=self.other_organization)
        )
        self.assertEqual(
            [row["created_at"] for row in foreign_rows],
            [foreign_log.created_at.isoformat()],
        )
        self.assertNotEqual(foreign_rows[0]["person"]["key"], member_key)

        personal = self._results(self._personal_get("?period=all"))
        self.assertEqual({row["person"]["key"] for row in personal}, {member_key})

        for forbidden in (
            str(self.member.pk),
            self.member.email,
            journal_api._cursor_identifier(member_logs[0].pk)[:32],
        ):
            self.assertNotEqual(member_key, forbidden)
            self.assertNotIn(member_key, forbidden)

    def test_restore_without_a_well_formed_checksum_is_generic(self):
        self._log(
            action=AuditLog.Action.IMPORT,
            object_type="database",
            object_id="legacy-import",
            user=None,
            description="Historical data restored from the verified backup",
            metadata={"source_backup_sha256": "a" * 63},
        )

        row = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(row["action_code"], GENERIC_ACTION)
        self.assertEqual(
            row["person"],
            {"label_key": "auditPersonUnknownAuthor", "photo_url": None},
        )
        self.assertEqual(
            row["recorded_text"], "Historical data restored from the verified backup"
        )

    def test_dna_proof_link_only_exposes_current_active_scoped_proof(self):
        url = "https://example.invalid/journal-proof"
        BoxDnaValidation.objects.create(
            box=self.box,
            evidence_url=url,
            created_by=self.admin,
            updated_by=self.admin,
        )
        self._log(
            action=AuditLog.Action.CREATION,
            description="DNA validation added",
            metadata={
                "event": "box_dna_validation_added",
                "after": {"evidence_url": url},
            },
        )
        self._log(
            action=AuditLog.Action.CREATION,
            object_type="box",
            object_id=self.foreign_box.global_code,
            organization=self.organization,
            description="Foreign box proof is not resolvable",
            metadata={
                "event": "box_dna_validation_added",
                "after": {"evidence_url": url},
            },
        )
        rows = self._results(self._admin_get("?period=all"))
        proof_rows = [
            row for row in rows if row["action_code"] == "box_dna_validation_added"
        ]
        self.assertEqual(len(proof_rows), 2)
        resolved = [row for row in proof_rows if row["proof_link"] is not None]
        self.assertEqual(
            [row["proof_link"] for row in resolved],
            [{"href": url, "label_key": "dnaEvidenceLabel"}],
        )
        # The unresolvable box keeps its action label instead of a generic line.
        unresolved = next(row for row in proof_rows if row["proof_link"] is None)
        self.assertTrue(unresolved["sentence_facts_missing"])
        self.assertIsNone(unresolved["box"])
        self.assertNotIn(self.foreign_box.global_code, json.dumps(unresolved))

        BoxDnaValidation.objects.filter(box=self.box).update(
            revoked_at=datetime.now(datetime_timezone.utc), revoked_by=self.admin
        )
        revoked_rows = self._results(self._admin_get("?period=all"))
        self.assertIsNone(
            next(
                row
                for row in revoked_rows
                if row["action_code"] == "box_dna_validation_added"
            )["proof_link"]
        )

    def test_correction_comparison_uses_evidence_and_reports_missing_comparison(self):
        available = self._log(
            action=AuditLog.Action.UPDATE,
            description="Biological measurement edited for 2026-12-10",
            metadata={"modifications": {"polypes": {"avant": 7, "apres": 0}}},
        )
        unavailable = self._log(
            action=AuditLog.Action.UPDATE,
            description="Biological measurement edited for 2026-12-11",
            metadata={"modifications": {"polypes": {}}},
        )
        rows = self._results(self._admin_get("?period=all"))
        by_time = {row["created_at"]: row for row in rows}
        first = by_time[available.created_at.isoformat()]
        second = by_time[unavailable.created_at.isoformat()]
        self.assertEqual(
            first["comparison"],
            {"available": True, "before": {"polypes": 7}, "after": {"polypes": 0}},
        )
        self.assertEqual(
            second["comparison"],
            {"available": False, "label_key": "auditComparisonUnavailable"},
        )
        self.assertEqual(second["details"], {})
        self.assertEqual(first["details"]["polypes"], {"before": 7, "after": 0})

    def test_api_payload_never_contains_email_description_metadata_or_internal_ids(
        self,
    ):
        self._log(
            description="Private description hidden@example.invalid",
            metadata={
                "email": "metadata@example.invalid",
                "secret_id": 78123,
                "valeurs": {"polypes": 0, "note": "Safe note"},
            },
        )
        payload = self._admin_get("?period=all").json()
        encoded = json.dumps(payload)
        for forbidden in (
            "hidden@example.invalid",
            "metadata@example.invalid",
            "@",
            "secret_id",
            "78123",
            "object_id",
            "organization_id",
        ):
            self.assertNotIn(forbidden, encoded)
        row = payload["results"][0]
        self.assertEqual(row["details"], {})
        self.assertEqual(row["recorded_text"], "Private description ***")
        self.assertNotIn("email", row)
        self.assertNotIn("description", row)
        self.assertNotIn("id", row)

    def test_location_projection_prefers_event_time_name_then_scoped_current_name(self):
        event_time = self._log(
            description="Historical location action",
            metadata={
                "to_thermal_zone_id": self.location.pk,
                "to_thermal_zone_name": "Cabinet before rename",
                "valeurs": {"nouvelle_zone": "Cabinet before rename"},
            },
        )
        fallback = self._log(
            description="Location without stored name",
            metadata={"thermal_zone_id": self.location.pk},
        )
        self.location.name = "Cabinet after rename"
        self.location.save(update_fields=["name"])

        rows = self._results(self._admin_get("?period=all"))
        by_time = {row["created_at"]: row for row in rows}
        self.assertEqual(
            by_time[event_time.created_at.isoformat()]["location"],
            "Cabinet before rename",
        )
        self.assertEqual(
            by_time[fallback.created_at.isoformat()]["location"],
            "Cabinet after rename",
        )
        self.assertEqual(
            len(self._results(self._admin_get("?period=all&search=before%20rename"))),
            1,
        )

    def test_box_link_uses_current_public_code_and_preserves_former_code(self):
        log = self._log(object_id="JRN-OLD-1.001", description="Historical box action")
        row = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(
            row["box"],
            {
                "code": "JRN-AAA-1.001",
                "href": "/boxes/JRN-AAA-1.001",
                "formerly": "JRN-OLD-1.001",
                "species": "Aurelia fixture",
            },
        )
        self.assertNotIn('"id"', json.dumps(row))
        self.assertTrue(AuditJournalProjection.objects.filter(audit=log).exists())

    def test_merged_box_rows_link_to_the_canonical_box(self):
        source = Box.objects.create(
            organization=self.organization,
            strain=self.box.strain,
            global_code="JRN-MRG-1.001",
            box_number="002",
            status=Box.Status.INACTIVE,
        )
        first_log = self._log(object_id=source.global_code)
        first_row = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(first_row["box"]["code"], source.global_code)

        Box.objects.filter(pk=source.pk).update(merged_into=self.box)
        second_source = Box.objects.create(
            organization=self.organization,
            strain=self.box.strain,
            global_code="JRN-MRG-1.002",
            box_number="003",
            status=Box.Status.INACTIVE,
        )
        Box.objects.filter(pk=second_source.pk).update(merged_into=self.box)
        second_log = self._log(object_id=second_source.global_code)

        rows = self._results(self._admin_get("?period=all"))
        by_time = {row["created_at"]: row for row in rows}
        for log, former in (
            (first_log, source.global_code),
            (second_log, second_source.global_code),
        ):
            with self.subTest(former=former):
                self.assertEqual(
                    by_time[log.created_at.isoformat()]["box"],
                    {
                        "code": self.box.global_code,
                        "href": f"/boxes/{self.box.global_code}",
                        "formerly": former,
                        "species": "Aurelia fixture",
                    },
                )

    def test_measurement_correction_fact_tracks_box_merge_after_projection(self):
        source = Box.objects.create(
            organization=self.organization,
            strain=self.box.strain,
            global_code="JRN-MRG-2.001",
            box_number="002",
            status=Box.Status.INACTIVE,
        )
        log = self._log(
            action=AuditLog.Action.UPDATE,
            object_id=source.global_code,
            description="Biological measurement edited for 2026-12-10",
            metadata={"modifications": {"polypes": {"avant": 2, "apres": 1}}},
        )

        before_merge = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(before_merge["facts"]["boxCode"], source.global_code)
        self.assertTrue(AuditJournalProjection.objects.filter(audit=log).exists())

        Box.objects.filter(pk=source.pk).update(merged_into=self.box)
        after_merge = self._results(self._admin_get("?period=all"))[0]

        self.assertEqual(after_merge["facts"]["boxCode"], self.box.global_code)
        self.assertEqual(after_merge["box"]["code"], self.box.global_code)
        self.assertEqual(after_merge["box"]["formerly"], source.global_code)
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=log).facts["boxCode"],
            source.global_code,
        )

    def test_transplant_child_correction_fact_tracks_child_merge(self):
        child = Box.objects.create(
            organization=self.organization,
            strain=self.box.strain,
            global_code="JRN-CHD-1.001",
            box_number="002",
            status=Box.Status.INACTIVE,
        )
        BoxLineage.objects.create(
            parent_box=self.box,
            child_box=child,
            relationship_type=BoxLineage.RelationshipType.SUBCULTURE,
        )
        log = self._log(
            action=AuditLog.Action.UPDATE,
            object_id=child.global_code,
            description="Biological measurement edited for 2026-12-11",
            metadata={"modifications": {"polypes": {"avant": 3, "apres": 2}}},
        )

        before_merge = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(before_merge["facts"]["boxCode"], child.global_code)
        self.assertTrue(AuditJournalProjection.objects.filter(audit=log).exists())

        Box.objects.filter(pk=child.pk).update(merged_into=self.box)
        after_merge = self._results(self._admin_get("?period=all"))[0]

        self.assertEqual(after_merge["facts"]["boxCode"], self.box.global_code)
        self.assertEqual(after_merge["box"]["code"], self.box.global_code)
        self.assertEqual(after_merge["box"]["formerly"], child.global_code)
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=log).facts["boxCode"],
            child.global_code,
        )

    def test_additional_typed_box_code_facts_are_resolved_only_in_organization(self):
        child = Box.objects.create(
            organization=self.organization,
            strain=self.box.strain,
            global_code="JRN-CHD-1.002",
            box_number="003",
            status=Box.Status.INACTIVE,
        )
        log = self._log(
            action=AuditLog.Action.SUBCULTURE,
            object_id=self.box.global_code,
            description=f"Subculture created from {self.box.global_code}",
        )
        AuditJournalProjection.objects.create(
            audit=log,
            action_code="subculture_created",
            group_code="subcultures",
            author_name="Mina Member",
            facts={
                "boxCode": self.box.global_code,
                "childBoxCode": child.global_code,
                "foreignBoxCode": self.foreign_box.global_code,
            },
            box=self.box,
        )
        Box.objects.filter(pk=child.pk).update(merged_into=self.box)

        with patch.dict(
            ACTIONS["subculture_created"]["facts"],
            {
                "childBoxCode": {"type": "box_code", "required": False},
                "foreignBoxCode": {"type": "box_code", "required": False},
            },
        ):
            row = self._results(self._admin_get("?period=all"))[0]

        self.assertEqual(row["facts"]["boxCode"], self.box.global_code)
        self.assertEqual(row["facts"]["childBoxCode"], self.box.global_code)
        self.assertNotIn("foreignBoxCode", row["facts"])
        self.assertNotIn(self.foreign_box.global_code, json.dumps(row))
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=log).facts["childBoxCode"],
            child.global_code,
        )

    def test_restored_access_and_alert_resolution_have_specific_safe_actions(self):
        restored = self._log(
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id="member-account",
            description="Member access restored",
            metadata={"user_id": self.member.pk},
            user=self.admin,
        )
        alert = self._log(
            action=AuditLog.Action.UPDATE,
            object_type="alert",
            object_id="99123",
            description="Alert resolved: private synthetic alert message",
            metadata={"alert_id": 99123, "alert_type": "temperature"},
            user=self.member,
        )

        response = self._admin_get("?period=all").json()
        rows = {row["created_at"]: row for row in response["results"]}
        restored_row = rows[restored.created_at.isoformat()]
        alert_row = rows[alert.created_at.isoformat()]
        self.assertEqual(restored_row["action_code"], "member_access_restored")
        self.assertEqual(
            restored_row["sentence_key"], "auditActionMemberAccessRestoredText"
        )
        self.assertEqual(restored_row["facts"], {"person": "Mina Member"})
        self.assertEqual(alert_row["action_code"], "alert_resolved")
        self.assertEqual(alert_row["facts"], {})
        self.assertEqual(alert_row["sentence_key"], "auditSummaryAlertResolved")
        serialized = json.dumps(response)
        self.assertNotIn("private synthetic alert message", serialized)
        self.assertNotIn("99123", serialized)

    def test_legacy_fixture_patterns_classify_only_to_catalogue_or_generic(self):
        cases = load_legacy_audit_cases()
        outcomes = {}
        for case in cases:
            log = AuditLog(**case.row)
            code = _classification(log)
            outcomes[case.label] = code
            self.assertTrue(code in ACTIONS or code == GENERIC_ACTION, case.label)

        expected = {
            "measurement-entry": "biological_measurement_recorded",
            "measurement-box-creation": "initial_biological_measurement_recorded",
            "qr-scan": "box_qr_scanned",
            "box-view": "box_opened",
            "zone-create": "location_created",
            "manual-temperature": "manual_temperature_recorded",
            "manual-salinity-create": "manual_salinity_recorded",
            "manual-salinity-update": "manual_salinity_corrected",
            "probe-create": "probe_created",
            "member-create": "member_access_created",
            "legacy-correction-box-row": "historical_record_reassigned",
            "transfer-v1-import": "box_transfer_imported",
            "legacy-alert-resolved": "alert_resolved",
            "inventory-qualify-active-with-movement": "box_qualified_active",
            "inventory-qualify-active-without-movement": "box_qualified_active",
            "inventory-qualify-inactive": "box_qualified_inactive",
        }
        for label, code in expected.items():
            with self.subTest(label=label):
                self.assertEqual(outcomes[label], code)

    def test_pending_review_qualification_projects_the_exact_target(self):
        inactive = self._log(
            description=f"Historical box qualified as inactive: {self.box.global_code}",
            metadata={
                "box_id": self.box.pk,
                "transition": "pending_review->inactive",
                "before": {"status": "pending_review"},
                "after": {"status": "inactive"},
                "closed_location_ids": [self.location.pk],
            },
        )
        active = self._log(
            description=f"Historical box qualified as active: {self.box.global_code}",
            metadata={
                "box_id": self.box.pk,
                "transition": "pending_review->active",
                "before": {"status": "pending_review"},
                "after": {"status": "active"},
                "closed_location_ids": [],
                "movement_id": 9404,
            },
        )

        response = self._admin_get("?period=all").json()
        rows = {row["created_at"]: row for row in response["results"]}
        inactive_row = rows[inactive.created_at.isoformat()]
        active_row = rows[active.created_at.isoformat()]
        self.assertEqual(inactive_row["action_code"], "box_qualified_inactive")
        self.assertEqual(
            inactive_row["sentence_key"], "auditActionBoxQualifiedInactiveText"
        )
        self.assertEqual(active_row["action_code"], "box_qualified_active")
        self.assertEqual(
            active_row["sentence_key"], "auditActionBoxQualifiedActiveText"
        )

        counts = {item["code"]: item["count"] for item in response["types"]}
        self.assertEqual(counts.get("box_qualified_inactive"), 1)
        self.assertEqual(counts.get("box_qualified_active"), 1)

        inactive_type = self._admin_get(
            "?period=all&type=box_qualified_inactive"
        ).json()
        self.assertEqual(inactive_type["total_count"], 1)
        self.assertEqual(
            inactive_type["results"][0]["action_code"], "box_qualified_inactive"
        )

    def test_unknown_pending_review_transition_keeps_the_inactive_fallback(self):
        self._log(
            description=f"Historical box transition recorded: {self.box.global_code}",
            metadata={
                "box_id": self.box.pk,
                "transition": "pending_review->archived",
                "before": {"status": "pending_review"},
                "after": {"status": "archived"},
            },
        )
        rows = self._results(self._admin_get("?period=all"))
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["action_code"], "box_qualified_inactive")

    def test_location_block_actions_project_to_environment_sentences(self):
        expected = {
            "location_block_created": "auditActionLocationBlockCreatedText",
            "location_block_updated": "auditActionLocationBlockUpdatedText",
            "location_block_deleted": "auditActionLocationBlockDeletedText",
            "thermal_zone_block_assigned": "auditActionThermalZoneBlockAssignedText",
            "thermal_zone_block_cleared": "auditActionThermalZoneBlockClearedText",
        }
        for code in expected:
            self._log(
                action=(
                    AuditLog.Action.CREATION
                    if code == "location_block_created"
                    else AuditLog.Action.DELETION
                    if code == "location_block_deleted"
                    else AuditLog.Action.UPDATE
                ),
                object_type=(
                    "location_block"
                    if code.startswith("location_block_")
                    else "thermal_zone"
                ),
                object_id="42",
                description=f"Synthetic {code}",
                metadata={"event": code, "catalogue_action": {"code": code}},
            )

        rows = self._results(self._admin_get("?period=all"))
        actual = {
            row["action_code"]: (row["group"], row["sentence_key"])
            for row in rows
            if row["action_code"] in expected
        }
        self.assertEqual(
            actual,
            {
                code: ("environment", sentence_key)
                for code, sentence_key in expected.items()
            },
        )

    def test_unknown_row_shows_its_sanitised_description_in_both_journals(self):
        self._log(
            action=AuditLog.Action.ARCHIVE,
            object_type="legacy_widget",
            object_id="",
            description=(
                "  Legacy\twidget\x07 archived\u202e for\n contact@example.invalid "
                "(cc <other@example.invalid>)  "
            ),
            metadata={"email": "metadata@example.invalid"},
        )
        expected = "Legacy widget archived for *** (cc ***"
        for response in (
            self._admin_get("?period=all"),
            self._personal_get("?period=all", user=self.member),
        ):
            with self.subTest(path=response.request["PATH_INFO"]):
                rows = self._results(response)
                self.assertEqual(len(rows), 1)
                row = rows[0]
                self.assertEqual(row["action_code"], GENERIC_ACTION)
                self.assertEqual(row["sentence_key"], "auditActionLegacyGenericText")
                self.assertFalse(row["sentence_facts_missing"])
                self.assertEqual(row["recorded_text"], expected)
                encoded = json.dumps(response.json())
                self.assertNotIn("@", encoded)
                self.assertNotIn("\\u0007", encoded)
                self.assertNotIn("\\u202e", encoded)

    def test_recorded_text_is_capped_and_blank_text_is_omitted(self):
        long_row = self._log(object_type="legacy_widget", description="x" * 100_000)
        self._log(object_type="legacy_widget", description=" \t\x07 ")
        rows = {
            row["created_at"]: row
            for row in self._results(self._admin_get("?period=all"))
        }
        capped = rows.pop(long_row.created_at.isoformat())
        self.assertEqual(len(capped["recorded_text"]), 300)
        self.assertTrue(capped["recorded_text"].endswith("\u2026"))
        self.assertEqual([row["recorded_text"] for row in rows.values()], [None])

    def test_recorded_text_bounds_input_to_email_masking_regex(self):
        pattern = journal_api.EMAIL_LIKE_TOKEN

        class PatternSpy:
            input_length = None

            def sub(self, replacement, value):
                self.input_length = len(value)
                return pattern.sub(replacement, value)

        description = "contact@example.invalid " + ("x" * 100_000)
        self._log(object_type="legacy_widget", description=description)
        spy = PatternSpy()
        with patch.object(journal_api, "EMAIL_LIKE_TOKEN", spy):
            row = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(spy.input_length, journal_api.RECORDED_TEXT_MAX_LENGTH)
        self.assertLessEqual(len(row["recorded_text"]), 300)
        self.assertTrue(row["recorded_text"].startswith("*** "))
        self.assertTrue(row["recorded_text"].endswith("\u2026"))
        self.assertNotIn("@", row["recorded_text"])

    def test_known_action_missing_its_box_keeps_label_and_details(self):
        self._log(
            action=AuditLog.Action.ENTRY,
            object_id="GONE-AAA-1.001",
            description="Biological measurement for 2026-12-01",
            metadata={"valeurs": {"polypes": 0, "note": "Kept note"}},
        )
        for response in (
            self._admin_get("?period=all"),
            self._personal_get("?period=all", user=self.member),
        ):
            with self.subTest(path=response.request["PATH_INFO"]):
                row = self._results(response)[0]
                self.assertEqual(row["action_code"], "biological_measurement_recorded")
                self.assertEqual(row["group"], "measurements")
                self.assertEqual(
                    row["sentence_key"],
                    ACTIONS["biological_measurement_recorded"]["sentence_key"],
                )
                self.assertTrue(row["sentence_facts_missing"])
                self.assertIsNone(row["recorded_text"])
                self.assertIsNone(row["box"])
                # 0 is a real measurement and must survive the fallback.
                self.assertEqual(row["details"], {"polypes": 0, "note": "Kept note"})
        counts = {
            item["code"]: item["count"]
            for item in self._admin_get("?period=all").json()["types"]
        }
        self.assertEqual(counts["biological_measurement_recorded"], 1)
        self.assertEqual(counts[GENERIC_ACTION], 0)

    def test_removed_movement_details_are_allowlisted_and_bounded(self):
        log = self._log(
            action=AuditLog.Action.DELETION,
            description="Raw untrusted movement prose must not be used",
            metadata={
                "valeurs": {
                    "ancienne_zone": "Origin cabinet",
                    "nouvelle_zone": "Destination shelf",
                    "date_deplacement": "2026-12-20",
                    "note": "r" * 300,
                    "unrelated": "Do not expose",
                }
            },
        )
        AuditJournalProjection.objects.create(
            audit=log,
            action_code="box_movement_removed",
            group_code="boxes",
            author_name="Mina Member",
            facts={"boxCode": self.box.global_code},
        )

        row = self._results(self._admin_get("?period=all"))[0]

        self.assertEqual(row["sentence_key"], "auditActionBoxMovementRemovedText")
        self.assertEqual(
            row["movement_removed"],
            {
                "origin": "Origin cabinet",
                "destination": "Destination shelf",
                "moved_date": "2026-12-20",
                "reason": "r" * 240,
            },
        )
        self.assertNotIn("Raw untrusted", json.dumps(row))
        self.assertNotIn("unrelated", json.dumps(row))
        self.assertEqual(len(row["movement_removed"]["reason"]), 240)

    def test_missing_sentence_fact_keeps_the_available_facts_as_details(self):
        log = self._log(object_type="probe", object_id="PRB-7", description="")
        AuditJournalProjection.objects.create(
            audit=log,
            action_code="probe_location_assignment_created",
            group_code=ACTIONS["probe_location_assignment_created"]["group"],
            author_name="Mina Member",
            facts={"probe": "PRB-7"},
        )
        row = self._results(self._admin_get("?period=all"))[0]
        self.assertEqual(row["action_code"], "probe_location_assignment_created")
        self.assertTrue(row["sentence_facts_missing"])
        self.assertEqual(row["facts"], {"probe": "PRB-7"})
        self.assertEqual(row["details"], {"probe": "PRB-7"})
        self.assertIsNone(row["recorded_text"])

    def test_search_finds_unknown_rows_by_description_within_scope(self):
        unknown = self._log(
            object_type="legacy_widget",
            description="Freezer calibration noted by contact@example.invalid",
        )
        self._log(
            action=AuditLog.Action.ENTRY,
            description="Freezer calibration in a catalogue row",
        )
        self._log(
            object_type="legacy_widget",
            description="Freezer calibration by an administrator",
            user=self.admin,
        )
        self._log(
            organization=self.other_organization,
            object_id=self.foreign_box.global_code,
            object_type="legacy_widget",
            description="Freezer calibration abroad",
            user=self.foreign_member,
        )
        admin_rows = self._results(self._admin_get("?period=all&search=calibration"))
        self.assertEqual(len(admin_rows), 2)
        self.assertTrue(all(row["action_code"] == GENERIC_ACTION for row in admin_rows))
        personal_rows = self._results(
            self._personal_get("?period=all&search=freezer", user=self.member)
        )
        self.assertEqual(
            [row["created_at"] for row in personal_rows],
            [unknown.created_at.isoformat()],
        )
        self.assertEqual(
            self._results(
                self._admin_get("?period=all&search=contact%40example.invalid")
            ),
            [],
        )

    def test_projection_rows_reject_mutation_and_deletion(self):
        self._log(description="Immutable projection row")
        self._results(self._admin_get("?period=all"))
        projection = AuditJournalProjection.objects.get()
        projection.action_code = "tampered"
        with self.assertRaises(DjangoValidationError):
            projection.save()
        with self.assertRaises(DjangoValidationError):
            projection.delete()
        with self.assertRaises(DjangoValidationError):
            AuditJournalProjection.objects.filter(pk=projection.pk).update(
                action_code="tampered"
            )
        with self.assertRaises(DjangoValidationError):
            AuditJournalProjection.objects.filter(pk=projection.pk).delete()

    def test_admin_journal_scopes_member_photos_and_cards_without_extra_queries_per_row(
        self,
    ):
        users = get_user_model().objects
        jpeg = flat_jpeg()
        hidden_member = users.create_user(
            username="journal-hidden",
            email="journal-hidden@example.invalid",
            first_name="Hana",
            last_name="Hidden",
            password="secret",
        )
        former_member = users.create_user(
            username="journal-former",
            email="journal-former@example.invalid",
            first_name="Finn",
            last_name="Former",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=hidden_member,
            organization=self.organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
            is_hidden_from_team=True,
        )
        former_membership = OrganizationMembership.objects.create(
            user=former_member,
            organization=self.organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
            is_active=False,
        )
        # Shared in second institution only: active in other_organization, inactive here.
        OrganizationMembership.objects.create(
            user=former_member,
            organization=self.other_organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
            is_active=True,
        )
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.other_organization,
            role=OrganizationMembership.Role.ADMIN,
            is_active=True,
        )

        member_photo = UserProfilePhoto.objects.create(user=self.member, jpeg=jpeg)
        admin_photo = UserProfilePhoto.objects.create(user=self.admin, jpeg=jpeg)
        UserProfilePhoto.objects.create(user=hidden_member, jpeg=jpeg)
        former_photo = UserProfilePhoto.objects.create(user=former_member, jpeg=jpeg)

        t0 = datetime(2026, 12, 15, 10, 0, tzinfo=datetime_timezone.utc)
        member_log = self._log(user=self.member, created_at=t0)
        admin_log = self._log(user=self.admin, created_at=t0 + timedelta(minutes=1))
        hidden_log = self._log(user=hidden_member, created_at=t0 + timedelta(minutes=2))
        former_log = self._log(user=former_member, created_at=t0 + timedelta(minutes=3))
        unknown_log = self._log(user=None, created_at=t0 + timedelta(minutes=4))
        other_org_log = self._log(
            organization=self.other_organization,
            object_id=self.foreign_box.global_code,
            user=former_member,
            created_at=t0 + timedelta(minutes=5),
        )

        rows = {
            row["created_at"]: row
            for row in self._results(self._admin_get("?period=all"))
        }
        member_person = rows[member_log.created_at.isoformat()]["person"]
        self.assertEqual(
            member_person,
            {
                "name": "Mina Member",
                "key": self._author_key(self.member),
                "photo_url": photo_url_for_version(member_photo.version),
                "member": {
                    "role": OrganizationMembership.Role.VIEWER,
                    "role_label": OrganizationMembership.Role.VIEWER.label,
                    "is_responsable": False,
                    "organization_name": self.organization.name,
                },
            },
        )
        admin_person = rows[admin_log.created_at.isoformat()]["person"]
        self.assertEqual(
            admin_person["photo_url"], photo_url_for_version(admin_photo.version)
        )
        self.assertEqual(
            admin_person["member"]["role"], OrganizationMembership.Role.ADMIN
        )

        # Hidden member and former member keep plain text, no photo_url, no card.
        self.assertEqual(
            rows[hidden_log.created_at.isoformat()]["person"],
            {
                "name": "Hana Hidden",
                "key": self._author_key(hidden_member),
                "photo_url": None,
            },
        )
        self.assertEqual(
            rows[former_log.created_at.isoformat()]["person"],
            {
                "name": "Finn Former",
                "key": self._author_key(former_member),
                "photo_url": None,
            },
        )
        self.assertEqual(
            rows[unknown_log.created_at.isoformat()]["person"],
            {"label_key": "auditPersonUnknownAuthor", "photo_url": None},
        )

        # In the second institution, former_member IS active and visible.
        other_rows = {
            row["created_at"]: row
            for row in self._results(
                self._admin_get("?period=all", organization=self.other_organization)
            )
        }
        self.assertEqual(
            other_rows[other_org_log.created_at.isoformat()]["person"]["photo_url"],
            photo_url_for_version(former_photo.version),
        )
        self.assertEqual(
            other_rows[other_org_log.created_at.isoformat()]["person"]["member"][
                "organization_name"
            ],
            self.other_organization.name,
        )

        # Personal journal never touches UserProfilePhoto or returns member cards.
        photo_table = UserProfilePhoto._meta.db_table.casefold()
        self._results(self._personal_get("?period=all", user=self.member))
        with CaptureQueriesContext(connection) as personal_capture:
            personal_rows = self._results(
                self._personal_get("?period=all", user=self.member)
            )
        self.assertTrue(
            all(
                "member" not in row["person"] and "photo_url" not in row["person"]
                for row in personal_rows
            )
        )
        for query in personal_capture.captured_queries:
            self.assertNotIn(photo_table, query["sql"].casefold())

        # Break-glass superuser without membership sees photo_url=None.
        superuser = users.create_superuser(
            "journal-su-photo", "journal-su-photo@example.invalid", password="secret"
        )
        su_client = self.client_class()
        su_client.force_login(superuser)
        su_rows = {
            row["created_at"]: row
            for row in self._results(self._admin_get("?period=all", client=su_client))
        }
        self.assertIsNone(
            su_rows[member_log.created_at.isoformat()]["person"]["photo_url"]
        )

        # Query count stays constant as more distinct authors with photos appear.
        former_membership.delete()
        self._results(self._admin_get("?period=all"))
        with CaptureQueriesContext(connection) as before_capture:
            self._results(self._admin_get("?period=all"))
        baseline_queries = len(before_capture.captured_queries)

        for idx in range(5):
            extra = users.create_user(
                username=f"journal-extra-{idx}",
                email=f"journal-extra-{idx}@example.invalid",
                first_name=f"Extra{idx}",
                last_name="Author",
                password="secret",
            )
            OrganizationMembership.objects.create(
                user=extra,
                organization=self.organization,
                role=OrganizationMembership.Role.VIEWER,
            )
            UserProfilePhoto.objects.create(user=extra, jpeg=jpeg)
            self._log(user=extra, created_at=t0 + timedelta(minutes=10 + idx))

        self._results(self._admin_get("?period=all"))
        with CaptureQueriesContext(connection) as after_capture:
            self._results(self._admin_get("?period=all"))
        self.assertEqual(len(after_capture.captured_queries), baseline_queries)
