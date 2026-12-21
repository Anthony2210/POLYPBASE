from types import SimpleNamespace

from django.test import SimpleTestCase

from .movement_removal_history import (
    intentional_removal_ids,
    without_intentionally_removed_references,
)


class MovementRemovalHistoryTests(SimpleTestCase):
    def test_removed_movements_and_period_references_are_not_projected(self):
        movement_audit = SimpleNamespace(metadata={"movement_id": 42})
        lifecycle_audit = SimpleNamespace(
            metadata={"movement_id": 42, "closed_location_ids": [51]}
        )
        period_audit = SimpleNamespace(metadata={"closed_location_ids": [52]})
        unrelated_audit = SimpleNamespace(metadata={"transition": "active->inactive"})
        removal = SimpleNamespace(
            metadata={
                "event": "box_movement_removed",
                "movement_id": 42,
                "removed_period_ids": [51, 52],
            }
        )
        audits = [
            movement_audit,
            lifecycle_audit,
            period_audit,
            unrelated_audit,
            removal,
        ]

        self.assertEqual(intentional_removal_ids(audits), ({42}, {51, 52}))
        self.assertEqual(
            without_intentionally_removed_references(audits), [unrelated_audit]
        )

    def test_origin_and_destination_period_references_are_not_projected(self):
        removal = SimpleNamespace(
            metadata={
                "event": "box_movement_removed",
                "movement_id": 42,
                "removed_period_ids": [51, 52],
            }
        )
        origin_only = SimpleNamespace(metadata={"origin_location_id": 51})
        destination_only = SimpleNamespace(metadata={"destination_location_id": 52})
        unrelated = SimpleNamespace(metadata={"origin_location_id": 53})

        self.assertEqual(
            without_intentionally_removed_references(
                [removal, origin_only, destination_only, unrelated]
            ),
            [unrelated],
        )

    def test_malformed_removal_receipt_does_not_hide_unrelated_audits(self):
        malformed = SimpleNamespace(
            metadata={
                "event": "box_movement_removed",
                "movement_id": True,
                "removed_period_ids": ["51", False],
            }
        )
        unrelated = SimpleNamespace(metadata={"movement_id": 99})
        self.assertEqual(intentional_removal_ids([malformed]), (set(), set()))
        self.assertEqual(
            without_intentionally_removed_references([unrelated]), [unrelated]
        )
