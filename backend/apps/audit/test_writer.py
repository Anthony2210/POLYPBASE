from django.core.exceptions import ValidationError
from django.db import transaction
from django.test import TestCase

from .catalogue import COARSE_ACTIONS
from .models import AuditLog
from .writer import prepare_audit_action


class PrepareAuditActionTests(TestCase):
    def test_valid_action_uses_no_queries_inside_the_callers_transaction(self):
        facts = {"boxCode": "TEST-BOX-001"}
        with transaction.atomic(), self.assertNumQueries(0):
            result = prepare_audit_action(
                "biological_measurement_recorded",
                action=AuditLog.Action.ENTRY,
                object_type="box",
                facts=facts,
            )
        self.assertEqual(
            result,
            {
                "code": "biological_measurement_recorded",
                "fact_schema_version": 1,
                "facts": facts,
            },
        )
        self.assertIsNot(result["facts"], facts)

    def test_zero_is_a_value_but_empty_or_nonfinite_is_not(self):
        def prepare(value):
            return prepare_audit_action(
                "manual_salinity_recorded",
                action="creation",
                object_type="salinity_measurement",
                facts={"value": value},
            )

        for value in (0, 0.0, "0.00"):
            with self.subTest(value=value):
                self.assertEqual(prepare(value)["facts"]["value"], value)
        for value in ("", None, False, float("nan"), "not a number"):
            with (
                self.subTest(value=value),
                self.assertRaisesMessage(ValidationError, "invalid fact value"),
            ):
                prepare(value)

    def test_unknown_missing_extra_and_incompatible_arguments(self):
        arguments = {
            "code": "biological_measurement_recorded",
            "action": "entry",
            "object_type": "box",
            "facts": {"boxCode": "TEST-BOX-001"},
        }
        for overrides, message in (
            ({"code": "unknown_code"}, "unknown code"),
            ({"facts": {}}, "missing required fact boxCode"),
            (
                {
                    "facts": {
                        "boxCode": "TEST-BOX-001",
                        "description": "Unapproved text",
                    }
                },
                "unexpected facts",
            ),
            ({"action": "update"}, "incompatible action or object type"),
            ({"object_type": "account"}, "incompatible action or object type"),
        ):
            with (
                self.subTest(overrides=overrides),
                self.assertRaisesMessage(ValidationError, message),
            ):
                prepare_audit_action(**(arguments | overrides))

    def test_contract_uses_the_model_actions(self):
        self.assertEqual(COARSE_ACTIONS, set(AuditLog.Action.values))
