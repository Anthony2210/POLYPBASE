import os
from io import StringIO
from unittest.mock import Mock, patch

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase


class CreateSuperuserNamesTests(TestCase):
    def test_noninteractive_creation_requires_both_names(self):
        user_model = get_user_model()
        options = {"username": "synthetic", "email": "operator@example.test"}
        with patch.dict(
            os.environ, DJANGO_SUPERUSER_FIRST_NAME="", DJANGO_SUPERUSER_LAST_NAME=""
        ):
            with self.assertRaisesRegex(CommandError, "--first_name"):
                call_command("createsuperuser", interactive=False, **options)
            with self.assertRaisesRegex(CommandError, "--last_name cannot be blank"):
                call_command(
                    "createsuperuser",
                    interactive=False,
                    first_name="É-X",
                    last_name=" \t",
                    **options,
                )
            self.assertFalse(user_model.objects.filter(username="synthetic").exists())

            call_command(
                "createsuperuser",
                interactive=False,
                first_name="É-X",
                last_name="  例示 ",
                verbosity=0,
                **options,
            )
        user = user_model.objects.get(username="synthetic")
        self.assertTrue(user.is_superuser)
        self.assertEqual((user.first_name, user.last_name), ("É-X", "例示"))

    def test_interactive_creation_prompts_again_for_blank_name(self):
        stderr = StringIO()
        with (
            patch("builtins.input", side_effect=[" \t", "A", "Z"]),
            patch(
                "django.contrib.auth.management.commands.createsuperuser.getpass.getpass",
                return_value="synthetic-only-password-42",
            ),
        ):
            call_command(
                "createsuperuser",
                username="synthetic",
                email="operator@example.test",
                stdin=Mock(isatty=lambda: True),
                stderr=stderr,
                verbosity=0,
            )
        user = get_user_model().objects.get(username="synthetic")
        self.assertTrue(user.is_superuser)
        self.assertEqual((user.first_name, user.last_name), ("A", "Z"))
        self.assertIn("cannot be blank", stderr.getvalue())
