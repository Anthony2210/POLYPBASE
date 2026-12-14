from django.core.exceptions import ValidationError
from django.db import transaction
from django.test import TestCase

from apps.cultures.models import BoxMovement

from .catalogue import COARSE_ACTIONS, MOVEMENT_KINDS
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

    def test_missing_optional_target_is_omitted_but_a_supplied_target_must_be_valid(
        self,
    ):
        def prepare(facts):
            return prepare_audit_action(
                "member_access_created",
                action="creation",
                object_type="account",
                facts=facts,
            )

        self.assertEqual(prepare({})["facts"], {})
        self.assertEqual(
            prepare({"person": "Fixture Member"})["facts"], {"person": "Fixture Member"}
        )
        for value in (None, "", "fixture@example.invalid"):
            with (
                self.subTest(value=value),
                self.assertRaisesMessage(ValidationError, "invalid fact person"),
            ):
                prepare({"person": value})

    def test_movement_kind_accepts_only_the_recorded_enum(self):
        self.assertEqual(MOVEMENT_KINDS, set(BoxMovement.Kind.values))
        for kind in BoxMovement.Kind.values:
            with self.subTest(kind=kind):
                result = prepare_audit_action(
                    "box_location_recorded",
                    action="update",
                    object_type="box",
                    facts={"movementKind": kind},
                )
                self.assertEqual(result["facts"], {"movementKind": kind})
        with self.assertRaisesMessage(ValidationError, "invalid fact movementKind"):
            prepare_audit_action(
                "box_location_recorded",
                action="update",
                object_type="box",
                facts={"movementKind": "estimated"},
            )

    def test_contract_uses_the_model_actions(self):
        self.assertEqual(COARSE_ACTIONS, set(AuditLog.Action.values))
