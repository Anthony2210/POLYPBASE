"""Real overlapping PostgreSQL concurrency and migration tests for institution invitations.

Skipped on SQLite, which cannot validate PostgreSQL row locks or table-lock
rollback guards. Run in CI by `scripts/run_backend_postgres_ci.py`.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from io import StringIO
import re
import threading
import time
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core import mail
from django.core.management import call_command
from django.db import close_old_connections, connection, connections, transaction
from django.db.migrations.exceptions import IrreversibleError
from django.test import TransactionTestCase, override_settings
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.organizations.models import Organization
from config.migration_test_utils import MigrationExecutor, historical_targets

from .institution_invitation_api import (
    InstitutionInvitationAcceptAPIView,
    InstitutionInvitationCancelAPIView,
    InstitutionInvitationListCreateAPIView,
    InstitutionInvitationResendAPIView,
)
from .models import (
    InstitutionCreatorPrivilege,
    InstitutionInvitation,
    OrganizationMembership,
)

ISSUED_AT = datetime(2026, 10, 1, 9, 0, tzinfo=timezone.utc)
VALID_PASSWORD = "un-mot-de-passe-robuste-94!"
ORGANIZATION_TABLE = "ORGANIZATIONS_ORGANIZATION"
LINK_PATTERN = re.compile(r"/institution-invitation#token=([A-Za-z0-9-]+)")


def _locks(sql, table):
    normalized = sql.upper()
    return "FOR UPDATE" in normalized and re.search(rf'\b"?{table}"?\b', normalized)


@skipUnless(
    connection.vendor == "postgresql",
    "Institution invitation concurrency requires PostgreSQL row locks.",
)
@override_settings(
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    EMAIL_DELIVERY_ENABLED=True,
    PUBLIC_BASE_URL="https://polypbase.example",
)
class InstitutionInvitationPostgresConcurrencyTests(TransactionTestCase):
    reset_sequences = True

    def setUp(self):
        user_model = get_user_model()
        self.superuser = user_model.objects.create_superuser(
            username="pg-inv-super",
            email="pg-inv-super@example.invalid",
            first_name="Sora",
            last_name="Super",
            password="secret",
        )
        self.holder = user_model.objects.create_user(
            username="pg-inv-holder",
            email="pg-inv-holder@example.invalid",
            first_name="Cora",
            last_name="Creator",
            password="secret",
        )
        self.existing_invitee = user_model.objects.create_user(
            username="pg-inv-invitee",
            email="pg-inv-invitee@example.invalid",
            first_name="Lina",
            last_name="Lead",
            password="secret",
        )
        call_command(
            "set_institution_creator_privilege",
            "--user-id",
            str(self.holder.pk),
            "--actor-user-id",
            str(self.superuser.pk),
            "--grant",
            "--apply",
            stdout=StringIO(),
        )
        mail.outbox = []

    def _call(self, view, request, **kwargs):
        response = view(request, **kwargs)
        response.render()
        return response

    def _create_response(self, *, name, email):
        request = APIRequestFactory().post(
            "/api/institution-invitations/",
            {
                "name": name,
                "city": "Brest",
                "country": "FR",
                "time_zone": "Europe/Paris",
                "email": email,
                "email_language": "en",
            },
            format="json",
        )
        force_authenticate(request, user=self.holder)
        with patch("apps.accounts.invitations.invitation_now", return_value=ISSUED_AT):
            return self._call(InstitutionInvitationListCreateAPIView.as_view(), request)

    def _create_invitation(self, *, name, email):
        response = self._create_response(name=name, email=email)
        self.assertEqual(response.status_code, 201, response.content)
        token = LINK_PATTERN.search(mail.outbox[-1].body).group(1)
        return (
            response.data["invitation"]["id"],
            response.data["invitation"]["institution"]["id"],
            token,
        )

    def _accept(self, token, *, user=None, password=None):
        payload = {"token": token}
        if password is not None:
            payload["password"] = password
        request = APIRequestFactory().post(
            "/api/institution-invitations/accept/", payload, format="json"
        )
        if user is not None:
            force_authenticate(request, user=user)
        return self._call(InstitutionInvitationAcceptAPIView.as_view(), request)

    def _cancel(self, invitation_id):
        request = APIRequestFactory().post(
            f"/api/institution-invitations/{invitation_id}/cancel/", {}, format="json"
        )
        force_authenticate(request, user=self.holder)
        return self._call(
            InstitutionInvitationCancelAPIView.as_view(), request, pk=invitation_id
        )

    def _resend(self, invitation_id):
        request = APIRequestFactory().post(
            f"/api/institution-invitations/{invitation_id}/resend/", {}, format="json"
        )
        force_authenticate(request, user=self.holder)
        return self._call(
            InstitutionInvitationResendAPIView.as_view(), request, pk=invitation_id
        )

    def _overlap(self, first, second, *, table=ORGANIZATION_TABLE):
        held = threading.Event()
        release = threading.Event()
        second_waiting = threading.Event()

        def hold(execute, sql, params, many, context):
            result = execute(sql, params, many, context)
            if _locks(sql, table) and not held.is_set():
                held.set()
                assert release.wait(30), "first request was never released"
            return result

        def observe(execute, sql, params, many, context):
            if _locks(sql, table):
                second_waiting.set()
            return execute(sql, params, many, context)

        def run(action, wrapper):
            close_old_connections()
            try:
                with connection.execute_wrapper(wrapper):
                    return action()
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            first_future = pool.submit(run, first, hold)
            self.assertTrue(held.wait(30), "first request never acquired lock")
            second_future = pool.submit(run, second, observe)
            self.assertTrue(
                second_waiting.wait(30), "second request never attempted lock"
            )
            time.sleep(0.4)
            self.assertFalse(second_future.done(), "second request did not block")
            release.set()
            return first_future.result(timeout=30), second_future.result(timeout=30)

    def test_create_rechecks_privilege_when_concurrent_revocation_wins(self):
        def revoke():
            call_command(
                "set_institution_creator_privilege",
                "--user-id",
                str(self.holder.pk),
                "--actor-user-id",
                str(self.superuser.pk),
                "--revoke",
                "--apply",
                stdout=StringIO(),
            )

        name = "Revoked During Creation Lab"
        _, response = self._overlap(
            revoke,
            lambda: self._create_response(name=name, email="revoked@example.invalid"),
            table=get_user_model()._meta.db_table.upper(),
        )
        self.assertEqual(response.status_code, 403, response.content)
        self.assertEqual(
            response.data["code"], "institution_creator_privilege_required"
        )
        self.assertFalse(Organization.objects.filter(name=name).exists())
        self.assertFalse(InstitutionInvitation.objects.exists())
        self.assertEqual(mail.outbox, [])

    def test_concurrent_accepts_commit_once(self):
        inv_id, org_id, token = self._create_invitation(
            name="Concurrent Accept Lab", email=self.existing_invitee.email
        )
        with patch(
            "apps.accounts.invitations.invitation_now",
            return_value=ISSUED_AT + timedelta(minutes=5),
        ):
            first, second = self._overlap(
                lambda: self._accept(token, user=self.existing_invitee),
                lambda: self._accept(token, user=self.existing_invitee),
            )

        self.assertEqual(first.status_code, 200, first.content)
        self.assertEqual(second.status_code, 404, second.content)
        self.assertEqual(second.data["code"], "invitation_unavailable")
        self.assertEqual(
            OrganizationMembership.objects.filter(organization_id=org_id).count(), 1
        )
        self.assertIsNotNone(InstitutionInvitation.objects.get(pk=inv_id).accepted_at)

    def test_concurrent_accept_then_cancel_keeps_accepted_institution(self):
        inv_id, org_id, token = self._create_invitation(
            name="Accept Beats Cancel Lab", email=self.existing_invitee.email
        )
        with patch(
            "apps.accounts.invitations.invitation_now",
            return_value=ISSUED_AT + timedelta(minutes=5),
        ):
            accept_resp, cancel_resp = self._overlap(
                lambda: self._accept(token, user=self.existing_invitee),
                lambda: self._cancel(inv_id),
            )

        self.assertEqual(accept_resp.status_code, 200, accept_resp.content)
        self.assertEqual(cancel_resp.status_code, 409, cancel_resp.content)
        self.assertEqual(cancel_resp.data["code"], "invitation_already_accepted")
        self.assertTrue(Organization.objects.filter(pk=org_id).exists())
        self.assertTrue(
            OrganizationMembership.objects.filter(
                organization_id=org_id,
                user=self.existing_invitee,
                role=OrganizationMembership.Role.ADMIN,
                is_responsable=True,
            ).exists()
        )

    def test_concurrent_cancel_then_accept_deletes_institution_and_refuses_accept(self):
        inv_id, org_id, token = self._create_invitation(
            name="Cancel Beats Accept Lab", email=self.existing_invitee.email
        )
        with patch(
            "apps.accounts.invitations.invitation_now",
            return_value=ISSUED_AT + timedelta(minutes=5),
        ):
            cancel_resp, accept_resp = self._overlap(
                lambda: self._cancel(inv_id),
                lambda: self._accept(token, user=self.existing_invitee),
            )

        self.assertEqual(cancel_resp.status_code, 200, cancel_resp.content)
        self.assertEqual(accept_resp.status_code, 404, accept_resp.content)
        self.assertEqual(accept_resp.data["code"], "invitation_unavailable")
        self.assertFalse(Organization.objects.filter(pk=org_id).exists())
        inv = InstitutionInvitation.objects.get(pk=inv_id)
        self.assertIsNotNone(inv.cancelled_at)
        self.assertIsNone(inv.accepted_at)

    def test_concurrent_resend_invalidates_waiting_accept_with_old_token(self):
        inv_id, org_id, old_token = self._create_invitation(
            name="Resend Beats Old Accept Lab", email=self.existing_invitee.email
        )
        with patch(
            "apps.accounts.invitations.invitation_now",
            return_value=ISSUED_AT + timedelta(hours=1),
        ):
            resend_resp, accept_resp = self._overlap(
                lambda: self._resend(inv_id),
                lambda: self._accept(old_token, user=self.existing_invitee),
            )

        self.assertEqual(resend_resp.status_code, 200, resend_resp.content)
        self.assertEqual(accept_resp.status_code, 404, accept_resp.content)
        self.assertEqual(accept_resp.data["code"], "invitation_unavailable")
        self.assertFalse(
            OrganizationMembership.objects.filter(organization_id=org_id).exists()
        )
        self.assertEqual(InstitutionInvitation.objects.get(pk=inv_id).generation, 2)

    def test_resend_during_email_delivery_preserves_new_generation_outcome(self):
        observed = {}

        def resend_from_other_connection(invitation_id):
            try:
                return self._resend(invitation_id)
            finally:
                connections.close_all()

        def send(invitation, *, institution_name, link):
            if invitation.generation == 1:
                # Commit the resend and its successful delivery before the old send fails.
                with ThreadPoolExecutor(max_workers=1) as pool:
                    observed["resend"] = pool.submit(
                        resend_from_other_connection, invitation.pk
                    ).result(timeout=10)
                return 0
            return 1

        with patch(
            "apps.accounts.institution_invitations.send_institution_invitation_email",
            side_effect=send,
        ) as send_email:
            created = self._create_response(
                name="Overlapping Email Delivery Lab", email="overlap@example.invalid"
            )

        self.assertIn("resend", observed, "resend did not finish during the first send")
        resent = observed["resend"]
        self.assertEqual(resent.status_code, 200, resent.content)
        self.assertEqual(created.status_code, 201, created.content)
        self.assertEqual(
            [call.args[0].generation for call in send_email.call_args_list], [1, 2]
        )
        latest = resent.data["invitation"]
        self.assertEqual(latest["generation"], 2)
        self.assertEqual(latest["delivery"]["status"], "sent")
        self.assertIsNone(latest["delivery"]["error_code"])
        self.assertEqual(created.data["invitation"], latest)

    def test_email_is_sent_after_commit_with_no_lock_held(self):
        observed = {}

        def probe_during_send(invitation, *, institution_name, link):
            # From a completely separate DB connection, the new Organization
            # and InstitutionInvitation must already be committed and unlocked.
            def check_from_other_connection():
                close_old_connections()
                try:
                    with transaction.atomic():
                        org = Organization.objects.select_for_update(nowait=True).get(
                            name=institution_name
                        )
                        inv = InstitutionInvitation.objects.select_for_update(
                            nowait=True
                        ).get(pk=invitation.pk)
                        return org.pk, inv.pk, inv.delivery_status
                finally:
                    connections.close_all()

            with ThreadPoolExecutor(max_workers=1) as pool:
                observed["row"] = pool.submit(check_from_other_connection).result(
                    timeout=10
                )
            return 1

        with patch(
            "apps.accounts.institution_invitations.send_institution_invitation_email",
            side_effect=probe_during_send,
        ):
            request = APIRequestFactory().post(
                "/api/institution-invitations/",
                {
                    "name": "Post Commit Mail Lab",
                    "city": "Brest",
                    "country": "FR",
                    "time_zone": "Europe/Paris",
                    "email": "post-commit@example.invalid",
                    "email_language": "fr",
                },
                format="json",
            )
            force_authenticate(request, user=self.holder)
            response = self._call(
                InstitutionInvitationListCreateAPIView.as_view(), request
            )

        self.assertEqual(response.status_code, 201, response.content)
        inv = response.data["invitation"]
        self.assertEqual(
            observed["row"],
            (
                inv["institution"]["id"],
                inv["id"],
                InstitutionInvitation.DeliveryStatus.PENDING,
            ),
        )
        self.assertEqual(inv["delivery"]["status"], "sent")


@skipUnless(
    connection.vendor == "postgresql",
    "Guarded rollback lock checks require PostgreSQL.",
)
class InstitutionInvitationMigrationPostgresTests(TransactionTestCase):
    def test_guarded_rollback_on_postgresql(self):
        before = ("accounts", "0016_userprofilephoto")
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        before_targets = historical_targets(executor.loader, {"accounts"}, [before])
        try:
            # Empty tables reverse cleanly on PostgreSQL.
            executor.migrate(before_targets)
            MigrationExecutor(connection).migrate(latest)

            # A stored invitation blocks rollback.
            org = Organization.objects.create(name="PG Guard Lab")
            InstitutionInvitation.objects.create(
                organization=org,
                invited_email="pg-guard@example.invalid",
                generation=1,
                issued_at=ISSUED_AT,
                expires_at=ISSUED_AT + timedelta(days=7),
            )
            with self.assertRaises(IrreversibleError):
                MigrationExecutor(connection).migrate(before_targets)

            InstitutionInvitation.objects.all().delete()
            user = get_user_model().objects.create_user(
                username="pg-guard-user", email="pg-guard-user@example.invalid"
            )
            InstitutionCreatorPrivilege.objects.create(
                user=user, is_active=True, granted_at=ISSUED_AT
            )
            with self.assertRaises(IrreversibleError):
                MigrationExecutor(connection).migrate(before_targets)

            InstitutionCreatorPrivilege.objects.all().delete()
            MigrationExecutor(connection).migrate(before_targets)
        finally:
            MigrationExecutor(connection).migrate(latest)
