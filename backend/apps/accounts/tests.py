import re
from datetime import datetime, timedelta, timezone
from importlib import import_module
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core import mail
from django.db import IntegrityError, connection, transaction
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from rest_framework.exceptions import ValidationError as DRFValidationError

from apps.audit.models import AuditLog
from apps.organizations.models import Organization

from .invitations import issue_invitation
from .models import AuthenticationThrottle, OrganizationMembership, UserPreference
from .api_views import normalize_email, validate_email_identity
from .password_emails import deliver_password_reset_email
from .tokens import INVITATION_TOKEN_PREFIX, invitation_token_generator


def at_invitation_time(moment):
    """Pin the invitation clock to an aware moment (naive means UTC)."""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return patch("apps.accounts.invitations.invitation_now", return_value=moment)


class AccountPreferenceTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="tech", email="tech@example.org", password="secret"
        )

    def test_account_settings_defaults_to_french(self):
        self.client.login(username="tech", password="secret")

        response = self.client.get(reverse("account_settings"))

        self.assertEqual(response.status_code, 200)
        self.assertContains(response, "Langue de l&#x27;interface")
        preference = UserPreference.objects.get(user=self.user)
        self.assertEqual(
            preference.interface_language, UserPreference.InterfaceLanguage.FRENCH
        )

    def test_account_settings_updates_interface_language(self):
        self.client.login(username="tech", password="secret")

        response = self.client.post(
            reverse("account_settings"),
            data={"interface_language": UserPreference.InterfaceLanguage.ENGLISH},
            follow=True,
        )

        self.assertEqual(response.status_code, 200)
        self.assertContains(response, "Interface language")
        self.assertEqual(
            self.user.preference.interface_language,
            UserPreference.InterfaceLanguage.ENGLISH,
        )

    def test_legacy_account_preferences_api_is_removed(self):
        self.client.login(username="tech", password="secret")

        response = self.client.post("/accounts/api/preferences/")

        self.assertEqual(response.status_code, 404)

    def test_legacy_auth_routes_are_not_exposed(self):
        self.assertEqual(self.client.get("/accounts/login/").status_code, 404)
        self.assertEqual(self.client.get("/accounts/password_reset/").status_code, 404)
        self.assertEqual(self.client.get("/admin/login/").status_code, 404)


class SessionLoginApiTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="tech", email="tech@example.org", password="secret"
        )
        self.user.email = "tech@example.org"
        self.user.save(update_fields=["email"])
        self.login_url = reverse("api_session_login")

    def test_session_login_sets_an_authenticated_session(self):
        UserPreference.objects.create(
            user=self.user,
            interface_language=UserPreference.InterfaceLanguage.ENGLISH,
        )
        client = Client(enforce_csrf_checks=True)
        csrf_response = client.get(self.login_url)
        csrf_token = csrf_response.cookies["csrftoken"].value

        response = client.post(
            self.login_url,
            data={"email": self.user.email, "password": "secret"},
            HTTP_X_CSRFTOKEN=csrf_token,
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()["interface_language"],
            UserPreference.InterfaceLanguage.ENGLISH,
        )
        self.assertEqual(
            client.session["interface_language"],
            UserPreference.InterfaceLanguage.ENGLISH,
        )
        profile_response = client.get(reverse("api_profile"))
        self.assertEqual(profile_response.status_code, 200)
        self.assertEqual(profile_response.json()["email"], self.user.email)

    def test_session_login_rejects_username_as_a_credential(self):
        response = self.client.post(
            self.login_url,
            data={"username": "tech", "password": "secret"},
        )

        self.assertEqual(response.status_code, 400)

    def test_session_login_matches_email_without_case_sensitivity(self):
        response = self.client.post(
            self.login_url,
            data={"email": "TECH@EXAMPLE.ORG", "password": "secret"},
        )

        self.assertEqual(response.status_code, 200)

    def test_session_login_rejects_invalid_credentials(self):
        response = self.client.post(
            self.login_url,
            data={"email": self.user.email, "password": "invalid"},
        )

        self.assertEqual(response.status_code, 400)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=3,
        AUTH_LOGIN_IP_WINDOW_SECONDS=900,
        AUTH_LOGIN_IP_BLOCK_SECONDS=900,
    )
    def test_session_login_is_rate_limited_after_repeated_failures(self):
        for _attempt in range(2):
            response = self.client.post(
                self.login_url,
                data={"email": self.user.email, "password": "invalid"},
            )
            self.assertEqual(response.status_code, 400)

        # The attempt that reaches the limit is itself refused with 429.
        response = self.client.post(
            self.login_url,
            data={"email": self.user.email, "password": "invalid"},
        )

        self.assertEqual(response.status_code, 429)
        self.assertIn("Retry-After", response)

    def test_successful_login_clears_previous_failures(self):
        self.client.post(
            self.login_url,
            data={"email": self.user.email, "password": "invalid"},
        )
        self.assertTrue(
            AuthenticationThrottle.objects.filter(
                scope="login_client_account",
                key_hash__isnull=False,
            ).exists()
        )

        response = self.client.post(
            self.login_url,
            data={"email": self.user.email, "password": "secret"},
        )

        self.assertEqual(response.status_code, 200)
        # The client row is reset in place (never deleted) so concurrent
        # get_or_create calls on the same key cannot race with its removal.
        client_row = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(client_row.event_count, 0)
        self.assertEqual(client_row.reserved_count, 0)
        self.assertEqual(client_row.block_count, 0)
        self.assertIsNone(client_row.blocked_until)
        self.assertTrue(
            AuthenticationThrottle.objects.filter(scope="login_ip").exists()
        )

    def test_email_normalization_strips_and_lowercases_ascii_identity(self):
        self.assertEqual(
            normalize_email("  USER@Example.COM  "),
            "user@example.com",
        )
        self.assertEqual(normalize_email("\tUSER@Example.COM\n"), "user@example.com")
        self.assertEqual(
            validate_email_identity(" User@München.DE "),
            "user@xn--mnchen-3ya.de",
        )
        with self.assertRaises(DRFValidationError):
            validate_email_identity("Straße@example.com")
        with self.assertRaises(DRFValidationError):
            validate_email_identity("K@example.com")
        for invalid_email in (
            "",
            "not-an-email",
            ".leading@example.org",
            "double..dot@example.org",
            "trailing.@example.org",
            "user@example",
            "user@@example.org",
            ("a" * 250) + "@x.org",
        ):
            with self.subTest(invalid_email=invalid_email):
                with self.assertRaises(DRFValidationError):
                    validate_email_identity(invalid_email)

    def test_database_identity_index_rejects_trimmed_case_duplicate(self):
        user_model = get_user_model()
        with self.assertRaises(IntegrityError):
            user_model.objects.create_user(
                username="duplicate",
                email=self.user.email,
                password="secret",
            )

    def test_database_identity_guard_rejects_noncanonical_email_storage(self):
        user_model = get_user_model()
        with self.assertRaises(IntegrityError):
            user_model(
                username="noncanonical",
                email="other@example.org ",
            ).save(force_insert=True)

    def test_database_identity_guard_rejects_blank_email_storage(self):
        user_model = get_user_model()
        with self.assertRaises(IntegrityError):
            user_model(username="blank", email="").save(force_insert=True)

    def test_database_identity_guard_rejects_invalid_email_storage(self):
        user_model = get_user_model()
        invalid_emails = (
            "not-an-email",
            ".leading@example.org",
            "double..dot@example.org",
            "trailing.@example.org",
            "user@example",
            "USER@example.org",
            f"user@{'a' * 64}.org",
        )
        for index, email in enumerate(invalid_emails):
            with self.subTest(email=email):
                with transaction.atomic():
                    with self.assertRaises(IntegrityError):
                        user_model(
                            username=f"invalid-{index}",
                            email=email,
                        ).save(force_insert=True)

    def test_identity_migration_waits_for_final_django_user_schema(self):
        from django.db.migrations.loader import MigrationLoader

        graph = MigrationLoader(connection).graph
        parents = set(graph.node_map[("accounts", "0005_email_identity")].parents)
        self.assertIn(("auth", "0012_alter_user_first_name_max_length"), parents)

    def test_postgresql_identity_guard_bypasses_psycopg_placeholder_parsing(self):
        from psycopg import _queries
        from psycopg.adapt import Transformer

        migration = import_module("apps.accounts.migrations.0005_email_identity")

        class FakeUserModel:
            class _meta:
                db_table = "auth_user"

        class FakeApps:
            def get_model(self, _app, _model):
                return FakeUserModel

        class FakeConnection:
            vendor = "postgresql"

        class FakeSchemaEditor:
            connection = FakeConnection()

            def __init__(self):
                self.executions = []

            def quote_name(self, name):
                return f'"{name}"'

            def execute(self, sql, params=()):
                self.executions.append((sql, params))

        schema_editor = FakeSchemaEditor()
        migration.create_email_identity_guard(FakeApps(), schema_editor)

        self.assertEqual(len(schema_editor.executions), 1)
        sql, params = schema_editor.executions[0]
        query = _queries.PostgresQuery(Transformer())
        query.convert(sql, params)

        self.assertIsNone(params)
        self.assertEqual(query.query.decode(), sql)
        self.assertIn("#$%&''*+", sql)
        self.assertIn("NOT LIKE '.%'", sql)
        self.assertIn("NOT LIKE '%.'", sql)
        self.assertIn("NOT LIKE '%..%'", sql)

    def test_identity_migration_rejects_invalid_legacy_email(self):
        migration = import_module("apps.accounts.migrations.0005_email_identity")

        class FakeUser:
            def __init__(self, pk, email):
                self.pk = pk
                self.email = email

            def save(self, **kwargs):
                self.saved_email = self.email

        class FakeManager:
            def __init__(self, users):
                self.users = users

            def order_by(self, _field):
                return self.users

        class FakeUserModel:
            def __init__(self, users):
                self.objects = FakeManager(users)

        class FakeApps:
            def __init__(self, users):
                self.users = users

            def get_model(self, _app, _model):
                return FakeUserModel(self.users)

        with self.assertRaises(RuntimeError):
            migration.normalize_existing_emails(
                FakeApps([FakeUser(1, "double..dot@example.org")]),
                None,
            )

    def test_identity_migration_rejects_duplicate_effective_email(self):
        migration = import_module("apps.accounts.migrations.0005_email_identity")

        class FakeUser:
            def __init__(self, pk, email):
                self.pk = pk
                self.email = email

            def save(self, **kwargs):
                self.saved_email = self.email

        class FakeManager:
            def __init__(self, users):
                self.users = users

            def order_by(self, _field):
                return self.users

        class FakeUserModel:
            def __init__(self, users):
                self.objects = FakeManager(users)

        class FakeApps:
            def __init__(self, users):
                self.users = users

            def get_model(self, _app, _model):
                return FakeUserModel(self.users)

        with self.assertRaises(RuntimeError):
            migration.normalize_existing_emails(
                FakeApps(
                    [
                        FakeUser(1, "first@example.org"),
                        FakeUser(2, "FIRST@example.org"),
                    ]
                ),
                None,
            )

    def test_login_response_includes_browser_security_headers(self):
        response = self.client.get(self.login_url)

        policy = {}
        for directive in response["Content-Security-Policy"].split(";"):
            if directive.strip():
                name, *sources = directive.split()
                policy[name] = sources
        self.assertEqual(policy["script-src"], ["'self'"])
        self.assertIn("'unsafe-inline'", policy["style-src"])
        self.assertEqual(
            response["Permissions-Policy"],
            "camera=(self), microphone=(), geolocation=()",
        )

    def test_session_logout_clears_the_current_session(self):
        client = Client(enforce_csrf_checks=True)
        client.login(username="tech", password="secret")

        profile_response = client.get(reverse("api_profile"))
        csrf_token = profile_response.cookies["csrftoken"].value
        response = client.post(
            reverse("api_session_logout"),
            HTTP_X_CSRFTOKEN=csrf_token,
        )

        self.assertEqual(response.status_code, 204)
        self.assertEqual(client.get(reverse("api_profile")).status_code, 403)


@override_settings(
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    EMAIL_DELIVERY_ENABLED=True,
    DEFAULT_FROM_EMAIL="Polypbase <noreply@polypbase.org>",
)
class AccountMemberManagementTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.paris = Organization.objects.create(name="Paris")
        self.partner = Organization.objects.create(name="Partner")

        self.admin = user_model.objects.create_user(
            username="admin", email="admin@example.org", password="secret"
        )
        self.viewer = user_model.objects.create_user(
            username="viewer", email="viewer@example.org", password="secret"
        )
        self.tech = user_model.objects.create_user(
            username="tech", email="tech@example.org", password="secret"
        )

        for user, email in (
            (self.admin, "admin@example.org"),
            (self.viewer, "viewer@example.org"),
            (self.tech, "tech@example.org"),
        ):
            user.email = email
            user.save(update_fields=["email"])

        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.paris,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.viewer,
            organization=self.paris,
            role=OrganizationMembership.Role.VIEWER,
        )
        # Membership in an organization the admin does not administer.
        OrganizationMembership.objects.create(
            user=self.tech,
            organization=self.partner,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )

        self.list_url = reverse("api_account_members")

    def _invitation_object_ids(self, email):
        invited_user = get_user_model().objects.get(email=email)
        membership = OrganizationMembership.objects.get(
            user=invited_user,
            organization=self.paris,
        )
        preference = UserPreference.objects.get(user=invited_user)
        audit_log = AuditLog.objects.get(
            organization=self.paris,
            user=self.admin,
            action=AuditLog.Action.CREATION,
            object_type="account",
            object_id=invited_user.get_username(),
            description="Member access created",
        )
        return {
            "user": invited_user.id,
            "membership": membership.id,
            "preference": preference.id,
            "audit_log": audit_log.id,
        }

    def _assert_invitation_objects_rolled_back(self, invitation_object_ids):
        self.assertEqual(
            set(invitation_object_ids),
            {"user", "membership", "preference", "audit_log"},
        )
        self.assertFalse(
            get_user_model().objects.filter(pk=invitation_object_ids["user"]).exists()
        )
        self.assertFalse(
            OrganizationMembership.objects.filter(
                pk=invitation_object_ids["membership"]
            ).exists()
        )
        self.assertFalse(
            UserPreference.objects.filter(
                pk=invitation_object_ids["preference"]
            ).exists()
        )
        self.assertFalse(
            AuditLog.objects.filter(pk=invitation_object_ids["audit_log"]).exists()
        )

    def _create_member(self, username, organization, role):
        user = get_user_model().objects.create_user(
            username=username,
            email=f"{username}@example.org",
            password="secret",
        )
        return OrganizationMembership.objects.create(
            user=user,
            organization=organization,
            role=role,
        )

    def _member_detail_url(self, membership):
        return reverse("api_account_member_detail", args=[membership.id])

    def test_admin_lists_only_managed_org_members(self):
        self.client.login(username="admin", password="secret")

        response = self.client.get(self.list_url)

        self.assertEqual(response.status_code, 200)
        body = response.json()
        emails = {member["email"] for member in body["members"]}
        self.assertEqual(emails, {self.admin.email, self.viewer.email})
        self.assertEqual(
            [org["name"] for org in body["manageable_organizations"]], ["Paris"]
        )

    def test_member_list_returns_full_last_login_timestamp_and_null(self):
        last_login = datetime(2026, 9, 9, 12, 5, 37, 123456, tzinfo=timezone.utc)
        self.viewer.last_login = last_login
        self.viewer.save(update_fields=["last_login"])
        never_logged_in = get_user_model().objects.create_user(
            username="never-logged-in",
            email="never@example.org",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=never_logged_in,
            organization=self.paris,
            role=OrganizationMembership.Role.VIEWER,
        )
        self.client.login(username="admin", password="secret")

        response = self.client.get(self.list_url)

        self.assertEqual(response.status_code, 200)
        members_by_email = {
            member["email"]: member for member in response.json()["members"]
        }
        self.assertEqual(
            members_by_email[self.viewer.email]["last_login"],
            "2026-09-09T12:05:37.123456+00:00",
        )
        self.assertIsNone(members_by_email[never_logged_in.email]["last_login"])

    def test_viewer_cannot_access_member_management(self):
        self.client.login(username="viewer", password="secret")

        response = self.client.get(self.list_url)

        self.assertEqual(response.status_code, 403)

    def test_admin_creates_new_member(self):
        self.client.login(username="admin", password="secret")

        response = self.client.post(
            self.list_url,
            data={
                "first_name": "kylian",
                "last_name": "mbappé",
                "email": "new@münchen.de",
                "organization_id": self.paris.id,
                "role": "lab_technician",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 201)
        membership = OrganizationMembership.objects.get(
            user__email="new@xn--mnchen-3ya.de", organization=self.paris
        )
        self.assertEqual(membership.role, OrganizationMembership.Role.LAB_TECHNICIAN)
        self.assertEqual(membership.user.first_name, "Kylian")
        self.assertEqual(membership.user.last_name, "MBAPPÉ")
        self.assertFalse(membership.user.has_usable_password())
        self.assertTrue(membership.user.username.startswith("internal_"))
        self.assertEqual(response.json()["full_name"], "Kylian MBAPPÉ")
        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(
            mail.outbox[0].from_email,
            "Polypbase <noreply@polypbase.org>",
        )
        self.assertIn("/reset-password/", mail.outbox[0].body)
        self.assertNotIn("Mot de passe temporaire", mail.outbox[0].body)
        self.assertIn("Hello,", mail.outbox[0].body)
        self.assertIn("valid for 24 hours", mail.outbox[0].body)
        self.assertNotIn("valid for one hour", mail.outbox[0].body)
        self.assertNotIn(membership.user.username, mail.outbox[0].body)
        self.assertNotIn("Paris", mail.outbox[0].body)
        self.assertNotIn("admin@example.org", mail.outbox[0].body)

        log = AuditLog.objects.get(
            action=AuditLog.Action.CREATION,
            object_type="account",
            object_id=membership.user.username,
        )
        self.assertEqual(log.organization, self.paris)
        self.assertEqual(log.user, self.admin)
        self.assertEqual(
            log.metadata["valeurs"]["role"], OrganizationMembership.Role.LAB_TECHNICIAN
        )

    @patch("apps.accounts.api_views.send_password_email")
    def test_invitation_audit_is_created_in_transaction_before_email_send(
        self, send_password_email
    ):
        self.client.login(username="admin", password="secret")

        def assert_invitation_state(user, *, invitation):
            self.assertTrue(connection.in_atomic_block)
            self.assertTrue(invitation)
            membership = OrganizationMembership.objects.get(
                user=user,
                organization=self.paris,
            )
            self.assertTrue(UserPreference.objects.filter(user=user).exists())
            self.assertTrue(
                AuditLog.objects.filter(
                    organization=self.paris,
                    user=self.admin,
                    action=AuditLog.Action.CREATION,
                    object_type="account",
                    object_id=user.get_username(),
                    metadata__membership_id=membership.id,
                ).exists()
            )
            return 1

        send_password_email.side_effect = assert_invitation_state

        response = self.client.post(
            self.list_url,
            data={
                "email": "ordered-invitation@example.test",
                "first_name": "A",
                "last_name": "Test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 201)
        send_password_email.assert_called_once()
        invited_user = get_user_model().objects.get(
            email="ordered-invitation@example.test"
        )
        self.assertTrue(
            OrganizationMembership.objects.filter(
                user=invited_user,
                organization=self.paris,
            ).exists()
        )
        self.assertTrue(UserPreference.objects.filter(user=invited_user).exists())
        self.assertTrue(
            AuditLog.objects.filter(
                organization=self.paris,
                action=AuditLog.Action.CREATION,
                object_type="account",
                object_id=invited_user.get_username(),
            ).exists()
        )

    def _create_invitation_at(self, issued_at, email):
        self.client.login(username="admin", password="secret")
        with at_invitation_time(issued_at):
            response = self.client.post(
                self.list_url,
                data={
                    "email": email,
                    "first_name": "A",
                    "last_name": "Test",
                    "organization_id": self.paris.id,
                    "role": "viewer",
                },
                content_type="application/json",
            )
        self.assertEqual(response.status_code, 201)
        link_match = re.search(
            rf"/reset-password/([^/\s]+)/({INVITATION_TOKEN_PREFIX}[^\s]+)",
            mail.outbox[-1].body,
        )
        self.assertIsNotNone(link_match)
        return link_match.groups()

    def _confirm_invitation_at(self, checked_at, uid, token, password):
        with at_invitation_time(checked_at):
            return self.client.post(
                reverse("api_password_reset_confirm"),
                data={"uid": uid, "token": token, "password": password},
                content_type="application/json",
            )

    def test_invitation_is_valid_before_24_hours(self):
        issued_at = datetime(2026, 9, 9, 8, 0)
        uid, token = self._create_invitation_at(issued_at, "before-24h@example.org")

        response = self._confirm_invitation_at(
            issued_at + timedelta(hours=23, minutes=59),
            uid,
            token,
            "un-mot-de-passe-solide-42",
        )

        self.assertEqual(response.status_code, 204)
        invited_user = get_user_model().objects.get(email="before-24h@example.org")
        self.assertTrue(invited_user.check_password("un-mot-de-passe-solide-42"))

    def test_invitation_is_invalid_after_24_hours(self):
        issued_at = datetime(2026, 9, 9, 8, 0)
        uid, token = self._create_invitation_at(issued_at, "after-24h@example.org")

        response = self._confirm_invitation_at(
            issued_at + timedelta(hours=24, seconds=1),
            uid,
            token,
            "un-mot-de-passe-solide-42",
        )

        self.assertEqual(response.status_code, 400)
        invited_user = get_user_model().objects.get(email="after-24h@example.org")
        self.assertFalse(invited_user.has_usable_password())

    def test_invitation_cannot_be_used_after_password_setup(self):
        issued_at = datetime(2026, 9, 9, 8, 0)
        uid, token = self._create_invitation_at(issued_at, "one-time@example.org")
        first_response = self._confirm_invitation_at(
            issued_at + timedelta(hours=2),
            uid,
            token,
            "un-mot-de-passe-solide-42",
        )

        second_response = self._confirm_invitation_at(
            issued_at + timedelta(hours=3),
            uid,
            token,
            "encore-un-autre-mdp-77",
        )

        self.assertEqual(first_response.status_code, 204)
        self.assertEqual(second_response.status_code, 400)
        invited_user = get_user_model().objects.get(email="one-time@example.org")
        self.assertTrue(invited_user.check_password("un-mot-de-passe-solide-42"))

    def test_admin_cannot_assign_a_password_to_a_new_member(self):
        self.client.login(username="admin", password="secret")

        response = self.client.post(
            self.list_url,
            data={
                "email": "nopwd@example.test",
                "password": "mot-de-passe-impose",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertFalse(
            get_user_model().objects.filter(email="nopwd@example.test").exists()
        )
        self.assertEqual(len(mail.outbox), 0)

    @override_settings(EMAIL_DELIVERY_ENABLED=False)
    def test_member_creation_rolls_back_when_email_delivery_is_disabled(self):
        self.client.login(username="admin", password="secret")

        response = self.client.post(
            self.list_url,
            data={
                "email": "no-smtp@example.test",
                "first_name": "A",
                "last_name": "Test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 503)
        self.assertFalse(
            get_user_model().objects.filter(email="no-smtp@example.test").exists()
        )

    @patch("apps.accounts.password_emails.send_mail")
    def test_member_creation_rolls_back_when_email_sending_fails(self, send_mail):
        self.client.login(username="admin", password="secret")
        invitation_object_ids = {}

        def fail_after_recording_invitation(*_args, **_kwargs):
            invitation_object_ids.update(
                self._invitation_object_ids("smtp-failure@example.test")
            )
            raise OSError("SMTP unavailable")

        send_mail.side_effect = fail_after_recording_invitation

        response = self.client.post(
            self.list_url,
            data={
                "email": "smtp-failure@example.test",
                "first_name": "A",
                "last_name": "Test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 503)
        send_mail.assert_called_once()
        self._assert_invitation_objects_rolled_back(invitation_object_ids)

    def test_member_creation_rolls_back_when_email_send_count_is_not_one(self):
        self.client.login(username="admin", password="secret")
        unrelated_user = self.tech
        unrelated_membership = OrganizationMembership.objects.get(
            user=unrelated_user,
            organization=self.partner,
        )
        unrelated_preference = UserPreference.objects.create(
            user=unrelated_user,
            interface_language=UserPreference.InterfaceLanguage.ENGLISH,
        )
        unrelated_audit = AuditLog.objects.create(
            organization=self.partner,
            user=unrelated_user,
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id=unrelated_user.get_username(),
            description="Pre-existing account audit",
            metadata={"source": "test fixture"},
        )
        unrelated_objects = [
            unrelated_user,
            unrelated_membership,
            unrelated_preference,
            unrelated_audit,
        ]
        unrelated_values = [
            {
                field.attname: getattr(unrelated_object, field.attname)
                for field in unrelated_object._meta.concrete_fields
            }
            for unrelated_object in unrelated_objects
        ]

        for send_count in (0, 2):
            with (
                self.subTest(send_count=send_count),
                patch("apps.accounts.password_emails.send_mail") as send_mail,
            ):
                email = f"send-count-{send_count}@example.test"
                invitation_object_ids = {}

                def return_count_after_recording_invitation(*_args, **_kwargs):
                    invitation_object_ids.update(self._invitation_object_ids(email))
                    return send_count

                send_mail.side_effect = return_count_after_recording_invitation

                response = self.client.post(
                    self.list_url,
                    data={
                        "email": email,
                        "first_name": "A",
                        "last_name": "Test",
                        "organization_id": self.paris.id,
                        "role": "viewer",
                    },
                    content_type="application/json",
                )

                self.assertEqual(response.status_code, 503)
                send_mail.assert_called_once()
                self._assert_invitation_objects_rolled_back(invitation_object_ids)

                for unrelated_object, expected_values in zip(
                    unrelated_objects,
                    unrelated_values,
                    strict=True,
                ):
                    unrelated_object.refresh_from_db()
                    self.assertEqual(
                        {
                            field.attname: getattr(unrelated_object, field.attname)
                            for field in unrelated_object._meta.concrete_fields
                        },
                        expected_values,
                    )

    def test_admin_cannot_reuse_an_existing_email_from_another_organization(self):
        self.client.login(username="admin", password="secret")
        existing_user = get_user_model().objects.create_user(
            username="existing",
            email="existing@example.test",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=existing_user,
            organization=self.partner,
            role=OrganizationMembership.Role.VIEWER,
        )

        response = self.client.post(
            self.list_url,
            data={
                "email": "existing@example.test",
                "first_name": "A",
                "last_name": "Test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(
            response.json()["email"],
            "Cette adresse email est déjà utilisée.",
        )
        self.assertFalse(
            OrganizationMembership.objects.filter(
                user=existing_user, organization=self.paris
            ).exists()
        )

    def test_admin_cannot_reuse_an_existing_email_with_a_new_username(self):
        self.client.login(username="admin", password="secret")
        existing_user = get_user_model().objects.create_user(
            username="existing",
            email="existing@example.test",
            password="secret",
        )

        response = self.client.post(
            self.list_url,
            data={
                "email": "existing@example.test",
                "first_name": "A",
                "last_name": "Test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(
            response.json()["email"],
            "Cette adresse email est déjà utilisée.",
        )
        self.assertFalse(
            OrganizationMembership.objects.filter(
                user=existing_user, organization=self.paris
            ).exists()
        )
        self.assertEqual(
            get_user_model().objects.filter(email="existing@example.test").count(),
            1,
        )

    def test_admin_rejects_case_equivalent_email(self):
        self.client.login(username="admin", password="secret")

        response = self.client.post(
            self.list_url,
            data={
                "email": self.viewer.email.upper(),
                "first_name": "A",
                "last_name": "Test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn("email", response.json())

    def test_admin_generates_distinct_internal_usernames(self):
        self.client.force_login(self.admin)
        payload = {
            "first_name": "A",
            "last_name": "User",
            "organization_id": self.paris.id,
            "role": "viewer",
        }

        first = self.client.post(
            self.list_url,
            data={**payload, "email": "first@example.org"},
            content_type="application/json",
        )
        second = self.client.post(
            self.list_url,
            data={**payload, "email": "second@example.org"},
            content_type="application/json",
        )

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 201)
        usernames = set(
            get_user_model()
            .objects.filter(email__in=["first@example.org", "second@example.org"])
            .values_list("username", flat=True)
        )
        self.assertEqual(len(usernames), 2)
        self.assertTrue(all(username.startswith("internal_") for username in usernames))

    def test_admin_create_requires_email_for_invitation(self):
        self.client.login(username="admin", password="secret")

        response = self.client.post(
            self.list_url,
            data={"organization_id": self.paris.id, "role": "viewer"},
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)

    def test_admin_rejects_malformed_email(self):
        self.client.force_login(self.admin)

        response = self.client.post(
            self.list_url,
            data={
                "first_name": "Invalid",
                "last_name": "Email",
                "email": "not-an-email",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn("email", response.json())
        self.assertFalse(get_user_model().objects.filter(email="not-an-email").exists())

    def test_admin_rejects_non_ascii_email_identity(self):
        self.client.force_login(self.admin)

        response = self.client.post(
            self.list_url,
            data={
                "first_name": "Unicode",
                "last_name": "Email",
                "email": "Straße@example.test",
                "organization_id": self.paris.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 400)
        self.assertIn("email", response.json())

    def test_admin_cannot_create_in_unmanaged_org(self):
        self.client.login(username="admin", password="secret")

        response = self.client.post(
            self.list_url,
            data={
                "organization_id": self.partner.id,
                "role": "viewer",
            },
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 403)

    def test_admin_changes_lower_member_role(self):
        self.client.login(username="admin", password="secret")
        membership = OrganizationMembership.objects.get(
            user=self.viewer, organization=self.paris
        )
        url = reverse("api_account_member_detail", args=[membership.id])

        response = self.client.patch(
            url,
            data={"role": OrganizationMembership.Role.LAB_TECHNICIAN},
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 200)
        membership.refresh_from_db()
        self.assertEqual(
            membership.role,
            OrganizationMembership.Role.LAB_TECHNICIAN,
        )

        log = AuditLog.objects.get(
            action=AuditLog.Action.UPDATE,
            object_type="account",
            object_id=self.viewer.username,
        )
        self.assertEqual(log.organization, self.paris)
        self.assertEqual(
            log.metadata["modifications"]["role"]["avant"],
            OrganizationMembership.Role.VIEWER,
        )
        self.assertEqual(
            log.metadata["modifications"]["role"]["apres"],
            OrganizationMembership.Role.LAB_TECHNICIAN,
        )

    @patch("apps.accounts.api_views.AuditLog.objects.create")
    def test_member_update_rolls_back_when_audit_write_fails(self, create_audit_log):
        create_audit_log.side_effect = RuntimeError("Audit unavailable")
        self.client.login(username="admin", password="secret")
        membership = OrganizationMembership.objects.get(
            user=self.viewer, organization=self.paris
        )
        url = reverse("api_account_member_detail", args=[membership.id])

        with self.assertRaises(RuntimeError):
            self.client.patch(
                url,
                data={"role": OrganizationMembership.Role.LAB_TECHNICIAN},
                content_type="application/json",
            )

        membership.refresh_from_db()
        self.assertEqual(membership.role, OrganizationMembership.Role.VIEWER)

    def test_admin_can_change_own_role_when_another_admin_exists(self):
        self.client.login(username="admin", password="secret")
        other_admin = get_user_model().objects.create_user(
            username="admin2", email="admin2@example.org", password="secret"
        )
        OrganizationMembership.objects.create(
            user=other_admin,
            organization=self.paris,
            role=OrganizationMembership.Role.ADMIN,
        )
        membership = OrganizationMembership.objects.get(
            user=self.admin, organization=self.paris
        )
        url = reverse("api_account_member_detail", args=[membership.id])

        response = self.client.patch(
            url, data={"role": "viewer"}, content_type="application/json"
        )

        self.assertEqual(response.status_code, 200)
        membership.refresh_from_db()
        self.assertEqual(membership.role, OrganizationMembership.Role.VIEWER)

    def test_admin_cannot_change_own_role_if_they_are_the_last_admin(self):
        self.client.login(username="admin", password="secret")
        membership = OrganizationMembership.objects.get(
            user=self.admin, organization=self.paris
        )
        url = reverse("api_account_member_detail", args=[membership.id])

        response = self.client.patch(
            url, data={"role": "viewer"}, content_type="application/json"
        )

        self.assertEqual(response.status_code, 403)
        membership.refresh_from_db()
        self.assertEqual(membership.role, OrganizationMembership.Role.ADMIN)

    def test_ordinary_admin_cannot_downgrade_another_admin(self):
        self.client.login(username="admin", password="secret")
        other_admin = get_user_model().objects.create_user(
            username="admin2", email="admin2@example.org", password="secret"
        )
        OrganizationMembership.objects.create(
            user=other_admin,
            organization=self.paris,
            role=OrganizationMembership.Role.ADMIN,
        )
        membership = OrganizationMembership.objects.get(
            user=other_admin, organization=self.paris
        )
        url = reverse("api_account_member_detail", args=[membership.id])

        response = self.client.patch(
            url, data={"role": "viewer"}, content_type="application/json"
        )

        self.assertEqual(response.status_code, 403)
        membership.refresh_from_db()
        self.assertEqual(membership.role, OrganizationMembership.Role.ADMIN)

    def test_admin_cannot_deactivate_their_own_access(self):
        self.client.login(username="admin", password="secret")
        membership = OrganizationMembership.objects.get(
            user=self.admin, organization=self.paris
        )
        url = reverse("api_account_member_detail", args=[membership.id])

        response = self.client.patch(
            url, data={"is_active": False}, content_type="application/json"
        )

        self.assertEqual(response.status_code, 403)
        membership.refresh_from_db()
        self.assertTrue(membership.is_active)

    def test_admin_cannot_deactivate_another_admin(self):
        self.client.login(username="admin", password="secret")
        other_admin = self._create_member(
            "admin2", self.paris, OrganizationMembership.Role.ADMIN
        )

        response = self.client.patch(
            self._member_detail_url(other_admin),
            data={"is_active": False},
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json()["detail"],
            "Un administrateur ne peut pas désactiver un autre administrateur.",
        )
        other_admin.refresh_from_db()
        self.assertTrue(other_admin.is_active)
        self.assertFalse(
            AuditLog.objects.filter(
                organization=self.paris,
                object_type="account",
                description="Member access updated",
            ).exists()
        )

    def test_direct_api_call_cannot_deactivate_another_admin(self):
        # The rule lives in the API: a hand-crafted request that skips the
        # interface is rejected the same way.
        self.client.login(username="admin", password="secret")
        other_admin = self._create_member(
            "admin2", self.paris, OrganizationMembership.Role.ADMIN
        )

        response = self.client.patch(
            self._member_detail_url(other_admin),
            data={"is_active": False},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.paris.id),
        )

        self.assertEqual(response.status_code, 403)
        other_admin.refresh_from_db()
        self.assertTrue(other_admin.is_active)

    def test_admin_can_still_deactivate_a_technician(self):
        self.client.login(username="admin", password="secret")
        technician = self._create_member(
            "tech-paris", self.paris, OrganizationMembership.Role.LAB_TECHNICIAN
        )

        response = self.client.patch(
            self._member_detail_url(technician),
            data={"is_active": False},
            content_type="application/json",
        )

        self.assertEqual(response.status_code, 200)
        technician.refresh_from_db()
        self.assertFalse(technician.is_active)
        self.assertTrue(
            AuditLog.objects.filter(
                organization=self.paris,
                object_type="account",
                description="Member access updated",
            ).exists()
        )

    def _deactivate_in_context(self, membership_id, organization):
        return self.client.patch(
            reverse("api_account_member_detail", args=[membership_id]),
            data={"is_active": False},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(organization.pk),
        )

    def test_foreign_membership_matches_missing_for_active_context_admins(self):
        multi_org_admin = self._create_member(
            "multi-org-admin", self.paris, OrganizationMembership.Role.ADMIN
        ).user
        OrganizationMembership.objects.create(
            user=multi_org_admin, organization=self.partner, role="admin"
        )
        superuser = get_user_model().objects.create_superuser(
            username="platform", email="platform@example.org"
        )
        foreign = self._create_member(
            "partner-viewer", self.partner, OrganizationMembership.Role.VIEWER
        )
        missing_id = foreign.pk + 1

        for actor in (self.admin, multi_org_admin, superuser):
            with self.subTest(actor=actor.username):
                self.client.force_login(actor)
                missing = self._deactivate_in_context(missing_id, self.paris)
                response = self._deactivate_in_context(foreign.pk, self.paris)

                self.assertEqual(
                    (response.status_code, response.content),
                    (missing.status_code, missing.content),
                )
                self.assertEqual(missing.status_code, 404)

        foreign.refresh_from_db()
        self.assertTrue(foreign.is_active)
        self.assertFalse(
            AuditLog.objects.filter(description="Member access updated").exists()
        )

        self.client.force_login(multi_org_admin)
        allowed = self._deactivate_in_context(foreign.pk, self.partner)
        self.assertEqual(allowed.status_code, 200)
        foreign.refresh_from_db()
        self.assertFalse(foreign.is_active)

    def test_non_admin_context_rejects_all_membership_ids_before_lookup(self):
        local = OrganizationMembership.objects.get(
            user=self.viewer, organization=self.paris
        )
        foreign = OrganizationMembership.objects.get(
            user=self.tech, organization=self.partner
        )
        partner_viewer = OrganizationMembership.objects.create(
            user=self.admin, organization=self.partner, role="viewer"
        )
        missing_id = partner_viewer.pk + 1

        contexts = ((self.viewer, self.paris), (self.admin, self.partner))
        for actor, organization in contexts:
            with self.subTest(actor=actor.username, organization=organization.name):
                self.client.force_login(actor)
                missing = self._deactivate_in_context(missing_id, organization)
                self.assertEqual(missing.status_code, 403)
                for membership in (local, foreign):
                    response = self._deactivate_in_context(membership.pk, organization)
                    self.assertEqual(
                        (response.status_code, response.content),
                        (missing.status_code, missing.content),
                    )
                    membership.refresh_from_db()
                    self.assertTrue(membership.is_active)

        self.assertFalse(
            AuditLog.objects.filter(description="Member access updated").exists()
        )

    def test_superuser_cannot_deactivate_the_last_admin_of_an_organization(self):
        superuser = get_user_model().objects.create_superuser(
            username="platform", email="platform@example.org", password="secret"
        )
        self.client.force_login(superuser)
        membership = OrganizationMembership.objects.get(
            user=self.admin, organization=self.paris
        )

        response = self.client.patch(
            self._member_detail_url(membership),
            data={"is_active": False},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.paris.id),
        )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.json()["detail"],
            "Le dernier administrateur actif de cette structure ne peut pas être désactivé.",
        )
        membership.refresh_from_db()
        self.assertTrue(membership.is_active)

    def test_superuser_can_deactivate_an_admin_when_another_admin_remains(self):
        # The institution rule targets institution admins. A Django superuser
        # without an admin membership in the organization keeps the
        # platform-level access it already had.
        superuser = get_user_model().objects.create_superuser(
            username="platform", email="platform@example.org", password="secret"
        )
        self.client.force_login(superuser)
        other_admin = self._create_member(
            "admin2", self.paris, OrganizationMembership.Role.ADMIN
        )

        response = self.client.patch(
            self._member_detail_url(other_admin),
            data={"is_active": False},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.paris.id),
        )

        self.assertEqual(response.status_code, 200)
        other_admin.refresh_from_db()
        self.assertFalse(other_admin.is_active)


@override_settings(
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    EMAIL_DELIVERY_ENABLED=True,
    DEFAULT_FROM_EMAIL="Polypbase <noreply@polypbase.org>",
)
class PasswordResetTests(TestCase):
    """The "forgot password" flow reachable from the login page."""

    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="biologiste",
            email="bio@example.org",
            password="ancien-mot-de-passe",
        )

        # Deliver the queued reset emails inline so the locmem outbox is
        # deterministic; the threaded default is covered in test_auth_hardening.
        def deliver_inline(email):
            deliver_password_reset_email(email)
            return True

        queue_patcher = patch(
            "apps.accounts.api_views.queue_password_reset_email",
            side_effect=deliver_inline,
        )
        self.addCleanup(queue_patcher.stop)
        queue_patcher.start()

    def request_reset(self, email):
        return self.client.post(
            reverse("api_password_reset_request"),
            data={"email": email},
            content_type="application/json",
        )

    def confirm_reset(self, uid, token, password):
        return self.client.post(
            reverse("api_password_reset_confirm"),
            data={"uid": uid, "token": token, "password": password},
            content_type="application/json",
        )

    def make_link_parts(self, user=None):
        target = user or self.user
        return (
            urlsafe_base64_encode(force_bytes(target.pk)),
            default_token_generator.make_token(target),
        )

    def test_known_address_receives_a_reset_link(self):
        response = self.request_reset("bio@example.org")

        self.assertEqual(response.status_code, 204)
        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(
            mail.outbox[0].from_email,
            "Polypbase <noreply@polypbase.org>",
        )
        self.assertIn("/reset-password/", mail.outbox[0].body)
        self.assertEqual(mail.outbox[0].to, ["bio@example.org"])
        self.assertIn("une heure", mail.outbox[0].body)
        self.assertNotIn("24 hours", mail.outbox[0].body)

    @patch(
        "apps.accounts.password_emails.send_mail",
        side_effect=OSError("SMTP unavailable"),
    )
    def test_smtp_failure_keeps_password_reset_response_indistinguishable(
        self, _send_mail
    ):
        with self.assertLogs("apps.accounts.password_emails", level="ERROR"):
            response = self.request_reset("bio@example.org")

        self.assertEqual(response.status_code, 204)
        self.assertEqual(response.content, b"")
        self.assertEqual(len(mail.outbox), 0)

    def test_address_is_matched_regardless_of_case(self):
        response = self.request_reset("BIO@Example.ORG")

        self.assertEqual(response.status_code, 204)
        self.assertEqual(len(mail.outbox), 1)

    def test_unknown_address_answers_the_same_and_sends_nothing(self):
        # A different status or message would let anyone probe which addresses
        # have an account, so the response must be indistinguishable.
        known = self.request_reset("bio@example.org")
        mail.outbox.clear()
        unknown = self.request_reset("personne@example.org")

        self.assertEqual(unknown.status_code, known.status_code)
        self.assertEqual(unknown.content, known.content)
        self.assertEqual(len(mail.outbox), 0)

    def test_inactive_account_receives_nothing(self):
        self.user.is_active = False
        self.user.save(update_fields=["is_active"])

        response = self.request_reset("bio@example.org")

        self.assertEqual(response.status_code, 204)
        self.assertEqual(len(mail.outbox), 0)

    @override_settings(
        AUTH_RESET_IP_MAX_REQUESTS=3,
        AUTH_RESET_IP_WINDOW_SECONDS=900,
        AUTH_RESET_IP_BLOCK_SECONDS=900,
    )
    def test_password_reset_is_rate_limited_by_ip(self):
        self.assertEqual(self.request_reset("personne@example.org").status_code, 204)
        self.assertEqual(self.request_reset("personne@example.org").status_code, 204)

        # The request that reaches the limit is itself refused with 429.
        response = self.request_reset("personne@example.org")

        self.assertEqual(response.status_code, 429)
        self.assertIn("Retry-After", response)

    @override_settings(AUTH_RESET_ACCOUNT_MAX_REQUESTS=3)
    def test_password_reset_blocks_at_the_account_limit(self):
        responses = [self.request_reset("bio@example.org") for _attempt in range(4)]

        # Two requests are admitted and send a link; the one reaching the
        # account limit is refused, and so is the next one.
        self.assertEqual(
            [response.status_code for response in responses],
            [204, 204, 429, 429],
        )
        self.assertEqual(len(mail.outbox), 2)

    def test_valid_link_sets_the_new_password(self):
        uid, token = self.make_link_parts()

        response = self.confirm_reset(uid, token, "un-mot-de-passe-solide-42")

        self.assertEqual(response.status_code, 204)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("un-mot-de-passe-solide-42"))
        self.assertTrue(
            AuditLog.objects.filter(
                user=self.user,
                object_type="account",
                metadata__catalogue_action__code="password_reset",
            ).exists()
        )

    @patch(
        "apps.audit.writer.AuditLog.objects.create",
        side_effect=RuntimeError("Audit log unavailable"),
    )
    def test_audit_failure_rolls_back_password_reset(self, _create_audit_log):
        uid, token = self.make_link_parts()

        with self.assertRaisesMessage(RuntimeError, "Audit log unavailable"):
            self.confirm_reset(uid, token, "un-mot-de-passe-solide-42")

        self.user.refresh_from_db()
        self.assertFalse(self.user.check_password("un-mot-de-passe-solide-42"))
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))
        self.assertTrue(default_token_generator.check_token(self.user, token))
        self.assertFalse(AuditLog.objects.filter(user=self.user).exists())

    def test_link_cannot_be_used_twice(self):
        uid, token = self.make_link_parts()
        self.confirm_reset(uid, token, "un-mot-de-passe-solide-42")

        # Changing the password changes the hash the token derives from.
        response = self.confirm_reset(uid, token, "encore-un-autre-mdp-77")

        self.assertEqual(response.status_code, 400)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("un-mot-de-passe-solide-42"))

    def test_tampered_token_is_refused(self):
        uid, _token = self.make_link_parts()

        response = self.confirm_reset(
            uid, "pas-un-vrai-token", "un-mot-de-passe-solide-42"
        )

        self.assertEqual(response.status_code, 400)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))

    def test_expired_link_is_refused(self):
        uid, token = self.make_link_parts()

        # The link is checked two hours later, past the one-hour lifetime.
        # (A timeout of 0 would not do: a token minted in the same second is
        # still "0 seconds old", which is not *greater* than the limit.)
        later = datetime.now() + timedelta(hours=2)
        with (
            override_settings(PASSWORD_RESET_TIMEOUT=3600),
            patch.object(type(default_token_generator), "_now", return_value=later),
        ):
            response = self.confirm_reset(uid, token, "un-mot-de-passe-solide-42")

        self.assertEqual(response.status_code, 400)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))

    def test_expired_reset_token_cannot_be_converted_to_an_invitation(self):
        issued_at = datetime(2026, 9, 9, 8, 0)
        with patch.object(
            type(default_token_generator), "_now", return_value=issued_at
        ):
            uid, reset_token = self.make_link_parts()

        checked_at = issued_at + timedelta(hours=2)
        with (
            override_settings(PASSWORD_RESET_TIMEOUT=3600),
            patch.object(
                type(default_token_generator), "_now", return_value=checked_at
            ),
        ):
            self.assertFalse(
                default_token_generator.check_token(self.user, reset_token)
            )
            response = self.confirm_reset(
                uid,
                f"{INVITATION_TOKEN_PREFIX}{reset_token}",
                "un-mot-de-passe-solide-42",
            )

        self.assertEqual(response.status_code, 400)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))

    def test_reset_token_cannot_be_used_as_an_invitation_token(self):
        uid, reset_token = self.make_link_parts()

        response = self.confirm_reset(
            uid,
            f"{INVITATION_TOKEN_PREFIX}{reset_token}",
            "un-mot-de-passe-solide-42",
        )

        self.assertEqual(response.status_code, 400)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))

    def test_invitation_token_without_marker_cannot_be_used_as_a_reset_token(self):
        membership = OrganizationMembership.objects.create(
            user=self.user,
            organization=Organization.objects.create(name="Token org"),
        )
        issued_at = datetime(2026, 9, 9, 8, 0, tzinfo=timezone.utc)
        invitation = issue_invitation(membership, now=issued_at)
        invitation_token = invitation_token_generator.make_token(invitation)

        checked_at = issued_at + timedelta(minutes=30)
        with patch.object(
            type(default_token_generator), "_now", return_value=checked_at
        ):
            self.assertTrue(
                invitation_token_generator.check_token(
                    invitation, invitation_token, now=checked_at
                )
            )
            self.assertFalse(
                default_token_generator.check_token(self.user, invitation_token)
            )
            response = self.confirm_reset(
                urlsafe_base64_encode(force_bytes(self.user.pk)),
                invitation_token,
                "un-mot-de-passe-solide-42",
            )

        self.assertEqual(response.status_code, 400)
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))

    def test_weak_password_is_refused_and_reports_why(self):
        uid, token = self.make_link_parts()

        response = self.confirm_reset(uid, token, "1234")

        self.assertEqual(response.status_code, 400)
        self.assertIn("password", response.json())
        self.user.refresh_from_db()
        self.assertTrue(self.user.check_password("ancien-mot-de-passe"))

    def test_new_password_allows_login(self):
        uid, token = self.make_link_parts()
        self.confirm_reset(uid, token, "un-mot-de-passe-solide-42")

        logged_in = self.client.login(
            username="biologiste", password="un-mot-de-passe-solide-42"
        )

        self.assertTrue(logged_in)
