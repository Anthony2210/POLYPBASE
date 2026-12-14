import json


from django.test import SimpleTestCase

from .legacy_audit_fixtures import load_legacy_audit_cases
from .models import AuditLog


class LegacyAuditFixtureIntegrityTests(SimpleTestCase):
    def setUp(self):
        self.cases = load_legacy_audit_cases()
        self.by_label = {case.label: case for case in self.cases}

    def test_cases_have_unique_labels_and_explicit_provenance(self):
        self.assertEqual(len(self.cases), len(self.by_label))
        namespaces = {
            "writer": ("backend/apps/", "deploy/scripts/"),
            "test": ("backend/apps/", "frontend/scripts/"),
            "prefix": "frontend/src/",
        }
        self.assertEqual({case.evidence for case in self.cases}, set(namespaces))
        for case in self.cases:
            with self.subTest(case=case.label):
                self.assertRegex(case.label, r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
                path, separator, line = case.source.rpartition(":")
                self.assertTrue(separator and line.isdecimal() and int(line) > 0)
                self.assertTrue(path.startswith(namespaces[case.evidence]), case.source)
                if case.evidence == "prefix":
                    self.assertTrue(case.ambiguity)
                    for field in ("action", "object_type", "object_id"):
                        self.assertEqual(case.row[field], "")
                    self.assertEqual(case.row["metadata"], {})
                    self.assertIsNone(case.row["organization_id"])
                    self.assertIsNone(case.row["user_id"])

    def test_rows_are_unsaved_model_inputs_with_lossless_json_payloads(self):
        legacy_fields = {
            "action",
            "object_type",
            "object_id",
            "description",
            "metadata",
            "original_values",
            "organization_id",
            "user_id",
            "created_at",
            "edited_at",
            "edited_by_id",
        }
        for case in self.cases:
            with self.subTest(case=case.label):
                self.assertLessEqual(set(case.row), legacy_fields)
                log = AuditLog(**case.row)
                self.assertIsNone(log.pk)
                if case.evidence != "prefix":
                    self.assertIn(log.action, AuditLog.Action.values)
                for field in ("action", "object_type", "object_id"):
                    value = getattr(log, field)
                    self.assertIsInstance(value, str)
                    self.assertLessEqual(
                        len(value), AuditLog._meta.get_field(field).max_length
                    )
                for payload in (log.metadata, log.original_values):
                    self.assertEqual(
                        json.loads(json.dumps(payload, allow_nan=False)), payload
                    )
                for actor_or_org in (
                    log.user_id,
                    log.organization_id,
                    log.edited_by_id,
                ):
                    self.assertIn(actor_or_org, {None, 9101, 9201, 9202})

    def test_writer_set_covers_all_coarse_actions_and_special_receipts(self):
        self.assertEqual(
            {case.row["action"] for case in self.cases if case.evidence == "writer"},
            set(AuditLog.Action.values),
        )
        known = self.by_label["failed-login-known"].row
        unknown = self.by_label["failed-login-unknown"].row
        self.assertIsNone(known["organization_id"])
        self.assertEqual(
            (unknown["organization_id"], unknown["user_id"], unknown["object_id"]),
            (None, None, ""),
        )
        self.assertEqual(
            self.by_label["demo-scan"].row["metadata"], {"screen": "pilotage"}
        )
        self.assertEqual(
            self.by_label["demo-entry"].row["metadata"], {"screen": "box_detail"}
        )

        staging = self.by_label["staging-cleanup-historical-import"]
        self.assertEqual(staging.evidence, "writer")
        self.assertEqual(staging.source, "deploy/scripts/clean_staging_database.py:199")
        self.assertEqual(
            (
                staging.row["action"],
                staging.row["object_type"],
                staging.row["object_id"],
            ),
            ("import", "database", "historical-import-2001-01-03"),
        )
        metadata = staging.row["metadata"]
        self.assertEqual(
            set(metadata),
            {
                "source_backup_sha256",
                "historical_boxes",
                "historical_measurements",
                "test_data_removed",
            },
        )
        self.assertEqual(metadata["source_backup_sha256"], "a" * 64)
        removed = metadata["test_data_removed"]
        self.assertEqual(removed["test_users"], ["fixture-removed-user"])
        self.assertEqual(removed["test_organizations"], ["Fixture Removed Institution"])
        self.assertEqual(removed["box_transfers"], 0)

        live_box = self.by_label["box-1902-sql-box-row"].row
        operation = self.by_label["box-1902-sql-operation-row"].row
        self.assertEqual(
            (live_box["object_type"], operation["object_type"]),
            ("box", "cla_box_1902_correction"),
        )
        self.assertEqual(
            live_box["object_id"], operation["metadata"]["after"]["global_code"]
        )
        self.assertEqual(
            operation["object_id"], str(live_box["metadata"]["before"]["id"])
        )
        self.assertNotEqual(operation["object_id"], "1902")
        self.assertEqual(live_box["metadata"], operation["metadata"])
        for row in (live_box, operation):
            self.assertEqual(row["original_values"], row["metadata"]["before"])
            self.assertNotEqual(row["metadata"]["before"], row["metadata"]["after"])
            self.assertEqual(row["description"], row["metadata"]["reason"])
        self.assertEqual(live_box["created_at"], operation["created_at"])
        self.assertEqual(live_box["user_id"], operation["user_id"])

    def test_historical_reassignment_receipt_is_distinct_from_one_record(self):
        receipt = self.by_label["legacy-historical-reassignment-receipt"].row
        record = self.by_label["legacy-correction-box-row"].row

        self.assertEqual(
            (receipt["action"], receipt["object_type"], receipt["object_id"]),
            ("import", "historical_correction", "cca_eob_v2_20261016_v3"),
        )
        self.assertEqual(receipt["description"], "Original import description")
        self.assertEqual(receipt["metadata"], {"moved": 3})

        self.assertEqual(
            (record["action"], record["object_type"], record["object_id"]),
            ("update", "box", "ZZZ-ZZZ-1.902"),
        )
        self.assertEqual(
            record["metadata"],
            {"operation": receipt["object_id"], "measurement_id": 9504},
        )

    def test_movement_kind_is_explicit_only_when_present_in_evidence(self):
        for kind in ("ordinary", "initial_location", "qualification", "reactivation"):
            with self.subTest(kind=kind):
                label = f"box-move-{kind.replace('_', '-')}"
                row = self.by_label[label].row
                self.assertEqual(row["metadata"]["movement_kind"], kind)

        for label in ("legacy-dated-move", "legacy-label-only-move"):
            with self.subTest(label=label):
                self.assertNotIn("movement_kind", self.by_label[label].row["metadata"])

    def test_legacy_inputs_preserve_zero_null_empty_and_absent(self):
        values = self.by_label["measurement-entry"].row["metadata"]["valeurs"]
        self.assertIs(type(values["polypes"]), int)
        self.assertEqual(values["polypes"], 0)
        self.assertIsNone(values["strobiles"])
        self.assertEqual(values["salinite_psu"], "0.00")
        self.assertEqual(values["note"], "")
        self.assertNotIn(
            "measurement_id",
            self.by_label["legacy-date-only-measurement"].row["metadata"],
        )
        self.assertTrue(
            self.by_label["legacy-date-newline"].row["description"].endswith("\n")
        )
        self.assertTrue(self.by_label["legacy-box-archive-equal"].ambiguity)

    def test_loading_rows_is_repeatable_and_does_not_share_mutable_payloads(self):
        snapshot = load_legacy_audit_cases()
        self.assertEqual(self.cases, snapshot)
        self.by_label["measurement-entry"].row["metadata"]["valeurs"]["polypes"] = 1
        self.assertEqual(
            self.by_label["measurement-box-creation"].row["metadata"]["valeurs"][
                "polypes"
            ],
            0,
        )
        self.assertEqual(load_legacy_audit_cases(), snapshot)
