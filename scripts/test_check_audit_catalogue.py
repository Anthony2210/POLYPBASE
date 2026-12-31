import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from check_audit_catalogue import check_projection, load_manifest, render_projection

from apps.audit.catalogue import ACTION_FIELDS, validate_manifest


class ManifestTests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_manifest()
        self.entry = self.manifest["actions"][0]

    def test_complete_manifest(self):
        validate_manifest(self.manifest)
        codes = {entry["code"]: entry for entry in self.manifest["actions"]}
        hidden_recordings = {
            code
            for code, entry in codes.items()
            if entry["hide_in_all_except_recorded_measurements"]
        }
        self.assertEqual(
            hidden_recordings,
            {
                "biological_measurement_recorded",
                "initial_biological_measurement_recorded",
                "csv_biological_measurement_recorded",
            },
        )
        self.assertEqual(
            {
                entry["comparison_kind"]
                for entry in codes.values()
                if entry["correction"]
            },
            {
                "measurement",
                "movement",
                "salinity",
                "box_identity",
                "historical_reassignment",
            },
        )
        self.assertEqual(
            {
                code: entry["journals"]
                for code, entry in codes.items()
                if entry["group"] == "technical"
            },
            dict.fromkeys(
                (
                    "failed_login",
                    "box_qr_scanned",
                    "box_opened",
                    "shared_box_data_served",
                    "reconstructed_movements_imported",
                ),
                ["none"],
            ),
        )

    def test_unknown_or_missing_entry_fields(self):
        for field in sorted(ACTION_FIELDS):
            with self.subTest(field=field):
                manifest = deepcopy(self.manifest)
                del manifest["actions"][0][field]
                with self.assertRaisesRegex(ValueError, "expected exactly"):
                    validate_manifest(manifest)
        self.entry["description"] = "Not an allowed field"
        with self.assertRaisesRegex(ValueError, "expected exactly"):
            validate_manifest(self.manifest)

    def test_incompatible_entry_values(self):
        for field, value, message in (
            ("group", "unknown_group", "unknown filter group"),
            ("action", "unknown_action", "unknown coarse action"),
            (
                "facts",
                {"firstName": {"type": "email", "required": True}},
                "unknown fact type",
            ),
            (
                "comparison_kind",
                "measurement",
                "correction and comparison kind disagree",
            ),
            ("journals", ["admin", "none"], "invalid journals"),
            ("fact_schema_version", True, "unsupported fact schema version"),
        ):
            with self.subTest(field=field):
                manifest = deepcopy(self.manifest)
                manifest["actions"][0][field] = value
                with self.assertRaisesRegex(ValueError, message):
                    validate_manifest(manifest)

    def test_duplicate_code(self):
        self.manifest["actions"].append(self.entry.copy())
        with self.assertRaisesRegex(ValueError, "duplicate"):
            validate_manifest(self.manifest)

    def test_reassignment_receipt_keeps_its_own_code(self):
        codes = {entry["code"]: entry for entry in self.manifest["actions"]}
        self.assertEqual(len(codes), 109)
        self.assertEqual(
            codes["institution_created"]["sentence_key"],
            "auditDescriptionOrganizationCreated",
        )
        for code in (
            "institution_creator_privilege_granted",
            "institution_creator_privilege_revoked",
            "institution_invitation_created",
            "institution_invitation_resent",
            "institution_invitation_cancelled",
            "institution_invitation_accepted",
        ):
            self.assertIn(code, codes)
        self.assertNotIn("historical_record_reassignment", codes)
        self.assertEqual(codes["historical_record_reassigned"]["object_type"], "box")
        self.assertEqual(
            codes["historical_reassignment_receipt"]["object_type"],
            "historical_correction",
        )
        self.assertEqual(
            codes["historical_reassignment_receipt"]["sentence_key"],
            "auditActionHistoricalReassignmentReceiptText",
        )

    def test_optional_headline_facts_require_a_fallback(self):
        self.entry["facts"]["boxCode"]["required"] = False
        self.entry.pop("fallback_sentence_key", None)
        with self.assertRaisesRegex(ValueError, "require a fallback sentence key"):
            validate_manifest(self.manifest)

    def test_numeric_facts_do_not_belong_in_headlines(self):
        self.entry["facts"]["value"] = {"type": "value", "required": True}
        self.entry["sentence_facts"] = ["boxCode", "value"]
        with self.assertRaisesRegex(
            ValueError, "only object labels belong in headlines"
        ):
            validate_manifest(self.manifest)

    def test_movement_variant_keys_match_the_typed_kinds(self):
        entry = next(
            entry
            for entry in self.manifest["actions"]
            if entry["code"] == "box_location_recorded"
        )
        entry["sentence_variants"]["unknown"] = entry["sentence_variants"].pop(
            "ordinary"
        )
        with self.assertRaisesRegex(ValueError, r"sentence_variants: expected exactly"):
            validate_manifest(self.manifest)

    def test_species_name_variant_requires_the_two_projected_labels(self):
        entry = next(
            entry
            for entry in self.manifest["actions"]
            if entry["code"] == "institution_species_updated"
        )
        entry["sentence_variants"]["name_changed"]["sentence_facts"] = ["species"]
        with self.assertRaisesRegex(
            ValueError, "name change requires before and after labels"
        ):
            validate_manifest(self.manifest)

    def test_shared_probe_headline_keeps_distinct_actions_and_matching_slots(self):
        rows = {entry["code"]: entry for entry in self.manifest["actions"]}
        related = [
            rows[code]
            for code in (
                "probe_link_created",
                "probe_link_updated",
                "replacement_probe_linked",
            )
        ]
        self.assertEqual(len({entry["sentence_key"] for entry in related}), 1)
        self.assertEqual(len({entry["fallback_sentence_key"] for entry in related}), 3)
        related[-1]["facts"]["probe"]["type"] = "strain_code"
        with self.assertRaisesRegex(
            ValueError, "shared sentence .* incompatible placeholders"
        ):
            validate_manifest(self.manifest)

    def test_projection_drift(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "projection.ts"
            path.write_text(render_projection(self.manifest), encoding="utf-8")
            check_projection(self.manifest, path)
            self.entry["order"] = 100
            with self.assertRaisesRegex(ValueError, "projection drift"):
                check_projection(self.manifest, path)
