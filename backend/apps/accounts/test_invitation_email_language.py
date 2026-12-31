"""Inviter-chosen invitation email language (FR, EN, JA) on create, resend and list."""

import logging
from datetime import timedelta
from unittest.mock import patch

from django.core import mail
from django.db import connection
from django.test import SimpleTestCase, TransactionTestCase
from django.urls import reverse

from apps.audit.models import AuditLog
from config.migration_test_utils import MigrationExecutor

from .models import AccountInvitation, OrganizationMembership, UserPreference
from .password_emails import invitation_email
from .test_invitations import ISSUED_AT, InvitationTestCase, at
from .tokens import invitation_token_generator

AFTER_EXPIRY = ISSUED_AT + timedelta(hours=25)
EXPECTED = {
    "fr": (
        "Invitation Polypbase",
        ("Un compte Polypbase a été créé pour vous.", "valable 24 heures"),
    ),
    "en": (
        "Invitation Polypbase",
        ("A Polypbase account has been created for you.", "valid for 24 hours"),
    ),
    "ja": (
        "Polypbaseへの招待",
        ("Polypbaseのアカウントが作成されました。", "有効期限は24時間"),
    ),
}
INVALID_LANGUAGES = ("de", "", "FR", "fr-fr", 5, ["fr"])


class _CapturedLogs(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.messages = []

    def emit(self, record):
        self.messages.append(record.getMessage())


class InvitationEmailLanguageTestCase(InvitationTestCase):
    def invite_with(self, email, payload_extra, organization=None, moment=ISSUED_AT):
        organization = organization or self.paris
        payload = {
            "email": email,
            "first_name": "A",
            "last_name": "Test",
            "role": "viewer",
            "organization_id": organization.pk,
        }
        payload.update(payload_extra)
        with at(moment):
            return self.client.post(
                self.members_url,
                data=payload,
                content_type="application/json",
                **self._header(organization),
            )

    def resend_with(
        self, membership_id, payload, moment=AFTER_EXPIRY, organization=None
    ):
        with at(moment):
            return self.client.post(
                reverse("api_account_invitation_resend", args=[membership_id]),
                data=payload,
                content_type="application/json",
                **self._header(organization or self.paris),
            )

    def assert_email_language(self, message, language):
        subject, sentences = EXPECTED[language]
        self.assertEqual(message.subject, subject)
        for sentence in sentences:
            self.assertIn(sentence, message.body)
        uid, token = self.link_parts(message)
        self.assertEqual(message.body.count(f"/reset-password/{uid}/{token}"), 1)
        for other, (_subject, other_sentences) in EXPECTED.items():
            if other != language:
                self.assertNotIn(other_sentences[0], message.body)

    def stored_language(self, email):
        return AccountInvitation.objects.get(
            membership__user__email=email
        ).email_language


class InvitationCreateLanguageTests(InvitationEmailLanguageTestCase):
    def test_each_language_is_stored_sent_and_listed(self):
        self.login(self.admin)
        for language in ("fr", "en", "ja"):
            with self.subTest(language=language):
                email = f"invite-{language}@example.org"
                mail.outbox = []

                response = self.invite_with(email, {"email_language": language})

                self.assertEqual(response.status_code, 201)
                self.assertEqual(
                    response.json()["invitation"]["email_language"], language
                )
                self.assertEqual(self.stored_language(email), language)
                self.assertEqual(len(mail.outbox), 1)
                self.assertEqual(mail.outbox[0].to, [email])
                self.assert_email_language(mail.outbox[0], language)
        listed = {
            row["email"]: row["email_language"]
            for row in self.invitations().json()["invitations"]
        }
        self.assertEqual(
            listed,
            {
                "invite-fr@example.org": "fr",
                "invite-en@example.org": "en",
                "invite-ja@example.org": "ja",
            },
        )

    def test_missing_or_null_language_keeps_english(self):
        self.login(self.admin)
        for email, extra in (
            ("missing@example.org", {}),
            ("null@example.org", {"email_language": None}),
        ):
            with self.subTest(email=email):
                mail.outbox = []
                response = self.invite_with(email, extra)

                self.assertEqual(response.status_code, 201)
                self.assertEqual(response.json()["invitation"]["email_language"], "en")
                self.assertEqual(self.stored_language(email), "en")
                self.assert_email_language(mail.outbox[0], "en")

    def test_invalid_language_is_refused_before_any_write(self):
        self.login(self.admin)
        for value in INVALID_LANGUAGES:
            with self.subTest(value=value):
                mail.outbox = []
                response = self.invite_with(
                    "invalid@example.org", {"email_language": value}
                )

                self.assertEqual(response.status_code, 400)
                self.assertIn("email_language", response.json())
                self.assertFalse(
                    self.user_model.objects.filter(email="invalid@example.org").exists()
                )
                self.assertEqual(mail.outbox, [])
        self.assertFalse(AccountInvitation.objects.exists())
        self.assertFalse(
            AuditLog.objects.filter(description="Member access created").exists()
        )

    def test_send_failure_rolls_back_the_chosen_language(self):
        self.login(self.admin)

        with patch(
            "apps.accounts.api_views.send_password_email", side_effect=OSError("smtp")
        ):
            response = self.invite_with("fails@example.org", {"email_language": "ja"})

        self.assertEqual(response.status_code, 503)
        self.assertFalse(AccountInvitation.objects.exists())
        self.assertFalse(
            self.user_model.objects.filter(email="fails@example.org").exists()
        )

    def test_language_does_not_set_the_invitee_interface_preference(self):
        self.login(self.admin)
        default = UserPreference._meta.get_field("interface_language").default
        admin_preference, _created = UserPreference.objects.get_or_create(
            user=self.admin, defaults={"interface_language": "en"}
        )

        for language in ("ja", "en"):
            with self.subTest(language=language):
                email = f"pref-{language}@example.org"
                self.assertEqual(
                    self.invite_with(email, {"email_language": language}).status_code,
                    201,
                )
                preference = UserPreference.objects.get(user__email=email)
                self.assertEqual(preference.interface_language, default)
        admin_preference.refresh_from_db()
        self.assertEqual(admin_preference.interface_language, "en")

    def test_roles_without_member_management_cannot_invite_with_a_language(self):
        for user in (self.tech, self.viewer):
            with self.subTest(user=user.username):
                self.login(user)
                response = self.invite_with(
                    "nope@example.org", {"email_language": "fr"}
                )
                self.assertEqual(response.status_code, 403)
        self.client.logout()
        self.assertIn(
            self.invite_with("nope@example.org", {"email_language": "fr"}).status_code,
            (401, 403),
        )
        self.assertFalse(AccountInvitation.objects.exists())
        self.assertEqual(mail.outbox, [])


class InvitationResendLanguageTests(InvitationEmailLanguageTestCase):
    def test_resend_with_each_language_replaces_the_stored_one(self):
        self.login(self.admin)
        for language in ("fr", "en", "ja"):
            with self.subTest(language=language):
                email = f"resend-{language}@example.org"
                initial = "ja" if language != "ja" else "fr"
                created = self.invite_with(email, {"email_language": initial})
                mail.outbox = []

                response = self.resend_with(
                    created.json()["membership_id"], {"email_language": language}
                )

                self.assertEqual(response.status_code, 200)
                self.assertEqual(
                    response.json()["invitation"]["email_language"], language
                )
                self.assertEqual(self.stored_language(email), language)
                self.assertEqual(len(mail.outbox), 1)
                self.assert_email_language(mail.outbox[0], language)

    def test_resend_without_language_keeps_the_stored_one(self):
        self.login(self.admin)
        created = self.invite_with("keep@example.org", {"email_language": "ja"})
        for payload in ({}, {"email_language": None}):
            with self.subTest(payload=payload):
                mail.outbox = []
                self.assertEqual(created.status_code, 201)
                # Each resend starts a new 24-hour period; resend after it ends.
                moment = AFTER_EXPIRY + timedelta(hours=25 * len(payload))

                response = self.resend_with(
                    created.json()["membership_id"], payload, moment=moment
                )

                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json()["invitation"]["email_language"], "ja")
                self.assertEqual(self.stored_language("keep@example.org"), "ja")
                self.assert_email_language(mail.outbox[0], "ja")

    def test_invalid_language_on_resend_changes_nothing(self):
        self.login(self.admin)
        created = self.invite_with("bad-resend@example.org", {"email_language": "fr"})
        invitation = AccountInvitation.objects.get(
            membership_id=created.json()["membership_id"]
        )
        for value in INVALID_LANGUAGES:
            with self.subTest(value=value):
                mail.outbox = []
                response = self.resend_with(
                    invitation.membership_id, {"email_language": value}
                )

                self.assertEqual(response.status_code, 400)
                self.assertIn("email_language", response.json())
                self.assertEqual(mail.outbox, [])
        stored = AccountInvitation.objects.get(pk=invitation.pk)
        self.assertEqual(stored.email_language, "fr")
        self.assertEqual(stored.generation, invitation.generation)
        self.assertFalse(
            AuditLog.objects.filter(description="Member invitation resent").exists()
        )

    def test_refused_resend_does_not_store_the_new_language(self):
        self.login(self.admin)
        created = self.invite_with("still-valid@example.org", {"email_language": "fr"})

        response = self.resend_with(
            created.json()["membership_id"],
            {"email_language": "ja"},
            moment=ISSUED_AT + timedelta(hours=1),
        )

        self.assertEqual(response.status_code, 409)
        self.assertEqual(self.stored_language("still-valid@example.org"), "fr")

    def test_send_failure_on_resend_rolls_back_the_new_language(self):
        self.login(self.admin)
        created = self.invite_with("smtp@example.org", {"email_language": "fr"})
        before = AccountInvitation.objects.get(
            membership__user__email="smtp@example.org"
        )

        with patch(
            "apps.accounts.api_views.send_password_email", side_effect=OSError("smtp")
        ):
            response = self.resend_with(
                created.json()["membership_id"], {"email_language": "ja"}
            )

        self.assertEqual(response.status_code, 503)
        after = AccountInvitation.objects.get(pk=before.pk)
        self.assertEqual(after.email_language, "fr")
        self.assertEqual(after.generation, before.generation)
        self.assertEqual(after.issued_at, before.issued_at)
        self.assertFalse(
            AuditLog.objects.filter(description="Member invitation resent").exists()
        )

    def test_legacy_invitation_is_listed_and_resent_in_english_by_default(self):
        membership = self.make_legacy_invitation()
        self.login(self.admin)

        listed = self.invitations().json()["invitations"][0]
        response = self.resend_with(membership.id, {}, moment=ISSUED_AT)

        self.assertEqual(listed["email_language"], "en")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(AccountInvitation.objects.get().email_language, "en")
        self.assert_email_language(mail.outbox[-1], "en")

    def test_legacy_invitation_can_be_resent_in_a_chosen_language(self):
        membership = self.make_legacy_invitation()
        self.login(self.admin)

        response = self.resend_with(
            membership.id, {"email_language": "fr"}, moment=ISSUED_AT
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(AccountInvitation.objects.get().email_language, "fr")
        self.assert_email_language(mail.outbox[-1], "fr")

    def test_resend_language_does_not_touch_the_invitee_preference(self):
        self.login(self.admin)
        created = self.invite_with("pref-resend@example.org", {})
        preference = UserPreference.objects.get(user__email="pref-resend@example.org")
        preference.interface_language = "en"
        preference.save(update_fields=["interface_language"])

        response = self.resend_with(
            created.json()["membership_id"], {"email_language": "ja"}
        )

        self.assertEqual(response.status_code, 200)
        preference.refresh_from_db()
        self.assertEqual(preference.interface_language, "en")

    def test_roles_without_member_management_cannot_resend_with_a_language(self):
        membership = self.make_legacy_invitation()
        for user in (self.tech, self.viewer):
            with self.subTest(user=user.username):
                self.login(user)
                self.assertEqual(
                    self.resend_with(
                        membership.id, {"email_language": "ja"}
                    ).status_code,
                    403,
                )
        self.assertFalse(AccountInvitation.objects.exists())
        self.assertEqual(mail.outbox, [])

    def test_admin_resend_of_an_admin_invitation_with_a_language_needs_a_responsable(
        self,
    ):
        membership = self.make_legacy_invitation("admin-legacy", role="admin")
        self.login(self.admin)

        refused = self.resend_with(membership.id, {"email_language": "ja"})

        self.assertEqual(refused.status_code, 403)
        self.assertFalse(AccountInvitation.objects.exists())
        self.login(self.responsable)
        self.assertEqual(
            self.resend_with(membership.id, {"email_language": "ja"}).status_code, 200
        )
        self.assertEqual(AccountInvitation.objects.get().email_language, "ja")

    def test_language_cannot_be_changed_on_another_institution_invitation(self):
        self.login(self.partner_admin)
        created = self.invite_with(
            "partner-invite@example.org",
            {"email_language": "fr"},
            organization=self.partner,
        )
        self.assertEqual(created.status_code, 201)
        partner_membership_id = created.json()["membership_id"]
        self.login(self.admin)
        mail.outbox = []

        foreign = self.resend_with(partner_membership_id, {"email_language": "ja"})
        spoofed = self.resend_with(
            partner_membership_id, {"email_language": "ja"}, organization=self.partner
        )

        self.assertEqual(foreign.status_code, 404)
        self.assertEqual(spoofed.status_code, 403)
        self.assertEqual(self.stored_language("partner-invite@example.org"), "fr")
        self.assertEqual(mail.outbox, [])
        self.assertNotIn(
            "partner-invite@example.org",
            [row["email"] for row in self.invitations().json()["invitations"]],
        )

    def test_logs_never_carry_the_address_or_the_link(self):
        handler = _CapturedLogs()
        root = logging.getLogger()
        previous_level = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        self.addCleanup(root.setLevel, previous_level)
        self.addCleanup(root.removeHandler, handler)
        self.login(self.admin)

        created = self.invite_with("quiet@example.org", {"email_language": "ja"})
        first_uid, first_token = self.link_parts()
        resent = self.resend_with(
            created.json()["membership_id"], {"email_language": "fr"}
        )
        second_uid, second_token = self.link_parts()

        self.assertEqual((created.status_code, resent.status_code), (201, 200))
        logged = "\n".join(handler.messages)
        for secret in (
            "quiet@example.org",
            first_token,
            second_token,
            "reset-password",
        ):
            self.assertNotIn(secret, logged)
        self.assertNotIn(f"/{first_uid}/", logged)
        self.assertNotIn(f"/{second_uid}/", logged)


class InvitationEmailTextTests(SimpleTestCase):
    def test_every_language_states_the_same_facts_with_the_link(self):
        link = "https://polypbase.example/reset-password/uid/invitation-token"
        for language, (subject, sentences) in EXPECTED.items():
            with self.subTest(language=language):
                actual_subject, body = invitation_email(language, link)
                self.assertEqual(actual_subject, subject)
                self.assertEqual(body.count(link), 1)
                for sentence in sentences:
                    self.assertIn(sentence, body)

    def test_unknown_stored_language_falls_back_to_english(self):
        self.assertEqual(
            invitation_email("de", "https://x.example/l"),
            invitation_email("en", "https://x.example/l"),
        )


class InvitationEmailLanguageMigrationTests(TransactionTestCase):
    def test_migration_0015_defaults_existing_rows_to_english_and_reverses(self):
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        old_target = [("accounts", "0014_userpreference_locations_grouping")]
        new_target = [("accounts", "0015_accountinvitation_email_language")]

        executor.migrate(old_target)
        old_apps = executor.loader.project_state(old_target).apps
        user = old_apps.get_model("auth", "User").objects.create(
            username="migration-invitee",
            email="migration-invitee@example.test",
            password="!",
        )
        organization = old_apps.get_model(
            "organizations", "Organization"
        ).objects.create(name="Migration Lab", slug="migration-lab")
        membership = old_apps.get_model(
            "accounts", "OrganizationMembership"
        ).objects.create(user=user, organization=organization, role="viewer")
        invitation = old_apps.get_model("accounts", "AccountInvitation").objects.create(
            membership=membership,
            generation=3,
            issued_at=ISSUED_AT,
            expires_at=ISSUED_AT + timedelta(hours=24),
        )
        invitation.membership = membership
        invitation.membership.user = user
        pre_migration_token = invitation_token_generator.make_token(invitation)
        old_worker_user = old_apps.get_model("auth", "User").objects.create(
            username="old-worker-invitee", email="old-worker@example.test", password="!"
        )
        old_worker_membership = old_apps.get_model(
            "accounts", "OrganizationMembership"
        ).objects.create(user=old_worker_user, organization=organization, role="viewer")

        executor = MigrationExecutor(connection)
        executor.migrate(new_target)
        new_model = executor.loader.project_state(new_target).apps.get_model(
            "accounts", "AccountInvitation"
        )
        migrated = new_model.objects.select_related("membership__user").get(
            pk=invitation.pk
        )
        self.assertEqual(migrated.email_language, "en")
        self.assertEqual(migrated.generation, 3)
        self.assertTrue(
            invitation_token_generator.check_token(
                migrated, pre_migration_token, now=ISSUED_AT
            )
        )
        with connection.cursor() as cursor:
            cursor.execute(
                "INSERT INTO accounts_accountinvitation "
                "(membership_id, generation, issued_at, expires_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s)",
                [
                    old_worker_membership.pk,
                    1,
                    ISSUED_AT,
                    ISSUED_AT + timedelta(hours=24),
                    ISSUED_AT,
                ],
            )
        self.assertEqual(
            new_model.objects.get(
                membership_id=old_worker_membership.pk
            ).email_language,
            "en",
        )
        migrated.email_language = "ja"
        migrated.save(update_fields=["email_language"])

        executor = MigrationExecutor(connection)
        executor.migrate(old_target)
        reversed_model = executor.loader.project_state(old_target).apps.get_model(
            "accounts", "AccountInvitation"
        )
        restored = reversed_model.objects.get(pk=invitation.pk)
        self.assertEqual(restored.generation, 3)
        self.assertEqual(restored.issued_at, ISSUED_AT)

        executor = MigrationExecutor(connection)
        executor.migrate(new_target)
        forward_model = executor.loader.project_state(new_target).apps.get_model(
            "accounts", "AccountInvitation"
        )
        self.assertEqual(
            forward_model.objects.get(pk=invitation.pk).email_language, "en"
        )
        self.assertTrue(
            OrganizationMembership.objects.filter(pk=membership.pk).exists()
        )
