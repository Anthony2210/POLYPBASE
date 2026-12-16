"""Synthetic rows for every legacy writer shape found in the git history.

Each case mirrors one writer's stored (action, object_type, description,
metadata) shape; values are fake. See docs/reference/audit-journal-api.md
for the shape table and the commit ranges that produced each shape.
"""

import json
from io import StringIO

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.management import call_command
from django.test import TestCase
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.cultures.models import Box, ThermalZone
from apps.measurements.models import Probe
from apps.organizations.models import Organization
from apps.taxonomy.models import InstitutionSpecies, Species, Strain

from .journal_projection import GENERIC_ACTION
from .models import AuditJournalProjection, AuditLog

EMAIL = "legacy-writer@example.invalid"
REASON = f"Synthetic reviewed correction reason {EMAIL}"


class LegacyShapeFixtures:
    def setUp(self):
        self.organization = Organization.objects.create(name="Shape Institution")
        self.other_organization = Organization.objects.create(name="Shape Foreign")
        users = get_user_model().objects
        self.admin = users.create_user(
            username="shape-admin",
            email="shape-admin@example.invalid",
            first_name="Sam",
            last_name="Admin",
            password="secret",
        )
        self.member = users.create_user(
            username="shape-member",
            email="shape-member@example.invalid",
            first_name="Mo",
            last_name="Member",
            password="secret",
        )
        self.foreign_member = users.create_user(
            username="shape-foreign",
            email="shape-foreign@example.invalid",
            first_name="Fay",
            last_name="Foreign",
            password="secret",
        )
        for user, organization, role in (
            (self.admin, self.organization, OrganizationMembership.Role.ADMIN),
            (self.member, self.organization, OrganizationMembership.Role.VIEWER),
            (
                self.foreign_member,
                self.other_organization,
                OrganizationMembership.Role.ADMIN,
            ),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=organization, role=role
            )
        self.species = Species.objects.create(scientific_name="Aurelia shape")
        self.foreign_species = Species.objects.create(
            scientific_name="Cassiopea foreign"
        )
        InstitutionSpecies.objects.create(
            organization=self.organization,
            species=self.species,
            scientific_name="Aurelia shape",
        )
        InstitutionSpecies.objects.create(
            organization=self.other_organization,
            species=self.foreign_species,
            scientific_name="Cassiopea foreign",
        )
        self.strain = Strain.objects.create(
            organization=self.organization, species=self.species, code="SHP-AAA-1"
        )
        self.foreign_strain = Strain.objects.create(
            organization=self.other_organization,
            species=self.foreign_species,
            code="SHP-FOR-1",
        )
        self.zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Shape cabinet",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        self.box = Box.objects.create(
            organization=self.organization,
            strain=self.strain,
            global_code="SHP-AAA-1.001",
            box_number="001",
            thermal_zone=self.zone,
        )
        self.probe = Probe.objects.create(
            organization=self.organization, thermal_zone=self.zone, code="PRB-SHP"
        )

    def _log(self, *, organization=None, user=None, **values):
        values.setdefault("object_id", "")
        values.setdefault("metadata", {})
        return AuditLog.objects.create(
            organization=organization or self.organization,
            user=user or self.member,
            **values,
        )

    def _journal(self, path_name, user):
        client = self.client_class()
        client.force_login(user)
        response = client.get(
            f"{reverse(path_name)}?period=all",
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()


class LegacyShapeJournalTests(LegacyShapeFixtures, TestCase):
    def _mapped_shapes(self):
        box = self.box.global_code
        identity_operations = (
            "urgent_species_20261015_v1",
            "cla_sme_identity_20261027_v2",
            "variant_species_boxes_20261103_v1",
            "cla_box_1902_identity_20261103_v1",
            "cla_box_1902_preservation_20261109_v2",
        )
        shapes = [
            (
                f"box identity {operation}",
                dict(
                    action="update",
                    object_type="box",
                    object_id=box,
                    description=REASON,
                    metadata={"operation": operation, "box_id": self.box.pk},
                ),
                "box_identity_corrected",
                {"boxCode": box},
            )
            for operation in identity_operations
        ]
        shapes += [
            (
                "historical import identity correction",
                dict(
                    action="update",
                    object_type="box",
                    object_id=box,
                    description=f"Box identity corrected: OLD-AAA-1.001 -> {box}",
                    metadata={
                        "box_id": self.box.pk,
                        "source": "historical_import_2026",
                        "previous_global_code": "OLD-AAA-1.001",
                    },
                ),
                "box_identity_corrected",
                {"boxCode": box},
            ),
            (
                "box 1902 identity receipt",
                dict(
                    action="update",
                    object_type="cla_box_1902_correction",
                    object_id="1902",
                    description=REASON,
                    metadata={"operation": "cla_box_1902_identity_20261103_v1"},
                ),
                "box_identity_correction_receipt",
                {},
            ),
            (
                "identity reconciliation receipt",
                dict(
                    action="update",
                    object_type="identity_reconciliation",
                    object_id="SHP-AAA",
                    description=REASON,
                    metadata={"operation": "cla_sme_identity_20261027_v2"},
                ),
                "box_identity_correction_receipt",
                {},
            ),
            (
                "historical import box creation",
                dict(
                    action="creation",
                    object_type="box",
                    object_id=box,
                    description=f"Box created from historical import: {box}",
                    metadata={
                        "box_id": self.box.pk,
                        "source": "historical_import_2026",
                        "status": "pending_review",
                    },
                ),
                "box_created",
                {"boxCode": box},
            ),
            (
                "historical movement reconstruction",
                dict(
                    action="creation",
                    object_type="box",
                    object_id=box,
                    description="Historical week-only movement reconstruction accepted",
                    metadata={
                        "event": "historical_movements_v1",
                        "box_id": self.box.pk,
                        "notes": f"Synthetic note {EMAIL}",
                    },
                ),
                "historical_movement_reconstructed",
                {"boxCode": box},
            ),
            (
                "five-measurement reassignment",
                dict(
                    action="update",
                    object_type="box",
                    object_id=box,
                    description=REASON,
                    metadata={
                        "operation": "cca_eob_2026_five_measurement_reassignment_v1",
                        "measurement_id": 71,
                    },
                ),
                "historical_record_reassigned",
                {"boxCode": box},
            ),
            (
                "five-measurement receipt",
                dict(
                    action="import",
                    object_type="historical_correction",
                    object_id="cca_eob_2026_five_measurement_reassignment_v1",
                    description=REASON,
                    metadata={
                        "operation": "cca_eob_2026_five_measurement_reassignment_v1"
                    },
                ),
                "historical_reassignment_receipt",
                {},
            ),
            (
                "first lifecycle archive",
                dict(
                    action="archive",
                    object_type="box",
                    object_id=box,
                    description=f"Box archived: {box}",
                    metadata={
                        "box_id": self.box.pk,
                        "modifications": {
                            "statut": {"avant": "active", "apres": "archived"}
                        },
                    },
                ),
                "box_deactivated",
                {"boxCode": box},
            ),
            (
                "species reference update",
                dict(
                    action="update",
                    object_type="species",
                    object_id=str(self.species.pk),
                    description=f"Species updated: {self.species.scientific_name}",
                ),
                "species_reference_updated",
                {"species": self.species.scientific_name},
            ),
            (
                "early species reference creation",
                dict(
                    action="creation",
                    object_type="species",
                    object_id=str(self.species.pk),
                    description=f"Species created: {self.species.scientific_name}",
                ),
                "species_reference_created",
                {"species": self.species.scientific_name},
            ),
            (
                "early strain update",
                dict(
                    action="update",
                    object_type="strain",
                    object_id=str(self.strain.pk),
                    description=f"Strain updated: {self.strain.code}",
                ),
                "strain_updated",
                {"strain": self.strain.code},
            ),
            (
                "species code update",
                dict(
                    action="update",
                    object_type="organization_species_code",
                    object_id="12",
                    description=f"Species code updated for species {self.species.pk}",
                ),
                "institution_species_code_changed",
                {},
            ),
            (
                "provenance code country",
                dict(
                    action="update",
                    object_type="organization_provenance_code",
                    object_id="5",
                    description="Country recorded for provenance code SHP: FR",
                    metadata={
                        "code": "SHP",
                        "before": {"country_code": None},
                        "after": {"country_code": "FR"},
                    },
                ),
                "provenance_code_country_recorded",
                {},
            ),
            (
                "probe assignment created",
                dict(
                    action="creation",
                    object_type="probe",
                    object_id=self.probe.code,
                    description="Probe assignment created: PRB-SHP -> Shape cabinet",
                    metadata={
                        "event": "probe_location_assignment_created",
                        "probe_id": self.probe.pk,
                        "thermal_zone_id": self.zone.pk,
                    },
                ),
                "probe_location_assignment_created",
                {"probe": self.probe.code, "location": self.zone.name},
            ),
            (
                "probe assignment ended",
                dict(
                    action="update",
                    object_type="probe",
                    object_id=self.probe.code,
                    description="Probe assignment ended: PRB-SHP -> Shape cabinet",
                    metadata={
                        "event": "probe_location_assignment_ended",
                        "probe_id": self.probe.pk,
                        "thermal_zone_id": self.zone.pk,
                    },
                ),
                "probe_location_assignment_ended",
                {"probe": self.probe.code, "location": self.zone.name},
            ),
            (
                "first French measurement entry",
                dict(
                    action="entry",
                    object_type="box",
                    object_id=box,
                    description="Relevé biologique du 2026-05-05",
                ),
                "biological_measurement_recorded",
                {"boxCode": box},
            ),
        ]
        return shapes

    def test_mapped_legacy_shapes_use_catalogue_sentences_in_both_journals(self):
        cases = self._mapped_shapes()
        logs = {label: self._log(**row) for label, row, _code, _facts in cases}
        admin = self._journal("api_account_audit_journal", self.admin)
        personal = self._journal("api_profile_journal", self.member)
        for payload in (admin, personal):
            self.assertNotIn("@", json.dumps(payload))
            self.assertEqual(payload["total_count"], len(cases))
        for label, _row, code, facts in cases:
            with self.subTest(shape=label):
                created_at = logs[label].created_at.isoformat()
                for payload in (admin, personal):
                    row = next(
                        row
                        for row in payload["results"]
                        if row["created_at"] == created_at
                    )
                    self.assertEqual(row["action_code"], code)
                    self.assertEqual(row["facts"], facts)
                    self.assertIsNone(row["recorded_text"])

    def test_mapped_shapes_stay_in_their_institution(self):
        for label, row, _code, _facts in self._mapped_shapes():
            self._log(
                organization=self.other_organization, user=self.foreign_member, **row
            )
        self.assertEqual(
            self._journal("api_account_audit_journal", self.admin)["results"], []
        )
        self.assertEqual(
            self._journal("api_profile_journal", self.member)["results"], []
        )

    def test_taxonomy_ids_resolve_only_inside_the_institution(self):
        self._log(
            action="update",
            object_type="species",
            object_id=str(self.foreign_species.pk),
            description="Species updated: Cassiopea foreign",
        )
        self._log(
            action="update",
            object_type="strain",
            object_id=str(self.foreign_strain.pk),
            description="Strain updated: SHP-FOR-1",
        )
        payload = self._journal("api_account_audit_journal", self.admin)
        rows = {row["action_code"]: row for row in payload["results"]}
        self.assertEqual(rows["species_reference_updated"]["facts"], {})
        self.assertEqual(rows["strain_updated"]["facts"], {})
        self.assertEqual(
            rows["species_reference_updated"]["sentence_key"],
            "auditActionSpeciesReferenceUpdatedFallbackText",
        )
        encoded = json.dumps(payload)
        self.assertNotIn("Cassiopea foreign", encoded)
        self.assertNotIn("SHP-FOR-1", encoded)

    def test_account_security_envelopes_stay_out_of_both_journals(self):
        for code, description in (
            ("password_reset", "Password changed using an emailed link"),
            ("password_link_requested", "Password change link requested from Profile"),
            ("account_session_closed", "Account session closed from Profile"),
            (
                "other_account_sessions_closed",
                "Other account sessions closed from Profile",
            ),
        ):
            self._log(
                action="update",
                object_type="account",
                description=description,
                metadata={
                    "catalogue_action": {
                        "code": code,
                        "fact_schema_version": 1,
                        "facts": {},
                    }
                },
            )
        self.assertEqual(
            self._journal("api_account_audit_journal", self.admin)["results"], []
        )
        self.assertEqual(
            self._journal("api_profile_journal", self.member)["results"], []
        )
        self.assertEqual(
            set(AuditJournalProjection.objects.values_list("action_code", flat=True)),
            {
                "password_reset",
                "password_link_requested",
                "account_session_closed",
                "other_account_sessions_closed",
            },
        )

    def test_a_declared_code_needs_the_catalogue_action_and_object_type(self):
        self._log(
            action="update",
            object_type="box",
            object_id=self.box.global_code,
            description="Synthetic unrelated update",
            metadata={
                "event": "probe_location_assignment_ended",
                "catalogue_action": {"code": "password_reset"},
            },
        )
        row = self._journal("api_account_audit_journal", self.admin)["results"][0]
        self.assertEqual(row["action_code"], GENERIC_ACTION)

    def test_unclear_shapes_are_shown_as_recorded(self):
        shapes = (
            ("creation", "organization", "Organization created", {}),
            ("update", "organization", "Organization updated", {}),
            (
                "update",
                "box",
                "Reviewed PCA culture identity unification",
                {"operation": "pca_identity_unification_v1"},
            ),
            (
                "update",
                "culture_identity_merge",
                "Atomic PCA identity merge receipt; not a lifecycle or movement event",
                {"operation": "pca_identity_unification_v1"},
            ),
            (
                "creation",
                "identity_reference_preparation",
                "Historical identity reference preparation receipt",
                {"operation": "cla_sme_references_20261027_v1"},
            ),
            (
                "creation",
                "variant_species_reference_preparation",
                "Variant Species reference preparation receipt",
                {"operation": "variant_species_references_20261103_v1"},
            ),
            (
                "import",
                "historical_temperature_import",
                "Production partial historical temperature import",
                {"operation": "historical_temperature_partial_import_production_v1"},
            ),
            (
                "update",
                "historical_temperature_reconfirmation",
                "Exceptional evidence-matching historical temperature batch reconfirmation",
                {"previous_status": "pending_review", "new_status": "confirmed"},
            ),
            (
                "update",
                "reviewed_test_data_cleanup",
                f"Reviewed test data removed for Shape Institution {EMAIL}",
                {"plan_hash": "a" * 64},
            ),
            (
                "import",
                "historical_import_2026",
                "Historical 2026 import applied for Shape Institution",
                {"manifest_fingerprint": "b" * 64},
            ),
        )
        for action, kind, description, metadata in shapes:
            self._log(
                action=action,
                object_type=kind,
                object_id="SHP-AAA-1.001" if kind == "box" else "receipt",
                description=description,
                metadata=metadata,
            )
        for payload in (
            self._journal("api_account_audit_journal", self.admin),
            self._journal("api_profile_journal", self.member),
        ):
            self.assertNotIn("@", json.dumps(payload))
            self.assertEqual(
                {row["action_code"] for row in payload["results"]}, {GENERIC_ACTION}
            )
            recorded = {row["recorded_text"] for row in payload["results"]}
            self.assertIn("Organization updated", recorded)
            self.assertIn(
                "Reviewed test data removed for Shape Institution ***", recorded
            )
            self.assertEqual(len(recorded), len(shapes))


class ProjectionRebuildTests(LegacyShapeFixtures, TestCase):
    def _stale_projection(self, log, **values):
        defaults = {
            "action_code": GENERIC_ACTION,
            "group_code": "references",
            "author_name": "Mo Member (snapshot)",
            "location_name": "Former cabinet name",
            "search_text": "stale",
        }
        defaults.update(values)
        return AuditJournalProjection.objects.create(audit=log, **defaults)

    def _audit_state(self):
        return list(
            AuditLog.objects.order_by("pk").values(
                "pk",
                "action",
                "object_type",
                "object_id",
                "description",
                "metadata",
                "created_at",
                "edited_at",
                "original_values",
            )
        )

    def _rebuild(self, **options):
        output = StringIO()
        call_command("project_audit_journal", rebuild=True, stdout=output, **options)
        return output.getvalue()

    def test_rebuild_reclassifies_existing_rows_and_is_idempotent(self):
        species_log = self._log(
            action="update",
            object_type="species",
            object_id=str(self.species.pk),
            description="Species updated: Aurelia shape",
        )
        self._stale_projection(species_log)
        imported_log = self._log(
            action="creation",
            object_type="box",
            object_id=self.box.global_code,
            description=f"Box created from historical import: {self.box.global_code}",
            metadata={"box_id": self.box.pk, "source": "historical_import_2026"},
        )
        current_log = self._log(
            action="entry",
            object_type="box",
            object_id=self.box.global_code,
            description="Biological measurement for 2026-12-01",
        )
        call_command("project_audit_journal", stdout=StringIO())
        audit_before = self._audit_state()
        current_before = AuditJournalProjection.objects.values().get(audit=current_log)

        output = self._rebuild(organization_id=self.organization.pk)

        self.assertIn(
            f"Institution {self.organization.pk}: 3 rows checked, 1 updated, 0 created.",
            output,
        )
        rebuilt = AuditJournalProjection.objects.get(audit=species_log)
        self.assertEqual(rebuilt.action_code, "species_reference_updated")
        self.assertEqual(rebuilt.group_code, "references")
        self.assertEqual(rebuilt.facts, {"species": "Aurelia shape"})
        self.assertEqual(rebuilt.author_name, "Mo Member (snapshot)")
        self.assertEqual(rebuilt.location_name, "Former cabinet name")
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=imported_log).action_code,
            "box_created",
        )
        self.assertEqual(
            AuditJournalProjection.objects.values().get(audit=current_log),
            current_before,
        )
        self.assertEqual(self._audit_state(), audit_before)

        again = self._rebuild(organization_id=self.organization.pk)
        self.assertIn("3 rows checked, 0 updated, 0 created.", again)
        self.assertEqual(self._audit_state(), audit_before)

    def test_rebuild_fills_missing_superuser_author_snapshot(self):
        superuser = get_user_model().objects.create_user(
            username="shape-superuser",
            email="shape-superuser@example.invalid",
            first_name="Sage",
            last_name="Superuser",
            password="secret",
            is_staff=True,
            is_superuser=True,
        )
        log = self._log(
            user=superuser,
            action="update",
            object_type="legacy_widget",
            description="Superuser legacy action",
        )
        self._stale_projection(log, author_name="")
        audit_before = self._audit_state()

        output = self._rebuild(organization_id=self.organization.pk)

        self.assertIn("1 rows checked, 1 updated, 0 created.", output)
        projection = AuditJournalProjection.objects.get(audit=log)
        self.assertEqual(projection.author_name, "Sage Superuser")
        self.assertEqual(self._audit_state(), audit_before)
        again = self._rebuild(organization_id=self.organization.pk)
        self.assertIn("1 rows checked, 0 updated, 0 created.", again)

    def test_rebuild_creates_missing_rows_and_keeps_other_institutions(self):
        local = self._log(
            action="update",
            object_type="organization_provenance_code",
            description="Country recorded for provenance code SHP: FR",
        )
        foreign = self._log(
            organization=self.other_organization,
            user=self.foreign_member,
            action="update",
            object_type="organization_provenance_code",
            description="Country recorded for provenance code FOR: FR",
        )
        stale_foreign = self._stale_projection(foreign, author_name="Fay Foreign")

        output = self._rebuild(organization_id=self.organization.pk)

        self.assertIn("1 rows checked, 0 updated, 1 created.", output)
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=local).action_code,
            "provenance_code_country_recorded",
        )
        stale_foreign.refresh_from_db()
        self.assertEqual(stale_foreign.action_code, GENERIC_ACTION)

        everything = self._rebuild()
        self.assertIn(
            "Rebuild total: 2 rows checked, 1 updated, 0 created.", everything
        )
        stale_foreign.refresh_from_db()
        self.assertEqual(stale_foreign.action_code, "provenance_code_country_recorded")
        self.assertEqual(stale_foreign.author_name, "Fay Foreign")

    def test_rebuild_hides_rows_the_catalogue_now_excludes(self):
        log = self._log(
            action="update",
            object_type="account",
            description="Password changed using an emailed link",
            metadata={"catalogue_action": {"code": "password_reset", "facts": {}}},
        )
        self._stale_projection(log, group_code="accounts")
        self.assertEqual(
            len(self._journal("api_profile_journal", self.member)["results"]), 1
        )
        self._rebuild(organization_id=self.organization.pk)
        projection = AuditJournalProjection.objects.get(audit=log)
        self.assertFalse(projection.admin_visible)
        self.assertFalse(projection.personal_visible)
        self.assertEqual(
            self._journal("api_profile_journal", self.member)["results"], []
        )

    def test_only_derived_fields_can_be_rebuilt(self):
        log = self._log(action="update", object_type="legacy_widget", description="x")
        self._stale_projection(log)
        rows = AuditJournalProjection.objects.filter(audit=log)
        for fields in ({"author_name": "Changed"}, {"audit_id": log.pk}, {}):
            with self.subTest(fields=fields), self.assertRaises(DjangoValidationError):
                rows.replace_derived_fields(**fields)
        with self.assertRaises(DjangoValidationError):
            rows.update(action_code="box_created")
        self.assertEqual(rows.get().author_name, "Mo Member (snapshot)")
