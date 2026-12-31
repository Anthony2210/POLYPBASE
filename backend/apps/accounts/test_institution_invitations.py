"""Comprehensive tests for platform institution-creation privilege and Responsable invitations."""

from datetime import datetime, timedelta, timezone
from io import StringIO
import json
import logging
import re
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import SESSION_KEY, get_user_model
from django.core import mail
from django.core.exceptions import ValidationError
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import IntegrityError, connection
from django.db.migrations.exceptions import IrreversibleError
from django.test import TestCase, TransactionTestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from rest_framework.test import APIClient

from apps.audit.journal_projection import ensure_journal_projections
from apps.audit.models import AuditLog
from apps.cultures.models import Box, LocationBlock, ThermalZone
from apps.organizations.models import Organization
from apps.taxonomy.models import InstitutionSpecies, Species, Strain
from config.migration_test_utils import MigrationExecutor, historical_targets

from .models import (
    InstitutionCreatorPrivilege,
    InstitutionInvitation,
    OrganizationMembership,
)
from .permissions import (
    get_authorized_organization_ids,
    user_can_administer_organization,
    user_can_create_institutions,
    user_can_write_lab_data,
)
from .tokens import (
    INSTITUTION_INVITATION_TOKEN_TIMEOUT,
    INVITATION_TOKEN_PREFIX,
)

ISSUED_AT = datetime(2026, 10, 1, 9, 0, tzinfo=timezone.utc)
VALID_PASSWORD = "un-mot-de-passe-robuste-94!"
LINK_PATTERN = re.compile(r"/institution-invitation#token=([A-Za-z0-9-]+)")


def at(moment):
    return patch("apps.accounts.invitations.invitation_now", return_value=moment)


class _CapturedLogs(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.messages = []

    def emit(self, record):
        self.messages.append(record.getMessage())


class InstitutionCreatorPrivilegeCommandTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.superuser = user_model.objects.create_superuser(
            username="priv-super",
            email="priv-super@example.invalid",
            first_name="Sora",
            last_name="Super",
            password="secret",
        )
        self.inactive_super = user_model.objects.create_superuser(
            username="priv-inactive-super",
            email="priv-inactive-super@example.invalid",
            password="secret",
        )
        self.inactive_super.is_active = False
        self.inactive_super.save(update_fields=["is_active"])
        self.target = user_model.objects.create_user(
            username="priv-holder",
            email="priv-holder@example.invalid",
            first_name="Hana",
            last_name="Holder",
            password="secret",
        )
        self.inactive_target = user_model.objects.create_user(
            username="priv-inactive-target",
            email="priv-inactive-target@example.invalid",
            is_active=False,
        )
        self.regular = user_model.objects.create_user(
            username="priv-regular",
            email="priv-regular@example.invalid",
            password="secret",
        )

    def _run(self, *, user_id, actor_user_id, grant=False, revoke=False, apply=False):
        args = [
            "--user-id",
            str(user_id),
            "--actor-user-id",
            str(actor_user_id),
        ]
        if grant:
            args.append("--grant")
        if revoke:
            args.append("--revoke")
        if apply:
            args.append("--apply")
        stdout = StringIO()
        call_command("set_institution_creator_privilege", *args, stdout=stdout)
        return stdout.getvalue()

    def _assert_no_personal_data(self, output):
        for secret in (
            self.superuser.email,
            self.superuser.username,
            self.target.email,
            self.target.username,
            self.target.first_name,
            self.target.last_name,
        ):
            self.assertNotIn(secret, output)

    def test_dry_run_grant_revoke_regrant_and_idempotency(self):
        dry = self._run(
            user_id=self.target.pk, actor_user_id=self.superuser.pk, grant=True
        )
        self.assertIn("DRY RUN", dry)
        self._assert_no_personal_data(dry)
        self.assertFalse(user_can_create_institutions(self.target))
        self.assertFalse(AuditLog.objects.exists())

        out = self._run(
            user_id=self.target.pk,
            actor_user_id=self.superuser.pk,
            grant=True,
            apply=True,
        )
        self.assertIn("granted", out)
        self._assert_no_personal_data(out)
        self.assertTrue(user_can_create_institutions(self.target))
        grant_audit = AuditLog.objects.get()
        self.assertIsNone(grant_audit.organization)
        self.assertEqual(grant_audit.user_id, self.superuser.pk)
        self.assertEqual(
            grant_audit.metadata["event"], "institution_creator_privilege_granted"
        )
        self.assertNotIn(self.target.email, json.dumps(grant_audit.metadata))

        # Idempotent grant writes nothing.
        repeat = self._run(
            user_id=self.target.pk,
            actor_user_id=self.superuser.pk,
            grant=True,
            apply=True,
        )
        self.assertIn("No change required", repeat)
        self.assertEqual(AuditLog.objects.count(), 1)

        # Revoke.
        rev_out = self._run(
            user_id=self.target.pk,
            actor_user_id=self.superuser.pk,
            revoke=True,
            apply=True,
        )
        self.assertIn("revoked", rev_out)
        self._assert_no_personal_data(rev_out)
        self.assertFalse(user_can_create_institutions(self.target))
        self.assertEqual(AuditLog.objects.count(), 2)
        revoke_audit = AuditLog.objects.filter(
            metadata__event="institution_creator_privilege_revoked"
        ).get()
        self.assertIsNone(revoke_audit.organization)

        # Idempotent revoke writes nothing.
        repeat_rev = self._run(
            user_id=self.target.pk,
            actor_user_id=self.superuser.pk,
            revoke=True,
            apply=True,
        )
        self.assertIn("No change required", repeat_rev)
        self.assertEqual(AuditLog.objects.count(), 2)

        # Re-grant works cleanly.
        self._run(
            user_id=self.target.pk,
            actor_user_id=self.superuser.pk,
            grant=True,
            apply=True,
        )
        self.assertTrue(user_can_create_institutions(self.target))
        self.assertEqual(AuditLog.objects.count(), 3)

    def test_command_refuses_invalid_actor_or_inactive_target(self):
        for kwargs in (
            {
                "user_id": self.target.pk,
                "actor_user_id": self.regular.pk,
                "grant": True,
            },
            {
                "user_id": self.target.pk,
                "actor_user_id": self.inactive_super.pk,
                "grant": True,
            },
            {"user_id": self.target.pk, "actor_user_id": 999999, "grant": True},
            {"user_id": 999999, "actor_user_id": self.superuser.pk, "grant": True},
            {
                "user_id": self.inactive_target.pk,
                "actor_user_id": self.superuser.pk,
                "grant": True,
            },
        ):
            for apply in (False, True):
                with self.subTest(kwargs=kwargs, apply=apply):
                    with self.assertRaises(CommandError):
                        self._run(apply=apply, **kwargs)

        self.assertFalse(InstitutionCreatorPrivilege.objects.exists())
        self.assertFalse(AuditLog.objects.exists())

    def test_profile_exposes_read_only_privilege_flag(self):
        client = APIClient()
        client.force_login(self.target)
        url = reverse("api_profile")

        self.assertFalse(client.get(url).json()["can_create_institutions"])
        # PATCH can never grant the privilege.
        patched = client.patch(url, {"can_create_institutions": True}, format="json")
        self.assertEqual(patched.status_code, 200)
        self.assertFalse(patched.json()["can_create_institutions"])
        self.assertFalse(user_can_create_institutions(self.target))

        self._run(
            user_id=self.target.pk,
            actor_user_id=self.superuser.pk,
            grant=True,
            apply=True,
        )
        self.assertTrue(client.get(url).json()["can_create_institutions"])

        # Superuser without explicit grant does NOT have the privilege.
        super_client = APIClient()
        super_client.force_login(self.superuser)
        self.assertFalse(super_client.get(url).json()["can_create_institutions"])


@override_settings(
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    EMAIL_DELIVERY_ENABLED=True,
    PUBLIC_BASE_URL="https://polypbase.example",
)
class InstitutionInvitationAPITests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.existing_org = Organization.objects.create(
            name="Existing Ocean Lab",
            city="Paris",
            country="FR",
            time_zone="Europe/Paris",
        )
        self.superuser = user_model.objects.create_superuser(
            username="inv-super",
            email="inv-super@example.invalid",
            first_name="Sora",
            last_name="Super",
            password="secret",
        )
        self.holder = user_model.objects.create_user(
            username="inv-holder",
            email="inv-holder@example.invalid",
            first_name="Cora",
            last_name="Creator",
            password="secret",
        )
        self.other_holder = user_model.objects.create_user(
            username="inv-holder-two",
            email="inv-holder-two@example.invalid",
            first_name="Mina",
            last_name="Creator",
            password="secret",
        )
        self.org_responsable = user_model.objects.create_user(
            username="inv-resp",
            email="inv-resp@example.invalid",
            first_name="Rina",
            last_name="Resp",
            password="secret",
        )
        self.org_admin = user_model.objects.create_user(
            username="inv-admin",
            email="inv-admin@example.invalid",
            first_name="Ada",
            last_name="Admin",
            password="secret",
        )
        self.org_tech = user_model.objects.create_user(
            username="inv-tech",
            email="inv-tech@example.invalid",
            first_name="Timo",
            last_name="Tech",
            password="secret",
        )
        self.org_viewer = user_model.objects.create_user(
            username="inv-viewer",
            email="inv-viewer@example.invalid",
            first_name="Vero",
            last_name="Viewer",
            password="secret",
        )
        OrganizationMembership.objects.create(
            user=self.org_responsable,
            organization=self.existing_org,
            role=OrganizationMembership.Role.ADMIN,
            is_responsable=True,
        )
        OrganizationMembership.objects.create(
            user=self.org_admin,
            organization=self.existing_org,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.org_tech,
            organization=self.existing_org,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        OrganizationMembership.objects.create(
            user=self.org_viewer,
            organization=self.existing_org,
            role=OrganizationMembership.Role.VIEWER,
        )
        self._grant_privilege(self.holder)
        self._grant_privilege(self.other_holder)
        AuditLog.objects.all().delete()
        mail.outbox = []

        self.list_create_url = reverse("api_institution_invitations")
        self.inspect_url = reverse("api_institution_invitation_inspect")
        self.accept_url = reverse("api_institution_invitation_accept")

    def _grant_privilege(self, user):
        call_command(
            "set_institution_creator_privilege",
            "--user-id",
            str(user.pk),
            "--actor-user-id",
            str(self.superuser.pk),
            "--grant",
            "--apply",
            stdout=StringIO(),
        )

    def _revoke_privilege(self, user):
        call_command(
            "set_institution_creator_privilege",
            "--user-id",
            str(user.pk),
            "--actor-user-id",
            str(self.superuser.pk),
            "--revoke",
            "--apply",
            stdout=StringIO(),
        )

    def _client(self, user=None):
        client = APIClient()
        if user is not None:
            client.force_login(user)
        return client

    def _create_payload(self, **overrides):
        base = {
            "name": "Pacific Marine Station",
            "city": "Tokyo",
            "country": "JP",
            "time_zone": "Asia/Tokyo",
            "email": "future-resp@example.invalid",
            "email_language": "fr",
        }
        return base | overrides

    def _create(self, user=None, moment=ISSUED_AT, **overrides):
        client = self._client(user or self.holder)
        with at(moment):
            return client.post(
                self.list_create_url,
                self._create_payload(**overrides),
                format="json",
            )

    def _extract_token(self, message=None):
        message = message or mail.outbox[-1]
        match = LINK_PATTERN.search(message.body)
        self.assertIsNotNone(match, message.body)
        return match.group(1)

    def test_role_matrix_and_revoked_privilege(self):
        created = self._create()
        self.assertEqual(created.status_code, 201, created.content)
        invitation_id = created.json()["invitation"]["id"]
        resend_url = reverse("api_institution_invitation_resend", args=[invitation_id])
        cancel_url = reverse("api_institution_invitation_cancel", args=[invitation_id])

        # Anonymous gets 403 on all holder routes.
        anon = self._client()
        for method, url in (
            ("get", self.list_create_url),
            ("post", self.list_create_url),
            ("post", resend_url),
            ("post", cancel_url),
        ):
            response = getattr(anon, method)(url, {}, format="json")
            self.assertEqual(response.status_code, 403)

        # Every non-privileged role including admin, Responsable, and superuser
        # without the privilege gets 403 with institution_creator_privilege_required.
        for actor in (
            self.org_viewer,
            self.org_tech,
            self.org_admin,
            self.org_responsable,
            self.superuser,
        ):
            client = self._client(actor)
            for method, url, payload in (
                ("get", self.list_create_url, None),
                (
                    "post",
                    self.list_create_url,
                    self._create_payload(name="Blocked Lab"),
                ),
                ("post", resend_url, {}),
                ("post", cancel_url, {}),
            ):
                with self.subTest(actor=actor.username, method=method, url=url):
                    response = (
                        client.get(url)
                        if method == "get"
                        else client.post(url, payload, format="json")
                    )
                    self.assertEqual(response.status_code, 403)
                    self.assertEqual(
                        response.json()["code"],
                        "institution_creator_privilege_required",
                    )

        # Revoking the holder's privilege immediately removes access.
        self._revoke_privilege(self.holder)
        revoked_client = self._client(self.holder)
        for method, url, payload in (
            ("get", self.list_create_url, None),
            ("post", self.list_create_url, self._create_payload(name="After Revoke")),
            ("post", resend_url, {}),
            ("post", cancel_url, {}),
        ):
            response = (
                revoked_client.get(url)
                if method == "get"
                else revoked_client.post(url, payload, format="json")
            )
            self.assertEqual(response.status_code, 403)
            self.assertEqual(
                response.json()["code"], "institution_creator_privilege_required"
            )

    def test_another_privilege_holder_can_list_resend_and_cancel(self):
        created = self._create()
        self.assertEqual(created.status_code, 201, created.content)
        invitation = created.json()["invitation"]
        invitation_id = invitation["id"]
        client = self._client(self.other_holder)

        with at(ISSUED_AT + timedelta(minutes=1)):
            listed = client.get(self.list_create_url)
            resent = client.post(
                reverse("api_institution_invitation_resend", args=[invitation_id]),
                {},
                format="json",
            )
            cancelled = client.post(
                reverse("api_institution_invitation_cancel", args=[invitation_id]),
                {},
                format="json",
            )
        self.assertEqual(listed.status_code, 200, listed.content)
        self.assertEqual(
            [row["id"] for row in listed.json()["invitations"]], [invitation_id]
        )
        self.assertEqual(resent.status_code, 200, resent.content)
        self.assertEqual(resent.json()["invitation"]["generation"], 2)
        self.assertEqual(cancelled.status_code, 200, cancelled.content)
        self.assertEqual(cancelled.json()["invitation"]["status"], "cancelled")

    def test_privilege_grants_no_membership_or_institution_access(self):
        created = self._create()
        self.assertEqual(created.status_code, 201)
        org_id = created.json()["invitation"]["institution"]["id"]
        org = Organization.objects.get(pk=org_id)

        self.assertFalse(
            OrganizationMembership.objects.filter(
                user=self.holder, organization=org
            ).exists()
        )
        self.assertNotIn(org.pk, get_authorized_organization_ids(self.holder))
        self.assertFalse(user_can_administer_organization(self.holder, org))
        self.assertFalse(user_can_write_lab_data(self.holder, org))

        client = self._client(self.holder)
        for target_org in (org, self.existing_org):
            headers = {"HTTP_X_ORGANIZATION_ID": str(target_org.pk)}
            for route in (
                reverse("api_institution_settings"),
                reverse("api_box_list"),
                reverse("api_account_members"),
                reverse("api_account_audit_journal"),
                reverse("api_box_donation_destinations"),
            ):
                self.assertEqual(client.get(route, **headers).status_code, 403)

    def test_create_is_atomic_and_rolls_back_on_audit_failure(self):
        with patch(
            "apps.accounts.institution_invitations.write_institution_invitation_action",
            side_effect=RuntimeError("Audit failed"),
        ):
            with self.assertRaisesMessage(RuntimeError, "Audit failed"):
                self._create(name="Atomic Rollback Lab")

        self.assertFalse(
            Organization.objects.filter(name="Atomic Rollback Lab").exists()
        )
        self.assertFalse(InstitutionInvitation.objects.exists())
        self.assertFalse(AuditLog.objects.exists())
        self.assertEqual(mail.outbox, [])

    def test_one_open_invitation_per_pending_institution_enforced_by_db(self):
        created = self._create()
        self.assertEqual(created.status_code, 201)
        org_id = created.json()["invitation"]["institution"]["id"]
        with self.assertRaises(IntegrityError):
            InstitutionInvitation.objects.create(
                organization_id=org_id,
                invited_email="second@example.invalid",
                generation=1,
                issued_at=ISSUED_AT,
                expires_at=ISSUED_AT + timedelta(days=7),
            )

    def test_email_languages_default_invalid_and_resend_keeps_or_changes_language(self):
        expected_phrases = {
            "fr": (
                "Invitation Polypbase",
                "valable 7 jours",
                "administrateur et responsable",
            ),
            "en": (
                "Invitation Polypbase",
                "valid for 7 days",
                "Administrator and Manager",
            ),
            "ja": ("Polypbaseへの招待", "有効期限は7日間", "管理者および責任者"),
        }
        for language, (subject, expiry_text, role_text) in expected_phrases.items():
            with self.subTest(language=language):
                mail.outbox = []
                response = self._create(
                    name=f"Lang Lab {language}",
                    email=f"resp-{language}@example.invalid",
                    email_language=language,
                )
                self.assertEqual(response.status_code, 201)
                data = response.json()["invitation"]
                self.assertEqual(data["email_language"], language)
                self.assertEqual(data["delivery"]["status"], "sent")
                self.assertEqual(len(mail.outbox), 1)
                message = mail.outbox[0]
                self.assertEqual(message.subject, subject)
                self.assertIn(expiry_text, message.body)
                self.assertIn(role_text, message.body)
                self.assertIn(f"Lang Lab {language}", message.body)
                # Response and audit never contain the token or link.
                token = self._extract_token(message)
                self.assertNotIn(token, response.content.decode())

        # Omitted email_language defaults to English.
        mail.outbox = []
        payload = self._create_payload(name="Default Lang Lab")
        del payload["email_language"]
        with at(ISSUED_AT):
            default_resp = self._client(self.holder).post(
                self.list_create_url, payload, format="json"
            )
        self.assertEqual(default_resp.status_code, 201)
        self.assertEqual(default_resp.json()["invitation"]["email_language"], "en")
        self.assertIn("valid for 7 days", mail.outbox[-1].body)

        # Invalid language rejected before any write.
        before_orgs = Organization.objects.count()
        bad = self._create(name="Bad Lang Lab", email_language="de")
        self.assertEqual(bad.status_code, 400)
        self.assertEqual(Organization.objects.count(), before_orgs)

        # Resend without email_language keeps stored language; with language switches it.
        inv_id = default_resp.json()["invitation"]["id"]
        resend_url = reverse("api_institution_invitation_resend", args=[inv_id])
        mail.outbox = []
        with at(ISSUED_AT + timedelta(hours=2)):
            kept = self._client(self.holder).post(resend_url, {}, format="json")
        self.assertEqual(kept.status_code, 200)
        self.assertEqual(kept.json()["invitation"]["email_language"], "en")
        self.assertIn("valid for 7 days", mail.outbox[-1].body)

        mail.outbox = []
        with at(ISSUED_AT + timedelta(hours=3)):
            switched = self._client(self.holder).post(
                resend_url, {"email_language": "ja"}, format="json"
            )
        self.assertEqual(switched.status_code, 200)
        self.assertEqual(switched.json()["invitation"]["email_language"], "ja")
        self.assertIn("有効期限は7日間", mail.outbox[-1].body)

    def test_post_commit_email_failure_is_visible_and_retriable_without_logging_secrets(
        self,
    ):
        logs = _CapturedLogs()
        logger = logging.getLogger("apps.accounts.institution_invitations")
        logger.addHandler(logs)
        self.addCleanup(logger.removeHandler, logs)

        with patch(
            "apps.accounts.institution_invitations.send_institution_invitation_email",
            side_effect=OSError("SMTP unreachable"),
        ):
            created = self._create(
                name="Retry Email Lab",
                email="retry-resp@example.invalid",
            )

        # Institution and invitation are committed; failure is visible to the sender.
        self.assertEqual(created.status_code, 201)
        inv = created.json()["invitation"]
        self.assertEqual(inv["delivery"]["status"], "failed")
        self.assertEqual(inv["delivery"]["error_code"], "email_send_failed")
        self.assertIsNotNone(inv["delivery"]["updated_at"])
        self.assertTrue(Organization.objects.filter(name="Retry Email Lab").exists())

        # Logs never leak email address or token.
        joined_logs = "\n".join(logs.messages)
        self.assertNotIn("retry-resp@example.invalid", joined_logs)
        self.assertNotIn("#token=", joined_logs)

        # Pending list also shows the delivery failure.
        listed = self._client(self.holder).get(self.list_create_url).json()
        self.assertEqual(len(listed["invitations"]), 1)
        self.assertEqual(listed["invitations"][0]["delivery"]["status"], "failed")

        # Retrying via resend sends the email and flips delivery status to sent.
        resend_url = reverse("api_institution_invitation_resend", args=[inv["id"]])
        with at(ISSUED_AT + timedelta(minutes=5)):
            retried = self._client(self.holder).post(resend_url, {}, format="json")
        self.assertEqual(retried.status_code, 200)
        self.assertEqual(retried.json()["invitation"]["delivery"]["status"], "sent")
        self.assertIsNone(retried.json()["invitation"]["delivery"]["error_code"])
        self.assertEqual(retried.json()["invitation"]["generation"], 2)
        self.assertEqual(len(mail.outbox), 1)

    @override_settings(EMAIL_DELIVERY_ENABLED=False)
    def test_disabled_email_delivery_records_failure_instead_of_losing_institution(
        self,
    ):
        created = self._create(name="Disabled Mail Lab")
        self.assertEqual(created.status_code, 201)
        delivery = created.json()["invitation"]["delivery"]
        self.assertEqual(delivery["status"], "failed")
        self.assertEqual(delivery["error_code"], "email_delivery_unavailable")
        self.assertEqual(mail.outbox, [])

    def test_expired_resent_cancelled_used_and_cross_kind_tokens(self):
        created = self._create(moment=ISSUED_AT)
        inv_id = created.json()["invitation"]["id"]
        token_v1 = self._extract_token()

        # Exactly at 7 days (expires_at inclusive) -> still valid.
        exact_expiry = ISSUED_AT + timedelta(
            seconds=INSTITUTION_INVITATION_TOKEN_TIMEOUT
        )
        with at(exact_expiry):
            ok = self._client().post(
                self.inspect_url, {"token": token_v1}, format="json"
            )
        self.assertEqual(ok.status_code, 200)

        # 1 second past 7 days -> 410 invitation_expired on inspect and accept.
        past_expiry = exact_expiry + timedelta(seconds=1)
        with at(past_expiry):
            exp_inspect = self._client().post(
                self.inspect_url, {"token": token_v1}, format="json"
            )
            exp_accept = self._client().post(
                self.accept_url,
                {"token": token_v1, "password": VALID_PASSWORD},
                format="json",
            )
        self.assertEqual(exp_inspect.status_code, 410)
        self.assertEqual(exp_inspect.json()["code"], "invitation_expired")
        self.assertEqual(exp_accept.status_code, 410)
        self.assertEqual(exp_accept.json()["code"], "invitation_expired")

        # Member password-reset endpoint rejects institution invitation tokens.
        member_confirm = self._client().post(
            reverse("api_password_reset_confirm"),
            {
                "uid": "MQ",
                "token": f"{INVITATION_TOKEN_PREFIX}{token_v1}",
                "password": VALID_PASSWORD,
            },
            format="json",
        )
        self.assertEqual(member_confirm.status_code, 400)

        # Resend makes the old link useless immediately (even at an earlier clock).
        resend_url = reverse("api_institution_invitation_resend", args=[inv_id])
        with at(ISSUED_AT + timedelta(days=1)):
            resent = self._client(self.holder).post(resend_url, {}, format="json")
        self.assertEqual(resent.status_code, 200)
        token_v2 = self._extract_token()
        self.assertNotEqual(token_v1, token_v2)

        with at(ISSUED_AT + timedelta(days=1, minutes=1)):
            old_inspect = self._client().post(
                self.inspect_url, {"token": token_v1}, format="json"
            )
            old_accept = self._client().post(
                self.accept_url,
                {"token": token_v1, "password": VALID_PASSWORD},
                format="json",
            )
        self.assertEqual(old_inspect.status_code, 404)
        self.assertEqual(old_inspect.json()["code"], "invitation_unavailable")
        self.assertEqual(old_accept.status_code, 404)
        self.assertEqual(old_accept.json()["code"], "invitation_unavailable")

        # Accept with token_v2 succeeds once, then second use fails cleanly.
        with at(ISSUED_AT + timedelta(days=1, minutes=2)):
            accepted = self._client().post(
                self.accept_url,
                {
                    "token": token_v2,
                    "first_name": "Nora",
                    "last_name": "Lead",
                    "password": VALID_PASSWORD,
                },
                format="json",
            )
            second_use = self._client().post(
                self.accept_url,
                {"token": token_v2, "password": VALID_PASSWORD},
                format="json",
            )
            used_inspect = self._client().post(
                self.inspect_url, {"token": token_v2}, format="json"
            )
        self.assertEqual(accepted.status_code, 200, accepted.content)
        self.assertEqual(second_use.status_code, 404)
        self.assertEqual(second_use.json()["code"], "invitation_unavailable")
        self.assertEqual(used_inspect.status_code, 404)
        self.assertEqual(used_inspect.json()["code"], "invitation_unavailable")

        # Cancelled link returns 404 invitation_unavailable.
        c_resp = self._create(name="Cancelled Lab", email="cancel-resp@example.invalid")
        c_id = c_resp.json()["invitation"]["id"]
        c_token = self._extract_token()
        cancel_resp = self._client(self.holder).post(
            reverse("api_institution_invitation_cancel", args=[c_id]),
            {},
            format="json",
        )
        self.assertEqual(cancel_resp.status_code, 200)
        with at(ISSUED_AT + timedelta(minutes=1)):
            c_inspect = self._client().post(
                self.inspect_url, {"token": c_token}, format="json"
            )
            c_accept = self._client().post(
                self.accept_url,
                {"token": c_token, "password": VALID_PASSWORD},
                format="json",
            )
        self.assertEqual(c_inspect.status_code, 404)
        self.assertEqual(c_inspect.json()["code"], "invitation_unavailable")
        self.assertEqual(c_accept.status_code, 404)
        self.assertEqual(c_accept.json()["code"], "invitation_unavailable")

    def test_anti_enumeration_and_existing_account_must_sign_in_as_itself(self):
        # Create one invitation for an existing account (org_tech) and one for an unknown email.
        r_existing = self._create(
            name="Existing Account Lab",
            email=self.org_tech.email,
        )
        token_existing = self._extract_token()
        r_unknown = self._create(
            name="Unknown Account Lab",
            email="brand-new@example.invalid",
        )
        token_unknown = self._extract_token()

        self.assertEqual(r_existing.status_code, 201)
        self.assertEqual(r_unknown.status_code, 201)
        # Holder payload shape never distinguishes existing vs unknown email.
        self.assertEqual(
            set(r_existing.json()["invitation"].keys()),
            set(r_unknown.json()["invitation"].keys()),
        )

        # Public anonymous inspect: identical shape, identical query count, and
        # zero auth_user queries whether or not the invited email has an account.
        with at(ISSUED_AT + timedelta(minutes=1)):
            # Warm up the per-IP throttle row so periodic sweep does not skew counts.
            self._client().post(self.inspect_url, {"token": "warmup"}, format="json")
            with CaptureQueriesContext(connection) as q_existing:
                ins_existing = self._client().post(
                    self.inspect_url, {"token": token_existing}, format="json"
                )
            with CaptureQueriesContext(connection) as q_unknown:
                ins_unknown = self._client().post(
                    self.inspect_url, {"token": token_unknown}, format="json"
                )
        self.assertEqual(ins_existing.status_code, 200)
        self.assertEqual(ins_unknown.status_code, 200)
        self.assertEqual(len(q_existing), len(q_unknown))
        for queries in (q_existing, q_unknown):
            for query in queries:
                self.assertNotIn("auth_user", query["sql"].lower())
        self.assertEqual(ins_existing.json()["invitation"]["viewer_state"], "anonymous")
        self.assertEqual(ins_unknown.json()["invitation"]["viewer_state"], "anonymous")

        # Wrong signed-in account gets 403 invitation_recipient_mismatch on inspect and accept.
        wrong_client = self._client(self.org_viewer)
        with at(ISSUED_AT + timedelta(minutes=2)):
            for token in (token_existing, token_unknown):
                w_ins = wrong_client.post(
                    self.inspect_url, {"token": token}, format="json"
                )
                w_acc = wrong_client.post(
                    self.accept_url, {"token": token}, format="json"
                )
                self.assertEqual(w_ins.status_code, 403)
                self.assertEqual(w_ins.json()["code"], "invitation_recipient_mismatch")
                self.assertEqual(w_acc.status_code, 403)
                self.assertEqual(w_acc.json()["code"], "invitation_recipient_mismatch")

        # Only the holder of a valid link is told to sign in; the invitation stays open.
        registration = {
            "first_name": "Demo",
            "last_name": "Applicant",
            "password": VALID_PASSWORD,
        }
        wrong_signature = token_existing[:-1] + (
            "0" if token_existing[-1] != "0" else "1"
        )
        anonymous = self._client()
        with at(ISSUED_AT + timedelta(minutes=3)):
            for token in ({}, {"token": "invalid"}, {"token": wrong_signature}):
                with self.subTest(token=token):
                    rejected = anonymous.post(
                        self.accept_url, registration | token, format="json"
                    )
                    self.assertEqual(rejected.status_code, 404, rejected.content)
                    self.assertEqual(rejected.json()["code"], "invitation_unavailable")
            anon_existing = anonymous.post(
                self.accept_url, registration | {"token": token_existing}, format="json"
            )
        self.assertEqual(anon_existing.status_code, 409)
        self.assertEqual(
            anon_existing.json()["code"], "account_registration_unavailable"
        )
        self.assertIn("sign in", anon_existing.json()["detail"].lower())
        self.assertNotIn("already exists", anon_existing.json()["detail"].lower())

        # Matching existing account signs in as itself -> inspect reveals matching_account,
        # password field is rejected, and clean accept grants Admin + Responsable in the
        # new institution while keeping the existing institution's role untouched.
        matching_client = self._client(self.org_tech)
        with at(ISSUED_AT + timedelta(minutes=4)):
            m_ins = matching_client.post(
                self.inspect_url, {"token": token_existing}, format="json"
            )
            self.assertEqual(m_ins.status_code, 200)
            self.assertEqual(
                m_ins.json()["invitation"]["viewer_state"], "matching_account"
            )

            pw_rejected = matching_client.post(
                self.accept_url,
                {"token": token_existing, "password": VALID_PASSWORD},
                format="json",
            )
            self.assertEqual(pw_rejected.status_code, 400)
            self.assertEqual(pw_rejected.json()["code"], "password_not_allowed")

            accepted = matching_client.post(
                self.accept_url, {"token": token_existing}, format="json"
            )
        self.assertEqual(accepted.status_code, 200, accepted.content)
        body = accepted.json()
        self.assertFalse(body["account_created"])
        self.assertEqual(body["membership"]["role"], OrganizationMembership.Role.ADMIN)
        self.assertTrue(body["membership"]["is_responsable"])

        # Existing institution membership is completely unchanged (still lab_technician).
        old_membership = OrganizationMembership.objects.get(
            user=self.org_tech, organization=self.existing_org
        )
        self.assertEqual(
            old_membership.role, OrganizationMembership.Role.LAB_TECHNICIAN
        )
        self.assertFalse(old_membership.is_responsable)

        # New institution membership is Admin + Responsable.
        new_org = Organization.objects.get(pk=body["organization"]["id"])
        new_membership = OrganizationMembership.objects.get(
            user=self.org_tech, organization=new_org
        )
        self.assertEqual(new_membership.role, OrganizationMembership.Role.ADMIN)
        self.assertTrue(new_membership.is_responsable)
        self.assertTrue(new_membership.is_active)

    def test_recipient_email_matches_case_and_equivalent_unicode_domains(self):
        canonical = "recipient@xn--caf-dma.example"
        account = get_user_model().objects.create_user(
            username="canonical-recipient", email=canonical
        )
        client = self._client(account)
        variants = (
            "RECIPIENT@XN--CAF-DMA.EXAMPLE",
            "Recipient@Café.example",
            "Recipient@Cafe\u0301.example",
        )
        for index, address in enumerate(variants):
            with self.subTest(address=address):
                created = self._create(
                    name=f"Canonical Address Lab {index}", email=address
                )
                self.assertEqual(created.status_code, 201, created.content)
                self.assertEqual(
                    created.json()["invitation"]["invited_email"], canonical
                )
                self.assertEqual(mail.outbox[-1].to, [canonical])
                payload = {"token": self._extract_token()}

                with at(ISSUED_AT + timedelta(minutes=1)):
                    inspected = client.post(self.inspect_url, payload, format="json")
                    accepted = client.post(self.accept_url, payload, format="json")
                self.assertEqual(inspected.status_code, 200, inspected.content)
                self.assertEqual(
                    inspected.json()["invitation"]["viewer_state"], "matching_account"
                )
                self.assertEqual(accepted.status_code, 200, accepted.content)
                self.assertFalse(accepted.json()["account_created"])
                self.assertTrue(
                    OrganizationMembership.objects.filter(
                        pk=accepted.json()["membership"]["id"],
                        user=account,
                        is_responsable=True,
                    ).exists()
                )

        rejected = self._create(
            name="Unsupported Address Lab", email="récipient@café.example"
        )
        self.assertEqual(rejected.status_code, 400, rejected.content)
        self.assertEqual(rejected.json()["errors"], {"email": "invalid"})

    def test_superuser_cannot_accept_responsable_invitation(self):
        self._create(name="Super Block Lab", email=self.superuser.email)
        token = self._extract_token()
        with at(ISSUED_AT + timedelta(minutes=1)):
            response = self._client(self.superuser).post(
                self.accept_url, {"token": token}, format="json"
            )
        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["code"], "superuser_cannot_be_responsable")

    def test_new_account_requires_each_name_before_acceptance_writes(self):
        created = self._create()
        invitation = InstitutionInvitation.objects.get(
            pk=created.json()["invitation"]["id"]
        )
        audits = AuditLog.objects.filter(organization_id=invitation.organization_id)
        audit_count = audits.count()
        payload = {
            "token": self._extract_token(),
            "first_name": "Given",
            "last_name": "Family",
            "password": VALID_PASSWORD,
            "city": "Brest",
        }
        with at(ISSUED_AT + timedelta(minutes=1)):
            for field in ("first_name", "last_name"):
                for invalid in ({}, {field: None}, {field: ""}, {field: " \t\u3000"}):
                    with self.subTest(field=field, value=invalid):
                        data = payload.copy()
                        del data[field]
                        response = self._client().post(
                            self.accept_url, data | invalid, format="json"
                        )
                        self.assertEqual(response.status_code, 400, response.content)
                        self.assertEqual(response.json()["code"], "invalid_request")
                        self.assertEqual(response.json()["errors"], {field: "required"})

        invitation.refresh_from_db()
        self.assertIsNone(invitation.accepted_at)
        self.assertEqual(invitation.organization.city, "Tokyo")
        self.assertFalse(
            get_user_model().objects.filter(email=invitation.invited_email).exists()
        )
        self.assertFalse(
            OrganizationMembership.objects.filter(
                organization=invitation.organization
            ).exists()
        )
        self.assertEqual(audits.count(), audit_count)

    def test_new_account_automatic_sign_in_replaces_anonymous_session_key(self):
        email = "session-recipient@example.invalid"
        self._create(email=email)
        client = APIClient(enforce_csrf_checks=True)
        anonymous_session = client.session
        old_key = anonymous_session.session_key
        self.assertTrue(old_key)
        self.assertNotIn(SESSION_KEY, anonymous_session)
        self.assertEqual(client.get(self.accept_url).status_code, 200)
        csrf_token = client.cookies[settings.CSRF_COOKIE_NAME].value

        with at(ISSUED_AT + timedelta(minutes=1)):
            accepted = client.post(
                self.accept_url,
                {
                    "token": self._extract_token(),
                    "first_name": "Given",
                    "last_name": "Family",
                    "password": VALID_PASSWORD,
                },
                format="json",
                HTTP_X_CSRFTOKEN=csrf_token,
            )
        self.assertEqual(accepted.status_code, 200, accepted.content)
        self.assertTrue(accepted.json()["account_created"])
        new_key = client.cookies[settings.SESSION_COOKIE_NAME].value
        self.assertTrue(new_key)
        self.assertNotEqual(new_key, old_key)
        self.assertFalse(anonymous_session.exists(old_key))
        user = get_user_model().objects.get(email=email)
        self.assertEqual(client.session[SESSION_KEY], str(user.pk))

    def test_existing_account_with_blank_names_accepts_without_changing_them(self):
        get_user_model().objects.filter(pk=self.org_tech.pk).update(
            first_name="", last_name=""
        )
        self._create(email=self.org_tech.email)
        with at(ISSUED_AT + timedelta(minutes=1)):
            response = self._client(self.org_tech).post(
                self.accept_url,
                {
                    "token": self._extract_token(),
                    "first_name": "Ignored",
                    "last_name": "Also ignored",
                },
                format="json",
            )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(response.json()["account_created"])
        self.org_tech.refresh_from_db()
        self.assertEqual((self.org_tech.first_name, self.org_tech.last_name), ("", ""))

    def test_invitee_can_correct_fields_and_time_zone_locks_after_acceptance(self):
        created = self._create(
            name="Initial Lab Name",
            city="Lyon",
            country="FR",
            time_zone="Europe/Paris",
            email="new-lead@example.invalid",
        )
        token = self._extract_token()
        org_id = created.json()["invitation"]["institution"]["id"]

        # Duplicate name or invalid time zone during acceptance is refused cleanly.
        with at(ISSUED_AT + timedelta(minutes=1)):
            dup = self._client().post(
                self.accept_url,
                {
                    "token": token,
                    "name": self.existing_org.name,
                    "first_name": "Given",
                    "last_name": "Family",
                    "password": VALID_PASSWORD,
                },
                format="json",
            )
            self.assertEqual(dup.status_code, 400)
            self.assertEqual(dup.json()["errors"]["name"], "duplicate")

            bad_tz = self._client().post(
                self.accept_url,
                {
                    "token": token,
                    "time_zone": "Mars/Olympus",
                    "first_name": "Given",
                    "last_name": "Family",
                    "password": VALID_PASSWORD,
                },
                format="json",
            )
            self.assertEqual(bad_tz.status_code, 400)
            self.assertEqual(bad_tz.json()["errors"]["time_zone"], "invalid_time_zone")

        # Valid corrections succeed during acceptance.
        accept_client = self._client()
        with at(ISSUED_AT + timedelta(minutes=2)):
            accepted = accept_client.post(
                self.accept_url,
                {
                    "token": token,
                    "name": "Corrected Ocean Institute",
                    "city": "Kyoto",
                    "country": "jp",
                    "time_zone": "Asia/Tokyo",
                    "first_name": "Yuki",
                    "last_name": "Tanaka",
                    "password": VALID_PASSWORD,
                },
                format="json",
            )
        self.assertEqual(accepted.status_code, 200, accepted.content)
        payload = accepted.json()
        self.assertTrue(payload["account_created"])
        self.assertEqual(
            payload["organization"],
            {
                "id": org_id,
                "name": "Corrected Ocean Institute",
                "city": "Kyoto",
                "country": "JP",
                "time_zone": "Asia/Tokyo",
            },
        )

        # Newly created Responsable is signed in and can access the new institution.
        org = Organization.objects.get(pk=org_id)
        settings_resp = accept_client.get(
            reverse("api_institution_settings"),
            HTTP_X_ORGANIZATION_ID=str(org.pk),
        )
        self.assertEqual(settings_resp.status_code, 200)
        self.assertEqual(settings_resp.json()["time_zone"], "Asia/Tokyo")

        # After acceptance, time_zone is locked everywhere — even with internal flag.
        org.time_zone = "America/New_York"
        with self.assertRaises(ValidationError) as err1:
            org.save()
        self.assertEqual(err1.exception.code, "time_zone_locked")

        with self.assertRaises(ValidationError) as err2:
            org.save(_allow_pending_time_zone_update=True)
        self.assertEqual(err2.exception.code, "time_zone_locked")

        with self.assertRaises(ValidationError) as err3:
            Organization.objects.filter(pk=org.pk).update(time_zone="America/New_York")
        self.assertEqual(err3.exception.code, "time_zone_locked")

        put_tz = accept_client.put(
            reverse("api_institution_settings"),
            {
                "time_zone": "America/New_York",
                "temperature_watch_threshold_c": "0.5",
                "temperature_out_threshold_c": "1.5",
            },
            format="json",
            HTTP_X_ORGANIZATION_ID=str(org.pk),
        )
        self.assertEqual(put_tz.status_code, 400)
        self.assertEqual(put_tz.json()["code"], "time_zone_locked")

        # Admin journal shows creation + invitation + acceptance with full author names
        # and zero leaked emails or tokens.
        journal_resp = accept_client.get(
            f"{reverse('api_account_audit_journal')}?period=all",
            HTTP_X_ORGANIZATION_ID=str(org.pk),
        )
        self.assertEqual(journal_resp.status_code, 200, journal_resp.content)
        journal = journal_resp.json()
        codes = [row["action_code"] for row in journal["results"]]
        self.assertCountEqual(
            codes,
            [
                "institution_created",
                "institution_invitation_created",
                "institution_invitation_accepted",
            ],
        )
        raw_journal = json.dumps(journal)
        self.assertNotIn("new-lead@example.invalid", raw_journal)
        self.assertNotIn(self.holder.email, raw_journal)
        self.assertNotIn(token, raw_journal)
        self.assertIn("Cora Creator", raw_journal)
        self.assertIn("Yuki TANAKA", raw_journal)

    def test_cancel_empty_preserves_audits_and_frees_name_and_refuses_non_empty_or_accepted(
        self,
    ):
        # 1) Cancel empty pending institution (even after journal projections exist).
        created = self._create(name="Temporary Mistake Lab")
        inv_id = created.json()["invitation"]["id"]
        org_id = created.json()["invitation"]["institution"]["id"]
        ensure_journal_projections(organization_id=org_id, actor=self.superuser)

        cancel_url = reverse("api_institution_invitation_cancel", args=[inv_id])
        cancelled = self._client(self.holder).post(cancel_url, {}, format="json")
        self.assertEqual(cancelled.status_code, 200, cancelled.content)
        self.assertEqual(cancelled.json()["invitation"]["status"], "cancelled")
        self.assertIsNone(cancelled.json()["invitation"]["institution"])
        self.assertFalse(Organization.objects.filter(pk=org_id).exists())

        # Historical audits preserved (detached with organization=None) plus cancel audit.
        preserved_events = set(
            AuditLog.objects.filter(organization__isnull=True).values_list(
                "metadata__event", flat=True
            )
        )
        self.assertTrue(
            {
                "institution_created",
                "institution_invitation_created",
                "institution_invitation_cancelled",
            }
            <= preserved_events
        )

        # Second cancel is refused with 409 invitation_not_pending.
        again = self._client(self.holder).post(cancel_url, {}, format="json")
        self.assertEqual(again.status_code, 409)
        self.assertEqual(again.json()["code"], "invitation_not_pending")

        # Freed name can immediately be used again.
        recreated = self._create(name="Temporary Mistake Lab")
        self.assertEqual(recreated.status_code, 201)

        # 2) Cancel refused when institution is no longer empty (multiple domain objects).
        species = Species.objects.create(scientific_name="Aurelia test")
        for label, populate in (
            (
                "thermal_zone",
                lambda o: ThermalZone.objects.create(
                    organization=o,
                    name="Cabinet 1",
                    zone_type=ThermalZone.ZoneType.CABINET,
                ),
            ),
            (
                "membership",
                lambda o: OrganizationMembership.objects.create(
                    user=self.org_viewer,
                    organization=o,
                    role=OrganizationMembership.Role.VIEWER,
                ),
            ),
            (
                "species",
                lambda o: InstitutionSpecies.objects.create(
                    organization=o, species=species, scientific_name="Aurelia test"
                ),
            ),
            (
                "location_block",
                lambda o: LocationBlock.objects.create(
                    organization=o, name=f"Block {o.pk}"
                ),
            ),
            (
                "box",
                lambda o: Box.objects.create(
                    organization=o,
                    strain=Strain.objects.create(
                        organization=o, species=species, code=f"STR-{o.pk}"
                    ),
                    global_code=f"BOX-{o.pk}.001",
                    box_number="001",
                ),
            ),
        ):
            with self.subTest(blocker=label):
                resp = self._create(name=f"Non Empty {label}")
                inv_pk = resp.json()["invitation"]["id"]
                org_obj = Organization.objects.get(
                    pk=resp.json()["invitation"]["institution"]["id"]
                )
                populate(org_obj)
                refused = self._client(self.holder).post(
                    reverse("api_institution_invitation_cancel", args=[inv_pk]),
                    {},
                    format="json",
                )
                self.assertEqual(refused.status_code, 409)
                self.assertEqual(refused.json()["code"], "institution_not_empty")
                self.assertTrue(Organization.objects.filter(pk=org_obj.pk).exists())

        # 3) Cancel refused after acceptance.
        acc_resp = self._create(name="Accepted Lab", email=self.org_admin.email)
        acc_inv_id = acc_resp.json()["invitation"]["id"]
        acc_token = self._extract_token()
        with at(ISSUED_AT + timedelta(minutes=1)):
            self.assertEqual(
                self._client(self.org_admin)
                .post(self.accept_url, {"token": acc_token}, format="json")
                .status_code,
                200,
            )
        cancel_after = self._client(self.holder).post(
            reverse("api_institution_invitation_cancel", args=[acc_inv_id]),
            {},
            format="json",
        )
        self.assertEqual(cancel_after.status_code, 409)
        self.assertEqual(cancel_after.json()["code"], "invitation_already_accepted")

    def test_pending_institution_excluded_from_donation_destinations_until_accepted(
        self,
    ):
        created = self._create(
            name="Pending Donation Target",
            email=self.org_tech.email,
        )
        self.assertEqual(created.status_code, 201)
        token = self._extract_token()
        pending_org = Organization.objects.get(
            pk=created.json()["invitation"]["institution"]["id"]
        )

        admin_client = self._client(self.org_admin)
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.existing_org.pk)}
        dest_url = reverse("api_box_donation_destinations")
        preflight_url = reverse("api_box_donation_preflight")

        # Not offered in destination list while pending.
        before_list = admin_client.get(dest_url, **headers).json()["results"]
        self.assertNotIn(
            str(pending_org.portable_id),
            [row["institution_id"] for row in before_list],
        )

        # Direct preflight with the pending institution's portable_id is refused.
        preflight_refused = admin_client.post(
            preflight_url,
            {
                "source_box_id": 1,
                "destination_institution_id": str(pending_org.portable_id),
            },
            format="json",
            **headers,
        )
        self.assertEqual(preflight_refused.status_code, 404)
        self.assertEqual(preflight_refused.json()["code"], "destination_not_found")

        # After acceptance, the institution appears as a donation destination.
        with at(ISSUED_AT + timedelta(minutes=5)):
            self.assertEqual(
                self._client(self.org_tech)
                .post(self.accept_url, {"token": token}, format="json")
                .status_code,
                200,
            )
        after_list = admin_client.get(dest_url, **headers).json()["results"]
        self.assertIn(
            str(pending_org.portable_id),
            [row["institution_id"] for row in after_list],
        )

    def test_public_posts_require_csrf_even_for_anonymous_requests(self):
        created = self._create()
        token = self._extract_token()
        client = APIClient(enforce_csrf_checks=True)
        with at(ISSUED_AT + timedelta(minutes=1)):
            for url, payload in (
                (self.inspect_url, {"token": token}),
                (
                    self.accept_url,
                    {
                        "token": token,
                        "first_name": "Given",
                        "last_name": "Family",
                        "password": VALID_PASSWORD,
                    },
                ),
            ):
                with self.subTest(url=url):
                    self.assertEqual(client.get(url).status_code, 200)
                    self.assertIn("csrftoken", client.cookies)
                    response = client.post(url, payload, format="json")
                    self.assertEqual(response.status_code, 403, response.content)

        invitation = InstitutionInvitation.objects.get(
            pk=created.json()["invitation"]["id"]
        )
        self.assertIsNone(invitation.accepted_at)

    @override_settings(
        AUTH_INSTITUTION_INVITATION_IP_MAX_REQUESTS=3,
        AUTH_INSTITUTION_INVITATION_IP_WINDOW_SECONDS=900,
        AUTH_INSTITUTION_INVITATION_IP_BLOCK_SECONDS=900,
    )
    def test_public_inspect_and_accept_are_rate_limited_by_ip(self):
        client = self._client()
        for _attempt in range(2):
            r = client.post(
                self.inspect_url,
                {"token": "bad-token"},
                format="json",
                REMOTE_ADDR="198.51.100.42",
            )
            self.assertEqual(r.status_code, 404)
        blocked = client.post(
            self.inspect_url,
            {"token": "bad-token"},
            format="json",
            REMOTE_ADDR="198.51.100.42",
        )
        self.assertEqual(blocked.status_code, 429)
        self.assertIn("Retry-After", blocked)

        blocked_accept = client.post(
            self.accept_url,
            {"token": "bad-token", "password": VALID_PASSWORD},
            format="json",
            REMOTE_ADDR="198.51.100.42",
        )
        self.assertEqual(blocked_accept.status_code, 429)


class InstitutionInvitationMigrationTests(TransactionTestCase):
    def test_forward_reverse_when_empty_and_guarded_rollback_when_populated(self):
        before = ("accounts", "0016_userprofilephoto")
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        before_targets = historical_targets(executor.loader, {"accounts"}, [before])
        try:
            executor.migrate(before_targets)
            MigrationExecutor(connection).migrate(latest)

            # Empty tables reverse cleanly.
            MigrationExecutor(connection).migrate(before_targets)
            MigrationExecutor(connection).migrate(latest)

            # Populated privilege table blocks rollback.
            user = get_user_model().objects.create_user(
                username="mig-user", email="mig-user@example.invalid"
            )
            InstitutionCreatorPrivilege.objects.create(
                user=user, is_active=True, granted_at=ISSUED_AT
            )
            with self.assertRaises(IrreversibleError):
                MigrationExecutor(connection).migrate(before_targets)
            InstitutionCreatorPrivilege.objects.all().delete()

            # Populated invitation table blocks rollback.
            org = Organization.objects.create(name="Mig Lab")
            InstitutionInvitation.objects.create(
                organization=org,
                invited_email="mig-resp@example.invalid",
                generation=1,
                issued_at=ISSUED_AT,
                expires_at=ISSUED_AT + timedelta(days=7),
            )
            with self.assertRaises(IrreversibleError):
                MigrationExecutor(connection).migrate(before_targets)

            # Clearing rows allows rollback cleanly again.
            InstitutionInvitation.objects.all().delete()
            MigrationExecutor(connection).migrate(before_targets)
        finally:
            MigrationExecutor(connection).migrate(latest)
