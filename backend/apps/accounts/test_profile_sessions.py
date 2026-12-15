from datetime import timedelta
from unittest.mock import patch

from django.db import connection
from django.test.utils import CaptureQueriesContext

from django.contrib.auth import get_user_model
from django.contrib.auth.hashers import make_password
from django.contrib.sessions.models import Session
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from apps.audit.models import AuditLog

from . import session_api
from .models import AccountSession, AccountSessionInventory
from .session_control import list_sessions


class ProfileSessionsTests(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.user = users.create_user("profile", "profile@example.org", "test-password")
        self.foreign = users.create_user(
            "foreign", "foreign@example.org", "foreign-password"
        )
        self.client.force_login(self.user)
        self.other_session = Client()
        self.other_session.force_login(self.user)
        self.foreign_session = Client()
        self.foreign_session.force_login(self.foreign)
        self.list_url = reverse("api_profile_sessions")
        self.bulk_url = reverse("api_profile_sessions_close_others")

    def list(self, client=None):
        response = (self.client if client is None else client).get(self.list_url)
        self.assertEqual(response.status_code, 200)
        self.assertIn("no-store", response["Cache-Control"])
        return response.json()

    def close(self, session_id, password="test-password"):
        return self.client.post(
            reverse("api_profile_session_close", args=[session_id]),
            {"password": password},
        )

    def test_tracked_session_listing_uses_an_account_scoped_query(self):
        self.client.get(reverse("api_profile"))
        self.other_session.get(reverse("api_profile"))
        foreign = Client()
        foreign.force_login(self.foreign)
        foreign.get(reverse("api_profile"))

        AccountSessionInventory.objects.create(
            user=self.user, legacy_sessions_scanned_at=timezone.now()
        )
        with CaptureQueriesContext(connection) as queries:
            rows = list_sessions(self.user, self.client.session.session_key)

        self.assertEqual(len(rows), 2)
        real_queries = [
            query
            for query in queries
            if not query["sql"].lstrip().upper().startswith(("SAVEPOINT", "RELEASE"))
        ]
        self.assertEqual(len(real_queries), 2)
        session_query = real_queries[-1]["sql"]
        self.assertIn("accounts_accountsession", session_query)
        self.assertIn('accounts_accountsession"."user_id', session_query)
        self.assertNotIn("IS NULL", session_query)
        self.assertEqual(sum("django_session" in query["sql"] for query in queries), 1)

    def test_first_inventory_scan_imports_legacy_alongside_tracked_sessions(self):
        self.client.get(reverse("api_profile"))
        self.other_session.get(reverse("api_profile"))
        legacy = Client()
        legacy.force_login(self.user)
        legacy_key = legacy.session.session_key
        # Simulate a live session from a pre-deployment worker with no metadata.
        AccountSession.objects.filter(session_id=legacy_key).delete()

        rows = list_sessions(self.user, self.client.session.session_key)
        self.assertEqual(len(rows), 3)
        self.assertTrue(
            AccountSession.objects.filter(
                session_id=legacy_key, user=self.user
            ).exists()
        )
        self.assertEqual(
            len(list_sessions(self.user, self.client.session.session_key)), 3
        )

    def test_scoped_list_returns_only_safe_active_session_details(self):
        expired = Client()
        expired.force_login(self.user)
        Session.objects.filter(pk=expired.session.session_key).update(
            expire_date=timezone.now() - timedelta(seconds=1)
        )
        self.other_session.get(
            reverse("api_profile"), HTTP_USER_AGENT="Android Chrome/123 source-sentinel"
        )
        rows = self.list()
        self.assertEqual(len(rows), 2)
        self.assertTrue(rows[0]["current"])
        self.assertFalse(rows[1]["current"])
        self.assertEqual(rows[1]["device"], "tablet")
        self.assertEqual(rows[1]["browser"], "Chrome")
        self.assertEqual(rows[1]["os"], "Android")
        self.assertEqual(
            set(rows[1]),
            {
                "id",
                "device",
                "browser",
                "os",
                "signed_in_at",
                "last_activity_at",
                "current",
            },
        )
        self.assertTrue(rows[1]["signed_in_at"])
        self.assertTrue(rows[1]["last_activity_at"])
        self.assertNotIn(self.other_session.session.session_key, repr(rows))
        self.assertNotIn("source-sentinel", repr(rows))

    def test_can_close_legacy_session_but_not_current_or_foreign_session(self):
        current, legacy = self.list()
        foreign = self.list(self.foreign_session)[0]
        self.assertEqual(self.close(current["id"]).status_code, 404)
        self.assertEqual(self.close(foreign["id"]).status_code, 404)
        # Enrollment between listing and confirming does not change the identifier.
        self.other_session.get(reverse("api_profile"))
        self.assertEqual(self.close(legacy["id"]).status_code, 204)
        self.assertEqual(self.close(legacy["id"]).status_code, 404)
        self.assertEqual(
            self.other_session.get(reverse("api_profile")).status_code, 403
        )
        self.assertEqual(
            self.foreign_session.get(reverse("api_profile")).status_code, 200
        )
        self.assertEqual([row["id"] for row in self.list()], [current["id"]])
        self.assert_security_audit("account_session_closed")

    def test_bulk_close_preserves_the_requesting_session_and_other_accounts(self):
        third = Client()
        third.force_login(self.user)
        third.get(reverse("api_profile"))
        self.assertEqual(
            self.client.post(self.bulk_url, {"password": "wrong"}).status_code, 400
        )
        self.assertEqual(len(self.list()), 3)
        self.assertEqual(
            self.client.post(self.bulk_url, {"password": "test-password"}).status_code,
            204,
        )
        for client in (self.other_session, third):
            self.assertEqual(client.get(reverse("api_profile")).status_code, 403)
        self.assertEqual(len(self.list()), 1)
        self.assertEqual(
            self.foreign_session.get(reverse("api_profile")).status_code, 200
        )
        self.assert_security_audit("other_account_sessions_closed")

    def assert_security_audit(self, code):
        audit = AuditLog.objects.get(
            user=self.user,
            object_type="account",
            metadata__catalogue_action__code=code,
        )
        self.assertIsNone(audit.organization_id)
        self.assertEqual(audit.object_id, "")
        self.assertEqual(
            audit.metadata,
            {"catalogue_action": {"code": code, "fact_schema_version": 1, "facts": {}}},
        )

    def test_audit_failure_rolls_back_revocation(self):
        target = self.list()[1]
        key = self.other_session.session.session_key
        with patch(
            "apps.accounts.session_api.write_account_security_action",
            side_effect=RuntimeError("audit unavailable"),
        ):
            with self.assertRaisesMessage(RuntimeError, "audit unavailable"):
                self.close(target["id"])
        self.assertTrue(Session.objects.filter(pk=key).exists())

    def test_current_session_revoked_before_locked_recheck_returns_404_without_writes(
        self,
    ):
        target = self.list()[1]
        target_key = self.other_session.session.session_key
        current_key = self.client.session.session_key
        original_reserve = session_api.reserve_password_attempt

        def revoke_current_during_request(client_ip, email):
            retry = original_reserve(client_ip, email)
            Session.objects.filter(pk=current_key).delete()
            return retry

        with patch(
            "apps.accounts.session_api.reserve_password_attempt",
            side_effect=revoke_current_during_request,
        ):
            response = self.close(target["id"])

        self.assertEqual(response.status_code, 404)
        self.assertTrue(Session.objects.filter(pk=target_key).exists())
        self.assertFalse(
            AuditLog.objects.filter(user=self.user, object_type="account").exists()
        )
        self.assertFalse(Session.objects.filter(pk=current_key).exists())

    def test_password_changed_before_locked_recheck_returns_404_without_writes(self):
        target = self.list()[1]
        target_key = self.other_session.session.session_key
        original_reserve = session_api.reserve_password_attempt

        def change_password_during_request(client_ip, email):
            retry = original_reserve(client_ip, email)
            get_user_model().objects.filter(pk=self.user.pk).update(
                password=make_password("changed-externally")
            )
            return retry

        with patch(
            "apps.accounts.session_api.reserve_password_attempt",
            side_effect=change_password_during_request,
        ):
            response = self.close(target["id"])

        self.assertEqual(response.status_code, 404)
        self.assertTrue(Session.objects.filter(pk=target_key).exists())
        self.assertFalse(
            AuditLog.objects.filter(user=self.user, object_type="account").exists()
        )

    def test_failed_password_confirmation_is_audited_and_logged_like_a_sign_in(self):
        target = self.list()[1]
        with self.assertLogs("apps.accounts.api_views", level="WARNING") as logs:
            response = self.close(target["id"], "wrong-password")

        self.assertEqual(response.status_code, 400)
        failure = AuditLog.objects.get(user=self.user, action=AuditLog.Action.LOGIN)
        self.assertEqual(failure.object_type, "account")
        self.assertEqual(failure.object_id, self.user.get_username())
        self.assertEqual(failure.description, "Failed login attempt")
        self.assertEqual(failure.metadata, {"client_ip": "127.0.0.1"})
        self.assertTrue(any("Failed login attempt" in line for line in logs.output))
        self.assertNotIn("wrong-password", "\n".join(logs.output))

    @override_settings(AUTH_LOGIN_CLIENT_MAX_FAILURES=2, AUTH_LOGIN_IP_MAX_FAILURES=10)
    def test_failed_confirmation_and_login_share_the_failure_budget(self):
        target = self.list()[1]
        self.assertEqual(self.close(target["id"], "wrong").status_code, 400)
        response = Client().post(
            reverse("api_session_login"),
            {"email": self.user.email, "password": "wrong"},
        )
        self.assertEqual(response.status_code, 429)
        blocked = self.close(target["id"])
        self.assertEqual(blocked.status_code, 429)
        self.assertGreater(int(blocked["Retry-After"]), 0)
        self.assertEqual(len(self.list()), 2)

    def test_authentication_and_csrf_are_required(self):
        client = Client(enforce_csrf_checks=True)
        self.assertEqual(client.get(self.list_url).status_code, 403)
        client.force_login(self.user)
        self.assertEqual(
            client.post(self.bulk_url, {"password": "test-password"}).status_code, 403
        )
        self.assertEqual(len(self.list()), 3)
