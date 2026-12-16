from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TransactionTestCase

from config.migration_test_utils import MigrationExecutor
from rest_framework.test import APITestCase

from apps.organizations.models import Organization

from .models import OrganizationMembership, UserPreference


class ProfilePreferencesAPITests(APITestCase):
    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="pref-user",
            email="pref-user@example.test",
            password="StrongPassword123!",
        )
        self.other_user = user_model.objects.create_user(
            username="other-pref-user",
            email="other-pref-user@example.test",
            password="StrongPassword123!",
        )
        self.org_a = Organization.objects.create(name="Lab Alpha", slug="lab-alpha")
        self.org_b = Organization.objects.create(name="Lab Beta", slug="lab-beta")
        self.org_other = Organization.objects.create(
            name="Lab Foreign", slug="lab-foreign"
        )
        self.org_inactive = Organization.objects.create(
            name="Lab Archived", slug="lab-archived", is_active=False
        )
        self.membership_a = OrganizationMembership.objects.create(
            user=self.user,
            organization=self.org_a,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        self.membership_b = OrganizationMembership.objects.create(
            user=self.user,
            organization=self.org_b,
            role=OrganizationMembership.Role.VIEWER,
        )
        OrganizationMembership.objects.create(
            user=self.user,
            organization=self.org_inactive,
            role=OrganizationMembership.Role.VIEWER,
        )
        OrganizationMembership.objects.create(
            user=self.other_user,
            organization=self.org_other,
            role=OrganizationMembership.Role.ADMIN,
        )

    def test_profile_returns_safe_defaults_without_organization_header(self):
        self.client.force_authenticate(user=self.user)

        response = self.client.get("/api/profile/")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["interface_language"], "fr")
        self.assertEqual(response.data["overview_grouping"], "weekday")
        self.assertEqual(response.data["locations_grouping"], "temperature")
        self.assertEqual(response.data["box_search_filter_desktop"], "active")
        self.assertEqual(response.data["box_search_filter_tablet"], "active")
        self.assertEqual(response.data["box_search_filter_phone"], "active")
        self.assertIsNone(response.data["default_organization_id"])

    def test_patch_updates_preferences_independently_and_preserves_siblings(self):
        self.client.force_authenticate(user=self.user)

        first = self.client.patch(
            "/api/profile/",
            {
                "overview_grouping": "location",
                "locations_grouping": "block",
                "box_search_filter_desktop": "all",
                "box_search_filter_phone": "inactive",
                "default_organization_id": self.org_b.id,
            },
            format="json",
        )
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.data["overview_grouping"], "location")
        self.assertEqual(first.data["locations_grouping"], "block")
        self.assertEqual(first.data["box_search_filter_desktop"], "all")
        self.assertEqual(first.data["box_search_filter_tablet"], "active")
        self.assertEqual(first.data["box_search_filter_phone"], "inactive")
        self.assertEqual(first.data["default_organization_id"], self.org_b.id)

        second = self.client.patch(
            "/api/profile/",
            {"box_search_filter_tablet": "all"},
            format="json",
        )
        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.data["overview_grouping"], "location")
        self.assertEqual(second.data["locations_grouping"], "block")
        self.assertEqual(second.data["box_search_filter_desktop"], "all")
        self.assertEqual(second.data["box_search_filter_tablet"], "all")
        self.assertEqual(second.data["box_search_filter_phone"], "inactive")
        self.assertEqual(second.data["default_organization_id"], self.org_b.id)

        cleared = self.client.patch(
            "/api/profile/",
            {"default_organization_id": None},
            format="json",
        )
        self.assertEqual(cleared.status_code, 200)
        self.assertIsNone(cleared.data["default_organization_id"])

    def test_patch_rejects_invalid_choices_and_unauthorized_default_organization(self):
        self.client.force_authenticate(user=self.user)

        for payload in [
            {"overview_grouping": "invalid"},
            {"locations_grouping": "name"},
            {"box_search_filter_desktop": "pending"},
            {"box_search_filter_tablet": "archived"},
            {"box_search_filter_phone": ""},
            {"default_organization_id": self.org_other.id},
            {"default_organization_id": self.org_inactive.id},
            {"default_organization_id": 999999},
            {"default_organization_id": 0},
        ]:
            with self.subTest(payload=payload):
                response = self.client.patch("/api/profile/", payload, format="json")
                self.assertEqual(response.status_code, 400)

        self.membership_b.is_active = False
        self.membership_b.save(update_fields=["is_active"])
        inactive_membership_response = self.client.patch(
            "/api/profile/",
            {"default_organization_id": self.org_b.id},
            format="json",
        )
        self.assertEqual(inactive_membership_response.status_code, 400)

    def test_membership_loss_falls_back_to_none_without_error(self):
        self.client.force_authenticate(user=self.user)

        saved = self.client.patch(
            "/api/profile/",
            {"default_organization_id": self.org_a.id},
            format="json",
        )
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.data["default_organization_id"], self.org_a.id)

        self.membership_a.is_active = False
        self.membership_a.save(update_fields=["is_active"])

        after_loss = self.client.get("/api/profile/")
        self.assertEqual(after_loss.status_code, 200)
        self.assertIsNone(after_loss.data["default_organization_id"])

        other_update = self.client.patch(
            "/api/profile/",
            {"overview_grouping": "species"},
            format="json",
        )
        self.assertEqual(other_update.status_code, 200)
        self.assertEqual(other_update.data["overview_grouping"], "species")
        self.assertIsNone(other_update.data["default_organization_id"])

    def test_organization_deactivation_falls_back_to_none_without_error(self):
        self.client.force_authenticate(user=self.user)

        self.client.patch(
            "/api/profile/",
            {"default_organization_id": self.org_a.id},
            format="json",
        )
        self.org_a.is_active = False
        self.org_a.save(update_fields=["is_active"])

        response = self.client.get("/api/profile/")
        self.assertEqual(response.status_code, 200)
        self.assertIsNone(response.data["default_organization_id"])

    def test_permissions_only_allow_authenticated_user_own_preferences(self):
        unauth_get = self.client.get("/api/profile/")
        self.assertEqual(unauth_get.status_code, 403)
        unauth_patch = self.client.patch(
            "/api/profile/", {"overview_grouping": "none"}, format="json"
        )
        self.assertEqual(unauth_patch.status_code, 403)

        other_pref = UserPreference.objects.create(
            user=self.other_user,
            overview_grouping=UserPreference.OverviewGrouping.SPECIES,
        )
        self.client.force_authenticate(user=self.user)
        response = self.client.patch(
            "/api/profile/",
            {
                "user": self.other_user.id,
                "user_id": self.other_user.id,
                "overview_grouping": "none",
            },
            format="json",
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["id"], self.user.id)
        self.assertEqual(response.data["overview_grouping"], "none")
        other_pref.refresh_from_db()
        self.assertEqual(
            other_pref.overview_grouping, UserPreference.OverviewGrouping.SPECIES
        )


class AccountSessionMigrationTests(TransactionTestCase):
    def test_account_session_migration_reverses_without_removing_sessions(self):
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        before = [
            ("accounts", "0011_userpreference_profile_preferences"),
            ("sessions", "0001_initial"),
        ]
        after = [
            ("accounts", "0012_account_session"),
            ("sessions", "0001_initial"),
        ]

        executor.migrate(before)
        before_apps = executor.loader.project_state(before).apps
        User = before_apps.get_model("auth", "User")
        Session = before_apps.get_model("sessions", "Session")
        user = User.objects.create(
            username="session-migration-user",
            email="session-migration@example.test",
            password="!",
        )
        session = Session.objects.create(
            session_key="session-migration-key",
            session_data="e30=",
            expire_date="2099-01-01T00:00:00Z",
        )

        executor = MigrationExecutor(connection)
        executor.migrate(after)
        after_apps = executor.loader.project_state(after).apps
        AccountSession = after_apps.get_model("accounts", "AccountSession")
        AccountSession.objects.create(
            user_id=user.pk,
            session_id=session.session_key,
            device="unknown",
            signed_in_at=None,
            last_activity_at="2026-01-01T00:00:00Z",
        )

        MigrationExecutor(connection).migrate(before)
        reversed_apps = MigrationExecutor(connection).loader.project_state(before).apps
        self.assertTrue(
            reversed_apps.get_model("sessions", "Session")
            .objects.filter(session_key=session.session_key)
            .exists()
        )
        with self.assertRaises(LookupError):
            reversed_apps.get_model("accounts", "AccountSession")

        MigrationExecutor(connection).migrate(after)
        forward_apps = MigrationExecutor(connection).loader.project_state(after).apps
        self.assertTrue(
            forward_apps.get_model("sessions", "Session")
            .objects.filter(session_key=session.session_key)
            .exists()
        )
        self.assertFalse(
            forward_apps.get_model("accounts", "AccountSession")
            .objects.filter(session_id=session.session_key)
            .exists()
        )

    def test_inventory_migration_reverses_without_removing_session_rows(self):
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        before = [
            ("accounts", "0012_account_session"),
            ("sessions", "0001_initial"),
        ]
        after = [
            ("accounts", "0013_account_session_inventory"),
            ("sessions", "0001_initial"),
        ]

        executor.migrate(before)
        before_apps = executor.loader.project_state(before).apps
        User = before_apps.get_model("auth", "User")
        Session = before_apps.get_model("sessions", "Session")
        user = User.objects.create(
            username="inventory-migration-user",
            email="inventory-migration@example.test",
            password="!",
        )
        session = Session.objects.create(
            session_key="inventory-migration-key",
            session_data="e30=",
            expire_date="2099-01-01T00:00:00Z",
        )

        MigrationExecutor(connection).migrate(after)
        after_apps = MigrationExecutor(connection).loader.project_state(after).apps
        Inventory = after_apps.get_model("accounts", "AccountSessionInventory")
        Inventory.objects.create(user_id=user.pk, legacy_sessions_scanned_at=None)

        MigrationExecutor(connection).migrate(before)
        reversed_apps = MigrationExecutor(connection).loader.project_state(before).apps
        self.assertTrue(
            reversed_apps.get_model("sessions", "Session")
            .objects.filter(session_key=session.session_key)
            .exists()
        )
        with self.assertRaises(LookupError):
            reversed_apps.get_model("accounts", "AccountSessionInventory")

        MigrationExecutor(connection).migrate(after)
        forward_apps = MigrationExecutor(connection).loader.project_state(after).apps
        self.assertTrue(
            forward_apps.get_model("sessions", "Session")
            .objects.filter(session_key=session.session_key)
            .exists()
        )
        self.assertFalse(
            forward_apps.get_model("accounts", "AccountSessionInventory")
            .objects.filter(user_id=user.pk)
            .exists()
        )


class ProfilePreferencesMigrationTests(TransactionTestCase):
    def test_migration_0011_forward_and_reverse_preserves_existing_preferences(self):
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        old_target = [("accounts", "0010_authenticationthrottle_reserved_count")]
        new_target = [("accounts", "0011_userpreference_profile_preferences")]

        executor.migrate(old_target)
        old_apps = executor.loader.project_state(old_target).apps
        user_model = old_apps.get_model("auth", "User")
        old_pref_model = old_apps.get_model("accounts", "UserPreference")
        user = user_model.objects.create(
            username="migrated-user",
            email="migrated@example.test",
            password="!",
        )
        old_pref_model.objects.create(user=user, interface_language="en")

        executor = MigrationExecutor(connection)
        executor.migrate(new_target)
        new_apps = executor.loader.project_state(new_target).apps
        new_pref_model = new_apps.get_model("accounts", "UserPreference")
        migrated = new_pref_model.objects.get(user_id=user.id)
        self.assertEqual(migrated.interface_language, "en")
        self.assertEqual(migrated.overview_grouping, "weekday")
        self.assertEqual(migrated.box_search_filter_desktop, "active")
        self.assertEqual(migrated.box_search_filter_tablet, "active")
        self.assertEqual(migrated.box_search_filter_phone, "active")
        self.assertIsNone(migrated.default_organization_id)

        executor = MigrationExecutor(connection)
        executor.migrate(old_target)
        executor = MigrationExecutor(connection)
        executor.migrate(new_target)
        restored = new_apps.get_model("accounts", "UserPreference").objects.get(
            user_id=user.id
        )
        self.assertEqual(restored.interface_language, "en")
