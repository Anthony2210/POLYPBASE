import unittest
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory

from check_audit_catalogue import check_projection, load_manifest, render_projection

from apps.audit.catalogue import validate_manifest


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
                ),
                ["none"],
            ),
        )

    def test_unknown_or_missing_entry_fields(self):
        for field in tuple(self.entry):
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

    def test_projection_drift(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "projection.ts"
            path.write_text(render_projection(self.manifest), encoding="utf-8")
            check_projection(self.manifest, path)
            self.entry["order"] = 100
            with self.assertRaisesRegex(ValueError, "projection drift"):
                check_projection(self.manifest, path)
