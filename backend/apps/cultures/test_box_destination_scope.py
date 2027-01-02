from datetime import timedelta

from django.contrib.auth import get_user_model
from django.urls import reverse
from django.utils import timezone, translation
from rest_framework.test import APITestCase

from apps.accounts.models import OrganizationMembership, UserPreference
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import (
    Box,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    SubcultureAllocation,
    SubcultureEvent,
    ThermalZone,
)
from .polyp_state import resolve_current_polyp_state
from .serializers import (
    BoxActivateSerializer,
    BoxInitialLocationSerializer,
    BoxMoveCreateSerializer,
    BoxQualifySerializer,
    SubcultureCreateSerializer,
)

ADMIN_ROUTES = (
    "api_box_activate",
    "api_box_qualify",
    "api_admin_box_initial_location",
)
LAB_ROUTES = ("api_box_move", "api_box_subcultures")
ALL_ROUTES = ADMIN_ROUTES + LAB_ROUTES


class BoxDestinationScopeTests(APITestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Synthetic institution A")
        cls.other_organization = Organization.objects.create(
            name="Synthetic institution B"
        )
        user_model = get_user_model()
        for name, role in (
            ("technician", OrganizationMembership.Role.LAB_TECHNICIAN),
            ("viewer", OrganizationMembership.Role.VIEWER),
            ("admin", OrganizationMembership.Role.ADMIN),
            ("dual_admin", OrganizationMembership.Role.ADMIN),
        ):
            user = user_model.objects.create_user(
                username=name, email=f"{name}@example.org"
            )
            setattr(cls, name, user)
            OrganizationMembership.objects.create(
                user=user, organization=cls.organization, role=role
            )
        OrganizationMembership.objects.create(
            user=cls.dual_admin,
            organization=cls.other_organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        cls.superuser = user_model.objects.create_superuser(
            username="test-root", email="test-root@example.org"
        )
        cls.destination = ThermalZone.objects.create(
            organization=cls.organization, name="Destination"
        )
        cls.origin = ThermalZone.objects.create(
            organization=cls.organization, name="Origin"
        )
        cls.inactive = ThermalZone.objects.create(
            organization=cls.organization, name="Inactive", is_active=False
        )
        cls.foreign = ThermalZone.objects.create(
            organization=cls.other_organization, name="Foreign"
        )
        cls.absent_id = cls.foreign.pk + 1000
        species = Species.objects.create(
            scientific_name="Aurelia synthetic", genus_species_code="ASZ"
        )
        strain = Strain.objects.create(
            species=species, organization=cls.organization, code="ASZ-LAB-1"
        )
        cls.boxes = {}
        fixtures = (
            ("api_box_activate", Box.Status.INACTIVE, None),
            ("api_box_qualify", Box.Status.PENDING_REVIEW, None),
            ("api_admin_box_initial_location", Box.Status.ACTIVE, None),
            ("api_box_move", Box.Status.ACTIVE, cls.origin),
            ("api_box_subcultures", Box.Status.ACTIVE, cls.origin),
        )
        for i, (route, status, zone) in enumerate(fixtures, 1):
            number = f"{i:03d}"
            cls.boxes[route] = Box.objects.create(
                organization=cls.organization,
                strain=strain,
                global_code=f"{strain.code}.{number}",
                box_number=number,
                status=status,
                thermal_zone=zone,
            )
        BoxLocation.objects.create(
            box=cls.boxes["api_box_move"],
            thermal_zone=cls.origin,
            starts_at=timezone.now() - timedelta(days=1),
        )
        BiologicalMeasurement.objects.create(
            box=cls.boxes["api_box_subcultures"],
            measured_on=timezone.localdate(),
            polyp_count=5,
            user=cls.technician,
        )

    def payload(self, route, zone_id):
        if route == "api_box_subcultures":
            box = self.boxes[route]
            box.refresh_from_db()
            return {
                "expected_current_state_revision": resolve_current_polyp_state(box)[
                    "revision"
                ],
                "children": [
                    {"thermal_zone_id": self.destination.pk, "allocated_polyps": 0},
                    {"thermal_zone_id": zone_id, "allocated_polyps": 1},
                ],
            }
        data = {"thermal_zone_id": zone_id}
        if route == "api_box_qualify":
            data["target_status"] = Box.Status.ACTIVE
        if route == "api_box_move":
            data["expected_thermal_zone_id"] = self.origin.pk
        return data

    def post(self, route, zone_id, organization=None):
        return self.client.post(
            reverse(route, args=[self.boxes[route].pk]),
            self.payload(route, zone_id),
            format="json",
            HTTP_X_ORGANIZATION_ID=str((organization or self.organization).pk),
        )

    def snapshot(self):
        return [
            list(model.objects.order_by("pk").values())
            for model in (
                Box,
                BoxLocation,
                BoxMovement,
                BoxLineage,
                SubcultureEvent,
                SubcultureAllocation,
                AuditLog,
            )
        ]

    def test_unavailable_destinations_return_identical_field_errors_without_writes(
        self,
    ):
        before = self.snapshot()
        for user, routes in (
            (self.technician, LAB_ROUTES),
            (self.admin, ALL_ROUTES),
            (self.dual_admin, ALL_ROUTES),
            (self.superuser, ALL_ROUTES),
        ):
            self.client.force_login(user)
            for route in routes:
                with self.subTest(user=user.username, route=route):
                    missing, inactive, foreign = (
                        self.post(route, pk)
                        for pk in (self.absent_id, self.inactive.pk, self.foreign.pk)
                    )
                    self.assertEqual(
                        [r.status_code for r in (missing, inactive, foreign)], [400] * 3
                    )
                    self.assertEqual(
                        (inactive.content, foreign.content),
                        (missing.content, missing.content),
                    )
                    error = missing.data
                    if route == "api_box_subcultures":
                        error = missing.data["children"][1]
                        self.assertEqual(missing.data, {"children": {1: error}})
                    self.assertEqual(list(error), ["thermal_zone_id"])
                    self.assertEqual(error["thermal_zone_id"][0].code, "does_not_exist")
        self.assertEqual(self.snapshot(), before)

    def test_non_writers_cannot_use_an_active_local_destination(self):
        for user, routes in (
            (self.viewer, ALL_ROUTES),
            (self.technician, ADMIN_ROUTES),
        ):
            self.client.force_login(user)
            for route in routes:
                with self.subTest(user=user.username, route=route):
                    response = self.post(route, self.destination.pk)
                    self.assertEqual(response.status_code, 403, response.content)

    def test_switching_institutions_does_not_grant_access_to_the_original_box(self):
        for user in (self.dual_admin, self.superuser):
            self.client.force_login(user)
            for route in ALL_ROUTES:
                with self.subTest(user=user.username, route=route):
                    response = self.post(
                        route, self.foreign.pk, organization=self.other_organization
                    )
                    self.assertEqual(response.status_code, 404, response.content)

    def assert_can_use_local_destination(self, user, routes):
        self.client.force_login(user)
        for route in routes:
            with self.subTest(user=user.username, route=route):
                box = self.boxes[route]
                response = self.post(route, self.destination.pk)
                if route == "api_box_subcultures":
                    self.assertEqual(response.status_code, 201, response.content)
                    event = SubcultureEvent.objects.get(parent_box=box)
                    self.assertEqual(
                        list(
                            event.allocations.order_by("position").values_list(
                                "child_box__thermal_zone_id", "allocated_polyps"
                            )
                        ),
                        [(self.destination.pk, 0), (self.destination.pk, 1)],
                    )
                else:
                    self.assertEqual(response.status_code, 200, response.content)
                    box.refresh_from_db()
                    self.assertEqual(box.status, Box.Status.ACTIVE)
                    self.assertEqual(box.thermal_zone_id, self.destination.pk)
                    self.assertEqual(
                        box.movements.get().to_thermal_zone_id, self.destination.pk
                    )

    def test_technician_can_move_and_subculture_locally(self):
        self.assert_can_use_local_destination(self.technician, LAB_ROUTES)

    def test_admin_can_use_all_five_writes_locally(self):
        self.assert_can_use_local_destination(self.admin, ALL_ROUTES)

    def test_dual_admin_can_use_all_five_writes_locally(self):
        self.assert_can_use_local_destination(self.dual_admin, ALL_ROUTES)

    def test_superuser_can_use_all_five_writes_locally(self):
        self.assert_can_use_local_destination(self.superuser, ALL_ROUTES)

    def test_destination_error_uses_the_interface_language(self):
        self.client.force_login(self.technician)
        bodies = set()
        message = (
            "Select a valid choice. That choice is not one of the available choices."
        )
        for language in ("en", "fr", "ja"):
            with self.subTest(language=language):
                UserPreference.objects.update_or_create(
                    user=self.technician, defaults={"interface_language": language}
                )
                missing = self.post("api_box_move", self.absent_id)
                self.assertEqual(missing.status_code, 400)
                self.assertEqual(
                    self.post("api_box_move", self.foreign.pk).content, missing.content
                )
                self.assertEqual(
                    self.post("api_box_move", self.inactive.pk).content, missing.content
                )
                with translation.override(language):
                    self.assertEqual(
                        missing.json(),
                        {"thermal_zone_id": [translation.gettext(message)]},
                    )
                bodies.add(missing.content)
        self.assertEqual(len(bodies), 3)

    def test_destination_fields_fail_closed_without_context(self):
        for serializer_class in (
            BoxActivateSerializer,
            BoxQualifySerializer,
            BoxInitialLocationSerializer,
            BoxMoveCreateSerializer,
            SubcultureCreateSerializer,
        ):
            with (
                self.subTest(serializer=serializer_class.__name__),
                self.assertNumQueries(0),
            ):
                fields = serializer_class().fields
                if serializer_class is SubcultureCreateSerializer:
                    fields = fields["children"].child.fields
                self.assertEqual(list(fields["thermal_zone_id"].get_queryset()), [])
