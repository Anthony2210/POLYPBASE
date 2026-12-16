from datetime import timedelta
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group, Permission
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone

from apps.accounts import prodcopy_server
from apps.accounts.management.commands import (
    anonymize_prod_copy,
    prodcopy_local_accounts,
)
from apps.accounts.models import OrganizationMembership
from apps.organizations.models import Organization

User = get_user_model()
Role = OrganizationMembership.Role


class ProdCopyLocalAccountsTests(TestCase):
    def setUp(self):
        profile = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(
            patch.object(prodcopy_server.Path, "home", return_value=profile)
        )
        self.file = profile / ".polypbase" / "prodcopy-accounts.env"
        self.file.parent.mkdir()
        self.db = {"NAME": "polypbase_prodcopy", "HOST": "127.0.0.1"}
        self.config = SimpleNamespace(DATABASES={"default": self.db}, DEBUG=True)
        for module in (prodcopy_local_accounts, prodcopy_server):
            self.enterContext(patch.object(module, "settings", self.config))
        self.server = self.enterContext(patch.object(prodcopy_server, "connection"))
        self.server.vendor = "postgresql"
        self.proof = self.enterContext(
            patch.object(prodcopy_local_accounts, "require_local_prodcopy_server")
        )
        self.institution = Organization.objects.create(name="Synthetic institution A")
        self.other = Organization.objects.create(name="Synthetic institution B")
        self.values = {
            "INSTITUTION_ID": str(self.institution.pk),
            "VIEWER_USERNAME": "prodcopy-viewer",
            "VIEWER_PASSWORD": "synthetic viewer = # fixture",
            "LAB_TECHNICIAN_USERNAME": "prodcopy-tech",
            "LAB_TECHNICIAN_PASSWORD": "synthetic technician fixture",
            "ADMIN_USERNAME": "prodcopy-admin",
            "ADMIN_PASSWORD": "synthetic admin fixture",
        }
        self.stdout = StringIO()
        self.stderr = StringIO()

    def write_config(self, extra=""):
        text = "".join(f"{key}={value}\n" for key, value in self.values.items())
        self.file.write_text(text + extra, encoding="utf-8-sig")

    def run_command(self):
        call_command("prodcopy_local_accounts", stdout=self.stdout, stderr=self.stderr)

    def assert_passwords_hidden(self, extra=""):
        output = self.stdout.getvalue() + self.stderr.getvalue() + extra
        for key, value in self.values.items():
            if key.endswith("_PASSWORD") and value:
                self.assertNotIn(value, output)

    def test_creates_three_scoped_login_accounts_and_is_idempotent(self):
        self.write_config()
        self.run_command()
        ids = dict(User.objects.values_list("username", "pk"))
        self.run_command()
        self.assertEqual(User.objects.count(), 3)
        self.assertEqual(dict(User.objects.values_list("username", "pk")), ids)
        self.assertEqual(OrganizationMembership.objects.count(), 3)
        self.assertEqual(self.proof.call_count, 2)
        self.proof.assert_called_with(expected_database="polypbase_prodcopy")
        for key, role in (
            ("VIEWER", Role.VIEWER),
            ("LAB_TECHNICIAN", Role.LAB_TECHNICIAN),
            ("ADMIN", Role.ADMIN),
        ):
            username = self.values[f"{key}_USERNAME"]
            user = User.objects.get(username=username)
            self.assertTrue(user.check_password(self.values[f"{key}_PASSWORD"]))
            self.assertTrue(user.is_active)
            self.assertFalse(user.is_staff or user.is_superuser)
            self.assertTrue(user.first_name and user.last_name)
            self.assertEqual(user.email, f"{username}@example.invalid")
            membership = user.organizationmembership_set.get()
            self.assertEqual(membership.organization, self.institution)
            self.assertEqual(membership.role, role)
            self.assertTrue(membership.is_active)
            self.assertFalse(membership.is_responsable)
        self.assert_passwords_hidden()

    def test_can_sign_in_with_the_synthetic_email_and_configured_password(self):
        self.write_config()
        self.run_command()
        response = self.client.post(
            reverse("api_session_login"),
            data={
                "email": "prodcopy-viewer@example.invalid",
                "password": self.values["VIEWER_PASSWORD"],
            },
        )
        self.assertEqual(response.status_code, 200)
        user = User.objects.get(username="prodcopy-viewer")
        self.assertEqual(int(self.client.session["_auth_user_id"]), user.pk)

    def test_repairs_access_and_resets_password_without_touching_other_users(self):
        self.write_config()
        self.run_command()
        user = User.objects.get(username="prodcopy-viewer")
        user.is_active = False
        user.is_staff = user.is_superuser = True
        user.save()
        user.groups.add(Group.objects.create(name="Synthetic group"))
        user.user_permissions.add(Permission.objects.first())
        membership = user.organizationmembership_set.get()
        membership.role = Role.ADMIN
        membership.is_responsable = True
        membership.is_active = False
        membership.ends_on = timezone.localdate() - timedelta(days=1)
        membership.save()
        OrganizationMembership.objects.create(user=user, organization=self.other)
        unrelated = User.objects.create_user(
            username="synthetic-other", email="synthetic-other@example.invalid"
        )
        old_password = self.values["VIEWER_PASSWORD"]
        self.values["VIEWER_PASSWORD"] = "synthetic reset fixture"
        self.write_config()

        self.run_command()
        user.refresh_from_db()
        self.assertFalse(user.check_password(old_password))
        self.assertTrue(user.check_password(self.values["VIEWER_PASSWORD"]))
        self.assertTrue(user.is_active)
        self.assertFalse(user.is_staff or user.is_superuser)
        self.assertFalse(user.groups.exists() or user.user_permissions.exists())
        membership.refresh_from_db()
        self.assertEqual(user.organizationmembership_set.get(), membership)
        self.assertEqual(membership.role, Role.VIEWER)
        self.assertTrue(membership.is_active)
        self.assertFalse(membership.is_responsable)
        self.assertIsNone(membership.ends_on)
        self.assertTrue(
            User.objects.filter(pk=unrelated.pk, username=unrelated.username).exists()
        )
        self.assert_passwords_hidden()

    def test_can_recreate_after_a_standalone_anonymization(self):
        self.write_config()
        self.run_command()
        original_ids = list(User.objects.values_list("pk", flat=True))
        with patch.object(anonymize_prod_copy, "settings", self.config):
            call_command("anonymize_prod_copy", stdout=StringIO())
        self.assertFalse(User.objects.filter(username__startswith="prodcopy-").exists())
        self.run_command()
        self.run_command()
        self.assertEqual(
            User.objects.filter(username__startswith="prodcopy-").count(), 3
        )
        for user in User.objects.filter(pk__in=original_ids):
            self.assertFalse(user.has_usable_password())

    def test_refuses_wrong_configured_database_even_with_matching_suffix(self):
        self.db["NAME"] = "other_prodcopy"
        with self.assertRaisesMessage(
            CommandError, "POSTGRES_DB must be polypbase_prodcopy"
        ):
            self.run_command()
        self.proof.assert_not_called()

    def test_refuses_production_settings_even_with_local_copy_name_and_host(self):
        self.config.DEBUG = False
        with self.assertRaisesMessage(CommandError, "DEBUG must be enabled"):
            self.run_command()
        self.proof.assert_not_called()

    def test_refuses_non_loopback_host(self):
        self.db["HOST"] = "remote.example.invalid"
        with self.assertRaisesMessage(CommandError, "database host"):
            self.run_command()
        self.proof.assert_not_called()

    def test_refuses_non_postgres_connection(self):
        self.server.vendor = "sqlite"
        with self.assertRaisesMessage(CommandError, "only exists on PostgreSQL"):
            self.run_command()
        self.proof.assert_not_called()

    def test_refuses_when_the_full_server_proof_fails(self):
        self.write_config()
        self.proof.side_effect = CommandError("Synthetic server proof refusal")
        with self.assertRaisesMessage(CommandError, "Synthetic server proof refusal"):
            self.run_command()
        self.assertFalse(User.objects.exists())

    def test_refuses_when_the_connected_database_name_differs(self):
        self.write_config()
        cursor = self.server.cursor.return_value.__enter__.return_value
        cursor.fetchone.return_value = ("other_prodcopy",)
        self.proof.side_effect = prodcopy_server.require_local_prodcopy_server
        with self.assertRaisesMessage(
            CommandError, "connected database is not polypbase_prodcopy"
        ):
            self.run_command()
        cursor.execute.assert_called_once_with("SELECT current_database()", ())
        self.assertFalse(User.objects.exists())

    def test_refuses_production_server_signature_even_with_debug_and_copy_name(self):
        self.write_config()
        cursor = self.server.cursor.return_value.__enter__.return_value
        cursor.fetchone.side_effect = [("polypbase_prodcopy",), (1,)]
        self.proof.side_effect = prodcopy_server.require_local_prodcopy_server
        with self.assertRaisesMessage(CommandError, "a sign of the production cluster"):
            self.run_command()
        self.assertFalse(User.objects.exists())

    def test_missing_file_explains_where_and_how_to_create_it(self):
        with self.assertRaises(CommandError) as error:
            self.run_command()
        message = str(error.exception)
        self.assertIn(str(self.file), message)
        self.assertIn("docs/operations/local-prod-copy.md", message)
        for key in self.values:
            self.assertIn(f"{key}=", message)
        self.assert_passwords_hidden(message)
        self.proof.assert_not_called()

    def test_malformed_or_duplicate_entry_does_not_echo_passwords(self):
        self.write_config(extra=f"VIEWER_PASSWORD={self.values['VIEWER_PASSWORD']}\n")
        with self.assertRaisesMessage(CommandError, "at line 8") as error:
            self.run_command()
        self.assert_passwords_hidden(str(error.exception))
        self.proof.assert_not_called()

    def test_rejects_missing_password_and_duplicate_usernames(self):
        first_password = self.values.pop("VIEWER_PASSWORD")
        self.write_config()
        with self.assertRaisesMessage(
            CommandError, "Set a non-empty value for VIEWER_PASSWORD"
        ):
            self.run_command()
        self.values["VIEWER_PASSWORD"] = first_password
        self.values["VIEWER_USERNAME"] = self.values["ADMIN_USERNAME"]
        self.write_config()
        with self.assertRaisesMessage(CommandError, "usernames must be distinct"):
            self.run_command()
        self.proof.assert_not_called()

    def test_rejects_non_utf8_file(self):
        self.file.write_bytes(b"\xff")
        with self.assertRaisesMessage(
            CommandError, "Cannot read the prod-copy accounts file as UTF-8"
        ):
            self.run_command()
        self.proof.assert_not_called()

    def test_rejects_invalid_institution_id_and_unreserved_username(self):
        self.values["INSTITUTION_ID"] = "0"
        self.write_config()
        with self.assertRaisesMessage(CommandError, "must be a positive numeric ID"):
            self.run_command()
        self.values["INSTITUTION_ID"] = str(self.institution.pk)
        self.values["VIEWER_USERNAME"] = "user-123"
        self.write_config()
        with self.assertRaisesMessage(
            CommandError, "Each username must start with prodcopy-"
        ):
            self.run_command()
        self.proof.assert_not_called()

    def test_refuses_inactive_institution(self):
        self.institution.is_active = False
        self.institution.save()
        self.write_config()
        with self.assertRaisesMessage(
            CommandError, "does not identify an active institution"
        ):
            self.run_command()
        self.assertFalse(User.objects.exists())

    def test_rolls_back_all_accounts_if_later_email_conflicts(self):
        User.objects.create_user(
            username="synthetic-conflict", email="prodcopy-admin@example.invalid"
        )
        self.write_config()
        with self.assertRaisesMessage(
            CommandError, "no changes were committed"
        ) as error:
            self.run_command()
        self.assertFalse(User.objects.filter(username__startswith="prodcopy-").exists())
        self.assertFalse(OrganizationMembership.objects.exists())
        self.assert_passwords_hidden(str(error.exception))
