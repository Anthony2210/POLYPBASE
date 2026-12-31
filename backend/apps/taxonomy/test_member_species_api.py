"""Member-facing species page API: role matrix, institution isolation, box creation.

Every read endpoint is available to every active member of the active
institution (viewer, technician, admin) and never returns another
institution's data. The single write (box creation from a strain) requires a
technician or admin membership, checked server-side, and reuses the existing
automatic box creation service. The Administration routes are untouched and
their own tests still pass unchanged.
"""

import json
import uuid
from datetime import date

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from apps.accounts.models import OrganizationMembership, UserPreference
from apps.audit.models import AuditLog
from apps.cultures.models import Box, ThermalZone
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import (
    InstitutionSpecies,
    OrganizationSpeciesCode,
    Species,
    Strain,
)

DETAIL_URL = "api_member_species_detail"
STRAINS_URL = "api_member_species_strains"
BOXES_URL = "api_member_species_boxes"
CREATE_BOX_URL = "api_member_species_strain_boxes"
ADMIN_LIST_URL = "api_admin_institution_species"


class MemberSpeciesApiBase(TestCase):
    def setUp(self):
        self.a = Organization.objects.create(name="Institution A")
        self.b = Organization.objects.create(name="Institution B")
        users = get_user_model().objects
        self.admin = users.create_user(
            username="ms_admin", email="ms_admin@example.org", password="secret"
        )
        self.tech = users.create_user(
            username="ms_tech", email="ms_tech@example.org", password="secret"
        )
        self.viewer = users.create_user(
            username="ms_viewer", email="ms_viewer@example.org", password="secret"
        )
        self.b_admin = users.create_user(
            username="ms_b_admin", email="ms_b_admin@example.org", password="secret"
        )
        self.outsider = users.create_user(
            username="ms_outsider", email="ms_outsider@example.org", password="secret"
        )
        for user, organization, role in (
            (self.admin, self.a, OrganizationMembership.Role.ADMIN),
            (self.tech, self.a, OrganizationMembership.Role.LAB_TECHNICIAN),
            (self.viewer, self.a, OrganizationMembership.Role.VIEWER),
            (self.b_admin, self.b, OrganizationMembership.Role.ADMIN),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=organization, role=role
            )

        # Shared reference used by both institutions through their own data.
        self.species = Species.objects.create(
            scientific_name="Aurelia aurita", genus_species_code="AUR"
        )
        # A species used only by B: invisible to A members.
        self.b_species = Species.objects.create(
            scientific_name="Cyanea lamarckii", genus_species_code="CYA"
        )
        # A shared reference unused by A: 404 for A members.
        self.unused_species = Species.objects.create(
            scientific_name="Pelagia noctiluca", genus_species_code="PEL"
        )

        OrganizationSpeciesCode.objects.create(
            organization=self.a, species=self.species, code="AUR"
        )
        OrganizationSpeciesCode.objects.create(
            organization=self.b, species=self.species, code="AU2"
        )
        OrganizationSpeciesCode.objects.create(
            organization=self.b, species=self.b_species, code="CYA"
        )

        self.a_strain = Strain.objects.create(
            organization=self.a,
            species=self.species,
            code="AUR-LOC-1",
            number=1,
            origin_code="LOC",
        )
        self.a_strain_2 = Strain.objects.create(
            organization=self.a,
            species=self.species,
            code="AUR-LOC-2",
            number=2,
            origin_code="LOC",
        )
        self.b_strain = Strain.objects.create(
            organization=self.b,
            species=self.species,
            code="AU2-OTH-1",
            number=1,
            origin_code="OTH",
        )
        self.b_species_strain = Strain.objects.create(
            organization=self.b,
            species=self.b_species,
            code="CYA-B-1",
            number=1,
            origin_code="B",
        )
        self.zone = ThermalZone.objects.create(organization=self.a, name="Zone A")
        self.b_zone = ThermalZone.objects.create(organization=self.b, name="Zone B")
        self.a_box = Box.objects.create(
            organization=self.a,
            strain=self.a_strain,
            global_code="AUR-LOC-1.001",
            box_number="001",
            local_code="",
            status=Box.Status.ACTIVE,
        )
        self.a_inactive_box = Box.objects.create(
            organization=self.a,
            strain=self.a_strain_2,
            global_code="AUR-LOC-2.001",
            box_number="001",
            local_code="",
            status=Box.Status.INACTIVE,
        )
        self.b_box = Box.objects.create(
            organization=self.b,
            strain=self.b_strain,
            global_code="AU2-OTH-1.001",
            box_number="001",
            local_code="",
            status=Box.Status.ACTIVE,
        )

    def headers(self, organization):
        return {"HTTP_X_ORGANIZATION_ID": str(organization.pk)}

    def login(self, user):
        self.client.force_login(user)

    def get(self, name, species_id, user, organization, **extra):
        self.login(user)
        return self.client.get(
            reverse(name, args=[species_id]), **self.headers(organization), **extra
        )

    def create_box(self, species_id, strain_id, user, organization, payload=None):
        self.login(user)
        body = payload or {
            "request_id": str(uuid.uuid4()),
            "thermal_zone": self.zone.pk,
            "entered_on": "2026-12-08",
            "initial_polyp_count": 5,
        }
        return self.client.post(
            reverse(CREATE_BOX_URL, args=[species_id, strain_id]),
            data=json.dumps(body),
            content_type="application/json",
            **self.headers(organization),
        )


class MemberSpeciesQueryTests(MemberSpeciesApiBase):
    def setUp(self):
        super().setUp()
        self.a_inactive_box.delete()
        self.a_strain_2.delete()

    def grow_species(self):
        for number in range(2, 17):
            strain = Strain.objects.create(
                organization=self.a,
                species=self.species,
                code=f"AUR-LOC-{number}",
                number=number,
                origin_code="LOC",
            )
            Box.objects.create(
                organization=self.a,
                strain=strain,
                global_code=f"AUR-LOC-{number}.001",
                box_number="001",
                thermal_zone=self.zone,
            )

    def warm_session(self, user):
        self.login(user)
        # force_login resets the activity marker, even for the same user.
        self.assertEqual(self.client.get(reverse("api_profile")).status_code, 200)

    def test_species_reads_have_fixed_query_budgets(self):
        for user in (self.viewer, self.admin):
            UserPreference.objects.get_or_create(user=user)

        endpoints = (
            (DETAIL_URL, self.species.pk, self.viewer, {}, 23, "strains"),
            (STRAINS_URL, self.species.pk, self.viewer, {}, 15, "strains"),
            (BOXES_URL, self.species.pk, self.viewer, {}, 17, "boxes"),
            (BOXES_URL, self.species.pk, self.viewer, {"view": "table"}, 11, "boxes"),
            (
                "api_admin_historical_species_detail",
                self.species.pk,
                self.admin,
                {"include": "box_table"},
                23,
                "box_table",
            ),
        )

        for size in (1, 16):
            if size > 1:
                self.grow_species()
            for endpoint, pk, user, params, budget, key in endpoints:
                self.warm_session(user)
                with self.subTest(endpoint=endpoint, params=params, size=size):
                    with self.assertNumQueries(budget):
                        response = self.client.get(
                            reverse(endpoint, args=[pk]),
                            params,
                            **self.headers(self.a),
                        )
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(len(response.json()[key]), size)

            profile, _ = InstitutionSpecies.objects.get_or_create(
                organization=self.a,
                species=self.species,
                defaults={"scientific_name": "Aurelia aurita"},
            )
            with self.subTest(endpoint="admin profile", size=size):
                # +1 constant read: previous names kept by a WoRMS update.
                with self.assertNumQueries(22):
                    response = self.client.get(
                        reverse(
                            "api_admin_institution_species_detail", args=[profile.pk]
                        ),
                        {"include": "box_table"},
                        **self.headers(self.a),
                    )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(len(response.json()["box_table"]), size)
            profile.delete()

    def test_strain_box_creation_has_a_fixed_query_budget(self):
        UserPreference.objects.get_or_create(user=self.tech)
        self.warm_session(self.tech)
        path = reverse(CREATE_BOX_URL, args=[self.species.pk, self.a_strain.pk])
        for size in (1, 16):
            if size > 1:
                self.grow_species()
            payload = {
                "request_id": str(uuid.uuid4()),
                "thermal_zone": self.zone.pk,
                "entered_on": "2026-12-08",
                "initial_polyp_count": 0,
            }
            with self.subTest(size=size):
                # Includes the box detail's two batched observer photo queries.
                with self.assertNumQueries(83):
                    response = self.client.post(
                        path,
                        payload,
                        content_type="application/json",
                        **self.headers(self.a),
                    )
                self.assertEqual(response.status_code, 201)


class MemberSpeciesReadTests(MemberSpeciesApiBase):
    def test_every_active_member_reads_the_detail_and_capabilities_follow_the_role(
        self,
    ):
        expected = {
            "ms_admin": {
                "can_add_box": True,
                "can_add_strain": True,
                "can_edit_strain": True,
                "can_edit_species": True,
                "can_use_worms": True,
            },
            "ms_tech": {
                "can_add_box": True,
                "can_add_strain": False,
                "can_edit_strain": False,
                "can_edit_species": False,
                "can_use_worms": False,
            },
            "ms_viewer": {
                "can_add_box": False,
                "can_add_strain": False,
                "can_edit_strain": False,
                "can_edit_species": False,
                "can_use_worms": False,
            },
        }
        for username, capabilities in expected.items():
            with self.subTest(role=username):
                user = get_user_model().objects.get(username=username)
                response = self.get(DETAIL_URL, self.species.pk, user, self.a)
                self.assertEqual(response.status_code, 200, response.content)
                body = response.json()
                self.assertEqual(body["capabilities"], capabilities)
                self.assertEqual(body["species_id"], self.species.pk)
                self.assertEqual(body["scientific_name"], "Aurelia aurita")
                self.assertEqual(body["shared_scientific_name"], "Aurelia aurita")
                self.assertEqual(body["species_code"], "AUR")
                self.assertEqual(body["strain_count"], 2)
                self.assertEqual(body["box_count"], 2)
                self.assertEqual(body["active_box_count"], 1)
                self.assertEqual(
                    [strain["id"] for strain in body["strains"]],
                    [self.a_strain.pk, self.a_strain_2.pk],
                )

    def test_strains_endpoint_lists_only_the_active_institution_eligible_strains(self):
        for user in (self.admin, self.tech, self.viewer):
            with self.subTest(user=user.username):
                response = self.get(STRAINS_URL, self.species.pk, user, self.a)
                self.assertEqual(response.status_code, 200, response.content)
                body = response.json()
                self.assertEqual(
                    sorted(strain["id"] for strain in body["strains"]),
                    sorted([self.a_strain.pk, self.a_strain_2.pk]),
                )
                self.assertNotIn(self.b_strain.pk, [s["id"] for s in body["strains"]])

    def test_boxes_endpoint_returns_only_own_institution_boxes_in_list_shape(self):
        response = self.get(BOXES_URL, self.species.pk, self.viewer, self.a)
        self.assertEqual(response.status_code, 200, response.content)
        boxes = response.json()["boxes"]
        self.assertEqual(
            sorted(box["id"] for box in boxes),
            sorted([self.a_box.pk, self.a_inactive_box.pk]),
        )
        for box in boxes:
            self.assertEqual(box["organization"]["id"], self.a.pk)
            self.assertEqual(box["species"]["id"], self.species.pk)
        self.assertEqual(boxes[0]["global_code"], "AUR-LOC-1.001")

    def test_compact_box_table_matches_list_values_and_masks_foreign_zones(self):
        # Simulate a legacy box pointing at a foreign zone without relaxing write validation.
        Box.objects.filter(pk=self.a_box.pk).update(thermal_zone=self.b_zone)
        Box.objects.filter(pk=self.a_inactive_box.pk).update(thermal_zone=self.zone)
        BiologicalMeasurement.objects.create(
            box=self.a_box,
            measured_on=date(2026, 12, 1),
            polyp_count=2,
            ephyrae_count=8,
        )
        BiologicalMeasurement.objects.create(
            box=self.a_box,
            measured_on=date(2026, 12, 8),
            polyp_count=0,
            ephyrae_count=0,
        )
        self.login(self.viewer)
        path = reverse(BOXES_URL, args=[self.species.pk])
        ordinary = self.client.get(path, **self.headers(self.a)).json()["boxes"]
        compact = self.client.get(path, {"view": "table"}, **self.headers(self.a))
        self.assertEqual(compact.status_code, 200)
        rows = compact.json()["boxes"]
        self.assertEqual(
            [row["id"] for row in rows], [self.a_box.pk, self.a_inactive_box.pk]
        )
        for row, full in zip(rows, ordinary, strict=True):
            for key, value in row.items():
                expected = full[key]
                if isinstance(value, dict):
                    expected = {field: expected[field] for field in value}
                self.assertEqual(value, expected, key)
        self.assertIsNone(rows[0]["thermal_zone"])
        self.assertEqual(
            rows[1]["thermal_zone"], {"id": self.zone.pk, "name": self.zone.name}
        )
        self.assertEqual(
            rows[0]["latest_measurement"], {"polyp_count": 0, "ephyrae_count": 0}
        )
        self.assertIsNone(rows[1]["latest_measurement"])

    def test_reader_gets_no_action_capability_but_still_reads(self):
        response = self.get(DETAIL_URL, self.species.pk, self.viewer, self.a)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()["capabilities"],
            {
                "can_add_box": False,
                "can_add_strain": False,
                "can_edit_strain": False,
                "can_edit_species": False,
                "can_use_worms": False,
            },
        )

    def test_non_member_and_foreign_member_are_refused_on_every_read(self):
        for name in (DETAIL_URL, STRAINS_URL, BOXES_URL):
            for user in (self.outsider, self.b_admin):
                with self.subTest(endpoint=name, user=user.username):
                    response = self.get(name, self.species.pk, user, self.a)
                    self.assertEqual(response.status_code, 403, response.content)

    def test_unauthenticated_is_refused(self):
        self.client.logout()
        for name in (DETAIL_URL, STRAINS_URL, BOXES_URL):
            with self.subTest(endpoint=name):
                response = self.client.get(
                    reverse(name, args=[self.species.pk]), **self.headers(self.a)
                )
                self.assertEqual(response.status_code, 403)

    def test_missing_organization_header_is_refused(self):
        self.login(self.viewer)
        for name in (DETAIL_URL, STRAINS_URL, BOXES_URL):
            with self.subTest(endpoint=name):
                response = self.client.get(reverse(name, args=[self.species.pk]))
                self.assertEqual(response.status_code, 403)

    def test_species_used_only_by_another_institution_is_not_found(self):
        # B uses species here; A members must not see B-only references.
        response = self.get(DETAIL_URL, self.b_species.pk, self.admin, self.a)
        self.assertEqual(response.status_code, 404)
        # And B members cannot read it in A's context (foreign membership refused).
        response = self.get(DETAIL_URL, self.species.pk, self.b_admin, self.a)
        self.assertEqual(response.status_code, 403)
        # B reads its own species in its own context.
        response = self.get(DETAIL_URL, self.b_species.pk, self.b_admin, self.b)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["species_code"], "CYA")
        self.assertEqual(
            [s["id"] for s in response.json()["strains"]], [self.b_species_strain.pk]
        )
        # The shared reference is readable by B members too, scoped to B's data.
        response = self.get(STRAINS_URL, self.species.pk, self.b_admin, self.b)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            [s["id"] for s in response.json()["strains"]], [self.b_strain.pk]
        )

    def test_unused_shared_species_is_not_found(self):
        response = self.get(DETAIL_URL, self.unused_species.pk, self.admin, self.a)
        self.assertEqual(response.status_code, 404)

    def test_foreign_ids_in_the_url_do_not_leak(self):
        # B's strain id and B-only species id, addressed in A's context.
        response = self.get(STRAINS_URL, self.species.pk, self.viewer, self.a)
        self.assertEqual(response.status_code, 200)
        response = self.get(BOXES_URL, self.b_species.pk, self.viewer, self.a)
        self.assertEqual(response.status_code, 404)


class MemberSpeciesBoxCreationTests(MemberSpeciesApiBase):
    def test_technician_creates_a_box_through_the_member_path(self):
        response = self.create_box(self.species.pk, self.a_strain.pk, self.tech, self.a)
        self.assertEqual(response.status_code, 201, response.content)
        body = response.json()
        self.assertEqual(body["global_code"], "AUR-LOC-1.002")
        self.assertEqual(body["strain"]["id"], self.a_strain.pk)
        self.assertEqual(body["organization"]["id"], self.a.pk)
        box = Box.objects.get(pk=body["id"])
        self.assertEqual(
            (box.organization_id, box.strain_id, box.status),
            (self.a.pk, self.a_strain.pk, "active"),
        )
        audit = AuditLog.objects.filter(
            action=AuditLog.Action.CREATION, object_type="box"
        ).get()
        self.assertEqual(
            (audit.organization_id, audit.user_id), (self.a.pk, self.tech.pk)
        )

    def test_admin_creates_a_box_too(self):
        response = self.create_box(
            self.species.pk, self.a_strain.pk, self.admin, self.a
        )
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()["global_code"], "AUR-LOC-1.002")

    def test_reader_is_refused_and_writes_nothing(self):
        before = Box.objects.count()
        response = self.create_box(
            self.species.pk, self.a_strain.pk, self.viewer, self.a
        )
        self.assertEqual(response.status_code, 403)
        self.assertEqual(Box.objects.count(), before)
        self.assertFalse(AuditLog.objects.filter(object_type="box").exists())

    def test_non_member_and_foreign_member_are_refused(self):
        for user in (self.outsider, self.b_admin):
            with self.subTest(user=user.username):
                response = self.create_box(
                    self.species.pk, self.a_strain.pk, user, self.a
                )
                self.assertEqual(response.status_code, 403)
        self.assertEqual(Box.objects.count(), 3)

    def test_foreign_strain_or_species_ids_are_not_found(self):
        # B's strain of the same shared species, addressed in A's context.
        response = self.create_box(self.species.pk, self.b_strain.pk, self.tech, self.a)
        self.assertEqual(response.status_code, 404, response.content)
        # B-only species.
        response = self.create_box(
            self.b_species.pk, self.b_species_strain.pk, self.tech, self.a
        )
        self.assertEqual(response.status_code, 404)
        # Unused species.
        response = self.create_box(
            self.unused_species.pk, self.a_strain.pk, self.tech, self.a
        )
        self.assertEqual(response.status_code, 404)
        # A strain of another species of A.
        other = Strain.objects.create(
            organization=self.a,
            species=self.unused_species,
            code="PEL-A-1",
            number=1,
            origin_code="A",
        )
        response = self.create_box(self.species.pk, other.pk, self.tech, self.a)
        self.assertEqual(response.status_code, 404)
        self.assertEqual(Box.objects.count(), 3)

    def test_mismatched_strain_in_payload_is_rejected(self):
        response = self.create_box(
            self.species.pk,
            self.a_strain.pk,
            self.tech,
            self.a,
            payload={
                "request_id": str(uuid.uuid4()),
                "strain": self.a_strain_2.pk,
                "thermal_zone": self.zone.pk,
                "entered_on": "2026-12-08",
                "initial_polyp_count": 5,
            },
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("strain", response.json())
        self.assertEqual(Box.objects.count(), 3)

    def test_replay_with_same_request_id_returns_the_same_box(self):
        payload = {
            "request_id": str(uuid.uuid4()),
            "thermal_zone": self.zone.pk,
            "entered_on": "2026-12-08",
            "initial_polyp_count": 5,
        }
        first = self.create_box(
            self.species.pk, self.a_strain.pk, self.tech, self.a, payload=payload
        )
        second = self.create_box(
            self.species.pk, self.a_strain.pk, self.tech, self.a, payload=payload
        )
        self.assertEqual((first.status_code, second.status_code), (201, 200))
        self.assertEqual(first.json()["id"], second.json()["id"])
        self.assertEqual(Box.objects.count(), 4)

    def test_missing_organization_header_is_refused(self):
        self.login(self.tech)
        response = self.client.post(
            reverse(CREATE_BOX_URL, args=[self.species.pk, self.a_strain.pk]),
            data=json.dumps(
                {
                    "request_id": str(uuid.uuid4()),
                    "thermal_zone": self.zone.pk,
                    "entered_on": "2026-12-08",
                    "initial_polyp_count": 5,
                }
            ),
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 403)
        self.assertEqual(Box.objects.count(), 3)

    def test_foreign_zone_is_rejected_by_the_service(self):
        response = self.create_box(
            self.species.pk,
            self.a_strain.pk,
            self.tech,
            self.a,
            payload={
                "request_id": str(uuid.uuid4()),
                "thermal_zone": self.b_zone.pk,
                "entered_on": "2026-12-08",
                "initial_polyp_count": 5,
            },
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("thermal_zone", response.json())
        self.assertEqual(Box.objects.count(), 3)


class AdminRoutesStayAdminOnlyTests(MemberSpeciesApiBase):
    def test_admin_species_list_still_refuses_non_admins(self):
        for user in (self.tech, self.viewer):
            with self.subTest(user=user.username):
                self.login(user)
                response = self.client.get(
                    reverse(ADMIN_LIST_URL), **self.headers(self.a)
                )
                self.assertEqual(response.status_code, 403)
        self.login(self.admin)
        response = self.client.get(reverse(ADMIN_LIST_URL), **self.headers(self.a))
        self.assertEqual(response.status_code, 200)


class MemberSpeciesMembershipEdgeCaseTests(MemberSpeciesApiBase):
    def test_box_capability_matches_member_write_authority_for_every_role(self):
        users = get_user_model().objects
        root = users.create_user(
            username="ms_capability_root",
            email="ms_capability_root@example.org",
            password="secret",
            is_superuser=True,
        )
        inactive = users.create_user(
            username="ms_capability_inactive",
            email="ms_capability_inactive@example.org",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=inactive,
            organization=self.a,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
            is_active=False,
        )

        cases = (
            ("reader", self.viewer, False, 403),
            ("technician", self.tech, True, 201),
            ("admin", self.admin, True, 201),
            ("superuser without membership", root, False, 403),
            ("inactive membership", inactive, None, 403),
        )
        for label, user, expected_capability, expected_status in cases:
            with self.subTest(role=label):
                detail = self.get(DETAIL_URL, self.species.pk, user, self.a)
                if expected_capability is None:
                    self.assertEqual(detail.status_code, 403, detail.content)
                else:
                    self.assertEqual(detail.status_code, 200, detail.content)
                    self.assertEqual(
                        detail.json()["capabilities"]["can_add_box"],
                        expected_capability,
                    )

                response = self.create_box(
                    self.species.pk, self.a_strain.pk, user, self.a
                )
                self.assertEqual(
                    response.status_code, expected_status, response.content
                )

    def test_inactive_membership_is_refused_on_every_endpoint_and_write(self):
        users = get_user_model().objects
        inactive = users.create_user(
            username="ms_inactive", email="ms_inactive@example.org", password="secret"
        )
        OrganizationMembership.objects.create(
            user=inactive,
            organization=self.a,
            role=OrganizationMembership.Role.ADMIN,
            is_active=False,
        )
        for name in (DETAIL_URL, STRAINS_URL, BOXES_URL):
            with self.subTest(endpoint=name):
                response = self.get(name, self.species.pk, inactive, self.a)
                self.assertEqual(response.status_code, 403, response.content)
        before = Box.objects.count()
        response = self.create_box(self.species.pk, self.a_strain.pk, inactive, self.a)
        self.assertEqual(response.status_code, 403, response.content)
        self.assertEqual(Box.objects.count(), before)

    def test_superuser_without_membership_never_returns_500(self):
        # The shared authorization helpers admit a platform superuser to every
        # active institution, exactly like the ordinary box list and
        # /api/boxes/automatic/; what matters here is that no endpoint 500s.
        users = get_user_model().objects
        root = users.create_user(
            username="ms_root",
            email="ms_root@example.org",
            password="secret",
            is_superuser=True,
        )
        self.assertFalse(OrganizationMembership.objects.filter(user=root).exists())
        for name in (DETAIL_URL, STRAINS_URL, BOXES_URL):
            with self.subTest(endpoint=name):
                response = self.get(name, self.species.pk, root, self.a)
                self.assertEqual(response.status_code, 200, response.content)
                self.assertNotEqual(response.status_code, 500)
        detail = self.get(DETAIL_URL, self.species.pk, root, self.a).json()
        self.assertEqual(
            detail["capabilities"],
            {
                "can_add_box": False,
                "can_add_strain": True,
                "can_edit_strain": True,
                "can_edit_species": True,
                "can_use_worms": True,
            },
        )
        # Box creation records its initial measurement, whose write authority
        # requires an active product role; a platform superuser without an
        # active membership therefore cannot create a box from this page.
        response = self.create_box(self.species.pk, self.a_strain.pk, root, self.a)
        self.assertNotEqual(response.status_code, 500)
        self.assertEqual(response.status_code, 403, response.content)
        self.login(root)
        automatic = self.client.post(
            reverse("api_box_automatic"),
            data=json.dumps(
                {
                    "request_id": str(uuid.uuid4()),
                    "strain": self.a_strain.pk,
                    "thermal_zone": self.zone.pk,
                    "entered_on": "2026-12-08",
                    "initial_polyp_count": 5,
                }
            ),
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(automatic.status_code, response.status_code)
        self.assertEqual(Box.objects.count(), 3)

    def test_box_list_keeps_foreign_zone_masking(self):
        # Legacy inconsistent state: a box of A referencing a zone of B.
        masked = Box.objects.create(
            organization=self.a,
            strain=self.a_strain,
            thermal_zone=self.b_zone,
            global_code="AUR-LOC-1.002",
            box_number="002",
            local_code="",
            status=Box.Status.ACTIVE,
        )
        own_zone_box = Box.objects.create(
            organization=self.a,
            strain=self.a_strain,
            thermal_zone=self.zone,
            global_code="AUR-LOC-1.003",
            box_number="003",
            local_code="",
            status=Box.Status.ACTIVE,
        )
        response = self.get(BOXES_URL, self.species.pk, self.viewer, self.a)
        self.assertEqual(response.status_code, 200, response.content)
        rows = {box["id"]: box for box in response.json()["boxes"]}
        self.assertIsNone(
            rows[masked.pk]["thermal_zone"],
            "a zone of another institution is never revealed, nor its temperature",
        )
        self.assertNotIn("target_temperature_c", str(rows[masked.pk]))
        # The institution's own zone stays visible: the masking is selective.
        self.assertEqual(rows[own_zone_box.pk]["thermal_zone"]["id"], self.zone.pk)


class MemberSpeciesHistoricalBoxCreationParityTests(MemberSpeciesApiBase):
    """Box creation for a historical species follows exactly the Administration rule.

    The member species path and /api/boxes/automatic/ (the route the
    Administration species page's "Nouvelle boîte" uses) both delegate to the
    same ``create_automatic_box`` service; these tests prove both paths behave
    identically for a species that is no longer in the institution profile.
    """

    def setUp(self):
        super().setUp()
        # A shared reference used by A only through a legacy unowned strain:
        # no InstitutionSpecies profile, no code assignment.
        self.historical_species = Species.objects.create(
            scientific_name="Legacy medusa", genus_species_code="LEG"
        )
        self.historical_strain = Strain.objects.create(
            organization=None,
            species=self.historical_species,
            code="LEG-OLD-1",
            number=1,
            origin_code="OLD",
        )
        Box.objects.create(
            organization=self.a,
            strain=self.historical_strain,
            global_code="LEG-OLD-1.001",
            box_number="001",
            local_code="",
            status=Box.Status.ACTIVE,
        )
        # A second historical species whose strain code cannot number a box.
        self.unusable_species = Species.objects.create(
            scientific_name="Broken legacy", genus_species_code="BRK"
        )
        self.unusable_strain = Strain.objects.create(
            organization=self.a,
            species=self.unusable_species,
            code="not-a-canonical-code",
        )

    def automatic_box(self, user, organization, strain, payload):
        self.login(user)
        return self.client.post(
            reverse("api_box_automatic"),
            data=json.dumps(payload),
            content_type="application/json",
            **self.headers(organization),
        )

    def test_historical_species_is_readable_without_profile(self):
        response = self.get(DETAIL_URL, self.historical_species.pk, self.viewer, self.a)
        self.assertEqual(response.status_code, 200, response.content)
        body = response.json()
        self.assertIsNone(body["institution_species_id"])
        self.assertTrue(body["requires_historical_adoption"])
        self.assertEqual(
            [s["id"] for s in body["strains"]], [self.historical_strain.pk]
        )

    def test_usable_historical_strain_creates_on_both_paths_with_the_same_rule(self):
        member_payload = {
            "request_id": str(uuid.uuid4()),
            "thermal_zone": self.zone.pk,
            "entered_on": "2026-12-08",
            "initial_polyp_count": 5,
        }
        member = self.create_box(
            self.historical_species.pk,
            self.historical_strain.pk,
            self.tech,
            self.a,
            payload=member_payload,
        )
        admin_path = self.automatic_box(
            self.tech,
            self.a,
            self.historical_strain,
            {
                **member_payload,
                "strain": self.historical_strain.pk,
                "request_id": str(uuid.uuid4()),
            },
        )
        self.assertEqual(member.status_code, 201, member.content)
        self.assertEqual(admin_path.status_code, 201, admin_path.content)
        # Both number from the same AAA-BBB-X namespace of the strain code.
        codes = sorted(
            Box.objects.filter(strain=self.historical_strain).values_list(
                "global_code", flat=True
            )
        )
        self.assertEqual(codes, ["LEG-OLD-1.001", "LEG-OLD-1.002", "LEG-OLD-1.003"])

    def test_unusable_historical_strain_is_refused_identically_on_both_paths(self):
        member = self.create_box(
            self.unusable_species.pk, self.unusable_strain.pk, self.tech, self.a
        )
        admin_path = self.automatic_box(
            self.tech,
            self.a,
            self.unusable_strain,
            {
                "request_id": str(uuid.uuid4()),
                "strain": self.unusable_strain.pk,
                "thermal_zone": self.zone.pk,
                "entered_on": "2026-12-08",
                "initial_polyp_count": 5,
            },
        )
        self.assertEqual(member.status_code, 400, member.content)
        self.assertEqual(admin_path.status_code, 400, admin_path.content)
        self.assertIn("strain", member.json())
        self.assertIn("strain", admin_path.json())
        self.assertFalse(Box.objects.filter(strain=self.unusable_strain).exists())
