"""Guard: every stored text, JSON or binary field is classified for the prod copy.

A new model field that can hold a name, an email address or free text must be
classified in apps/accounts/prodcopy_inventory.py before CI passes, so the
production copy anonymizer can never forget it silently.
"""

from unittest import mock

from django.apps import apps
from django.core.exceptions import FieldDoesNotExist
from django.test import SimpleTestCase

from apps.accounts import prodcopy_inventory as inventory
from apps.accounts.management.commands.anonymize_prod_copy import Command

WHAT_TO_DO = (
    "Classify each one in backend/apps/accounts/prodcopy_inventory.py: add it to"
    " ANONYMIZED_FIELDS and anonymize and verify it in anonymize_prod_copy"
    " (_anonymize and _inventory_entries), add its model to DELETED_TABLES and"
    " to Command.DELETED_MODELS, or add it to KEPT_FIELDS with the reason it"
    " can hold no name, email address or free text. Then update the inventory"
    " in docs/operations/local-prod-copy.md."
)


def _verified_labels():
    command = Command()
    command._generated_passwords = {}
    command._expected_account_references = {}
    return {
        inventory.field_label(model, field)
        for model, field, _filter, _expected in command._inventory_entries()
    }


class ProdCopyInventoryTests(SimpleTestCase):
    def test_every_stored_text_field_is_classified(self):
        missing = inventory.unclassified_fields()
        self.assertEqual(
            missing,
            [],
            f"Fields not classified for the production copy: {', '.join(missing)}."
            f" {WHAT_TO_DO}",
        )

    def test_every_classification_names_an_existing_field_once(self):
        anonymized = set(inventory.ANONYMIZED_FIELDS)
        kept = set(inventory.KEPT_FIELDS)
        self.assertEqual(
            sorted(anonymized & kept), [], "Fields classified as anonymized and kept."
        )
        stale = []
        in_deleted_tables = []
        for label in sorted(anonymized | kept):
            model_label, field_name = label.rsplit(".", 1)
            if model_label in inventory.DELETED_TABLES:
                in_deleted_tables.append(label)
            try:
                apps.get_model(model_label)._meta.get_field(field_name)
            except (LookupError, FieldDoesNotExist):
                stale.append(label)
        self.assertEqual(
            stale,
            [],
            "Classified fields that no longer exist; remove them from"
            " prodcopy_inventory.py and the local-prod-copy guide.",
        )
        self.assertEqual(
            in_deleted_tables,
            [],
            "Fields of deleted tables need no field entry.",
        )
        for model_label in inventory.DELETED_TABLES:
            apps.get_model(model_label)

    def test_every_kept_field_has_a_written_reason(self):
        blank = sorted(
            label
            for label, reason in inventory.KEPT_FIELDS.items()
            if not (isinstance(reason, str) and reason.strip())
        )
        self.assertEqual(blank, [], "Kept fields need a written reason.")
        for reason in inventory.DELETED_TABLES.values():
            self.assertTrue(reason.strip())

    def test_anonymized_fields_are_exactly_the_verified_columns(self):
        verified = _verified_labels()
        declared = set(inventory.ANONYMIZED_FIELDS)
        self.assertEqual(
            sorted(declared - verified),
            [],
            "Fields declared anonymized but never verified by anonymize_prod_copy.",
        )
        self.assertEqual(
            sorted(verified - declared),
            [],
            "Columns verified by anonymize_prod_copy but not declared in"
            " ANONYMIZED_FIELDS.",
        )

    def test_deleted_tables_are_exactly_the_deleted_models(self):
        self.assertEqual(
            sorted(model._meta.label for model in Command.DELETED_MODELS),
            sorted(inventory.DELETED_TABLES),
        )

    def test_the_guard_reports_a_new_unclassified_field(self):
        # Simulate a forgotten field by removing one classification.
        label = "taxonomy.Species.notes"
        with mock.patch.dict(inventory.ANONYMIZED_FIELDS):
            del inventory.ANONYMIZED_FIELDS[label]
            self.assertEqual(inventory.unclassified_fields(), [label])
