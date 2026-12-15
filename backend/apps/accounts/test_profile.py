from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse

from apps.organizations.models import Organization

from .models import OrganizationMembership


class ProfileAdminScopeTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.user = User.objects.create_user(
            username="mixed-role", email="mixed@example.org"
        )
        cls.superuser = User.objects.create_superuser(
            username="superuser", email="superuser@example.org"
        )
        cls.admin_org = Organization.objects.create(name="Admin lab")
        cls.viewer_org = Organization.objects.create(name="Viewer lab")
        cls.technician_org = Organization.objects.create(name="Technician lab")
        cls.inactive_org = Organization.objects.create(
            name="Closed lab", is_active=False
        )
        cls.inactive_membership_org = Organization.objects.create(name="Former lab")
        for organization, role, is_active in (
            (cls.admin_org, OrganizationMembership.Role.ADMIN, True),
            (cls.viewer_org, OrganizationMembership.Role.VIEWER, True),
            (cls.technician_org, OrganizationMembership.Role.LAB_TECHNICIAN, True),
            (cls.inactive_org, OrganizationMembership.Role.ADMIN, True),
            (cls.inactive_membership_org, OrganizationMembership.Role.ADMIN, False),
        ):
            OrganizationMembership.objects.create(
                user=cls.user, organization=organization, role=role, is_active=is_active
            )

    def test_profile_separates_admin_scope_from_viewer_and_technician_access(self):
        self.client.force_login(self.user)
        for organization in (self.viewer_org, self.technician_org):
            with self.subTest(organization=organization):
                headers = {"HTTP_X_ORGANIZATION_ID": str(organization.pk)}
                response = self.client.get(reverse("api_profile"), **headers)
                self.assertEqual(response.status_code, 200)
                profile = response.json()
                self.assertEqual(profile["active_organization"]["id"], organization.pk)
                self.assertEqual(profile["admin_organization_ids"], [self.admin_org.pk])
                self.assertEqual(
                    [org["id"] for org in profile["organizations"]],
                    [self.admin_org.pk, self.technician_org.pk, self.viewer_org.pk],
                )
                self.assertEqual(
                    self.client.get(
                        reverse("api_account_members"), **headers
                    ).status_code,
                    403,
                )

    def test_patch_updates_preferences_but_does_not_accept_admin_scope(self):
        self.client.force_login(self.user)
        url = reverse("api_profile")
        response = self.client.patch(
            url,
            {
                "interface_language": "en",
                "admin_organization_ids": [self.viewer_org.pk],
            },
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["admin_organization_ids"], [self.admin_org.pk])
        self.assertEqual(response.json()["interface_language"], "en")
        self.assertEqual(self.client.get(url).json(), response.json())

    @override_settings(PASSWORD_RESET_TIMEOUT=1234)
    def test_profile_returns_configured_timeout_and_ignores_patch_value(self):
        self.client.force_login(self.user)
        url = reverse("api_profile")
        field = "password_reset_timeout_seconds"
        responses = {
            "GET": self.client.get(url),
            "PATCH": self.client.patch(
                url, {field: 9999}, content_type="application/json"
            ),
        }
        for method, response in responses.items():
            with self.subTest(method=method):
                self.assertEqual(response.status_code, 200)
                timeout = response.json()[field]
                self.assertIs(type(timeout), int)
                self.assertEqual(timeout, 1234)

    def test_superuser_can_administer_only_active_institutions_without_memberships(
        self,
    ):
        self.client.force_login(self.superuser)
        url = reverse("api_profile")
        response = self.client.get(url)
        self.assertEqual(response.status_code, 200)
        profile = response.json()
        self.assertEqual(profile["memberships"], [])
        active_ids = [
            self.admin_org.pk,
            self.inactive_membership_org.pk,
            self.technician_org.pk,
            self.viewer_org.pk,
        ]
        self.assertCountEqual(profile["admin_organization_ids"], active_ids)
        self.assertCountEqual(
            [org["id"] for org in profile["organizations"]],
            [*active_ids, self.inactive_org.pk],
        )
        self.assertEqual(
            self.client.get(
                url, HTTP_X_ORGANIZATION_ID=str(self.inactive_org.pk)
            ).status_code,
            403,
        )
