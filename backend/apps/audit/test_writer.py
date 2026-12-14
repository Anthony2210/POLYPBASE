import json
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import transaction
from django.test import TestCase

from apps.cultures.models import BoxMovement, ThermalZone
from apps.measurements.models import Probe
from apps.taxonomy.models import InstitutionSpecies, Species, Strain

from .catalogue import (
    COARSE_ACTIONS,
    MOVEMENT_KINDS,
    is_https_link,
    load_manifest,
    validate_manifest,
)
from .models import AuditLog
from .writer import (
    prepare_audit_action,
    resolve_location_fact,
    resolve_person_fact,
    resolve_probe_fact,
    resolve_species_fact,
    resolve_strain_fact,
)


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

    def test_numeric_detail_and_optional_location_can_coexist(self):
        facts = {
            "value": "0.00",
            "location": resolve_location_fact(ThermalZone(name="Zone 1")),
        }
        result = prepare_audit_action(
            "manual_salinity_recorded",
            action="creation",
            object_type="salinity_measurement",
            facts=facts,
        )
        self.assertEqual(result["facts"], {"value": "0.00", "location": "Zone 1"})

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

        user_model = get_user_model()
        user = user_model.objects.create_user(
            username="fixture.member",
            email="fixture@example.invalid",
            first_name="Fixture",
            last_name="Member",
        )
        deferred_user = user_model.objects.only("first_name").get(pk=user.pk)
        self.assertEqual(prepare({})["facts"], {})
        with self.assertNumQueries(0):
            fact = resolve_person_fact(user)
            result = prepare({"person": fact})
            self.assertIsNone(resolve_person_fact(deferred_user))
        self.assertEqual(result["facts"], {"person": "Fixture Member"})
        self.assertEqual(json.loads(json.dumps(result)), result)
        self.assertEqual(type(result["facts"]["person"]), str)

        for value in (None, "", user.username, user.email, "Fixture Member", user):
            with (
                self.subTest(value=value),
                self.assertRaisesMessage(ValidationError, "invalid fact person"),
            ):
                prepare({"person": value})

        user.last_name = ""
        self.assertIsNone(resolve_person_fact(user))
        user.last_name = user.email
        self.assertIsNone(resolve_person_fact(user))
        self.assertIsNone(resolve_person_fact(None))
        self.assertIsNone(
            resolve_person_fact(user_model(first_name="Unresolved", last_name="Person"))
        )

    def test_model_facts_use_only_the_field_on_the_correct_model(self):
        for code, action, object_type, name, fact, label in (
            (
                "species_reference_created",
                "creation",
                "species",
                "species",
                resolve_species_fact(Species(scientific_name="Fixture species")),
                "Fixture species",
            ),
            (
                "institution_species_registered",
                "creation",
                "institution_species",
                "species",
                resolve_species_fact(
                    InstitutionSpecies(scientific_name="Institutional label")
                ),
                "Institutional label",
            ),
            (
                "location_created",
                "creation",
                "thermal_zone",
                "location",
                resolve_location_fact(ThermalZone(name="Zone 1", notes="Do not copy")),
                "Zone 1",
            ),
            (
                "probe_created",
                "creation",
                "probe",
                "probe",
                resolve_probe_fact(
                    Probe(code="Probe 1", external_serial="Do not copy")
                ),
                "Probe 1",
            ),
            (
                "strain_created",
                "creation",
                "strain",
                "strain",
                resolve_strain_fact(Strain(code="Legacy strain 1")),
                "Legacy strain 1",
            ),
        ):
            with self.subTest(code=code), self.assertNumQueries(0):
                result = prepare_audit_action(
                    code, action=action, object_type=object_type, facts={name: fact}
                )
                self.assertEqual(result["facts"], {name: label})
                self.assertEqual(json.loads(json.dumps(result)), result)
                with self.assertRaisesMessage(ValidationError, f"invalid fact {name}"):
                    prepare_audit_action(
                        code,
                        action=action,
                        object_type=object_type,
                        facts={name: label},
                    )

        self.assertIsNone(resolve_location_fact(Probe(code="Probe 1")))
        self.assertIsNone(
            resolve_species_fact(Species(scientific_name="fixture@example.invalid"))
        )
        self.assertIsNone(resolve_location_fact(ThermalZone(name="line\nbreak")))
        with self.assertRaisesMessage(ValidationError, "invalid fact location"):
            prepare_audit_action(
                "location_created",
                action="creation",
                object_type="thermal_zone",
                facts={
                    "location": resolve_species_fact(
                        Species(scientific_name="Fixture species")
                    )
                },
            )

    def test_box_codes_preserve_current_and_legacy_public_identifiers(self):
        def prepare(box_code):
            return prepare_audit_action(
                "biological_measurement_recorded",
                action="entry",
                object_type="box",
                facts={"boxCode": box_code},
            )

        for code in (
            "ZZZ-ZZZ-1.901",
            "1-ATL.3",
            "CAN-1.001-LAB",
            "retired-name.105-old",
            "CURRENT",
            "TEST-BOX-001",
        ):
            with self.subTest(code=code):
                self.assertEqual(prepare(code)["facts"], {"boxCode": code})
        for code in (
            "A few words",
            "123",
            "X" * 101,
            "fixture@example.invalid",
            "https://example.invalid",
            "BOX\n01",
        ):
            with (
                self.subTest(code=code),
                self.assertRaisesMessage(ValidationError, "invalid fact boxCode"),
            ):
                prepare(code)

    def test_note_requires_explicit_declaration_with_a_limit(self):
        manifest = load_manifest()
        entry = next(
            action
            for action in manifest["actions"]
            if action["code"] == "biological_measurement_recorded"
        )
        entry["sentence_facts"] = ["boxCode"]
        entry["facts"]["note"] = {"type": "note", "required": False}
        with self.assertRaisesMessage(
            ValueError, "notes require a positive max_length"
        ):
            validate_manifest(manifest)
        entry["facts"]["note"]["max_length"] = 12
        validate_manifest(manifest)

        def prepare(note):
            return prepare_audit_action(
                entry["code"],
                action="entry",
                object_type="box",
                facts={"boxCode": "TEST-BOX-001", "note": note},
            )

        with self.assertRaisesMessage(ValidationError, "unexpected facts"):
            prepare("Fixture note")
        with patch(
            "apps.audit.catalogue._actions_by_code", return_value={entry["code"]: entry}
        ):
            self.assertEqual(prepare("Fixture note")["facts"]["note"], "Fixture note")
            for note in ("Fixture notes", "", "fixture\nnote"):
                with (
                    self.subTest(note=note),
                    self.assertRaisesMessage(ValidationError, "invalid fact note"),
                ):
                    prepare(note)

    def test_link_syntax(self):
        for url in (
            "https://example.invalid/path?query=one#anchor",
            "HTTPS://[::1]:443/path",
        ):
            with self.subTest(url=url):
                self.assertTrue(is_https_link(url))
        for url in (
            "http://example.invalid",
            "//example.invalid",
            "https:///path",
            "https://@example.invalid",
            "https://user:password@example.invalid",
            " https://example.invalid",
            "https://example.invalid/a b",
            "https://example.invalid/a\u0085b",
            "https://example.invalid\x00",
            "https://example.invalid/a\u200bb",
            "https://%00/path",
            "https://example.invalid:bad",
            "https://[::1]extra/path",
            "https://example.invalid\\path",
            None,
        ):
            with self.subTest(url=url):
                self.assertFalse(is_https_link(url))

    def test_movement_kind_accepts_only_the_recorded_enum(self):
        self.assertEqual(MOVEMENT_KINDS, set(BoxMovement.Kind.values))
        for kind in BoxMovement.Kind:
            with self.subTest(kind=kind):
                result = prepare_audit_action(
                    "box_location_recorded",
                    action="update",
                    object_type="box",
                    facts={"movementKind": kind},
                )
                self.assertEqual(result["facts"], {"movementKind": kind.value})
                self.assertEqual(type(result["facts"]["movementKind"]), str)
        with self.assertRaisesMessage(ValidationError, "invalid fact movementKind"):
            prepare_audit_action(
                "box_location_recorded",
                action="update",
                object_type="box",
                facts={"movementKind": "estimated"},
            )

    def test_contract_uses_the_model_actions(self):
        self.assertEqual(COARSE_ACTIONS, set(AuditLog.Action.values))
