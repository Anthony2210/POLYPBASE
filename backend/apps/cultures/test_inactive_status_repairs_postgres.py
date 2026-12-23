from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest import skipUnless
from unittest.mock import patch

from django.db import connection, connections
from django.test import TransactionTestCase

from apps.audit.models import AuditLog
from config.disposable_postgres import DisposablePostgresFlushMixin

from . import inactive_status_repairs as repairs
from .inactive_status_receipts import EVENT
from .models import Box
from .test_inactive_status_repairs import RepairFixture


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL row locks.")
class InactiveStatusRepairConcurrencyTests(
    RepairFixture, DisposablePostgresFlushMixin, TransactionTestCase
):
    def test_join_releases_the_next_movement_foreign_key_before_period_deletion(self):
        stop = self.deactivate()
        reactivation = self.reactivate(self.zone)
        departed = self.depart(self.other)
        receipt = self.apply(self.selection(stop, "cancel_pair"))
        departed.refresh_from_db()
        self.period.refresh_from_db()
        self.assertEqual(departed.origin_location_id, self.period.pk)
        self.assertEqual(departed.revision, 1)
        self.assertEqual(departed.moved_at, self.period.ends_at)
        self.assertFalse(
            self.box.locations.filter(pk=reactivation.destination_location_id).exists()
        )
        self.assertEqual(
            receipt.metadata["next_departure_change"]["before"]["origin_location_id"],
            reactivation.destination_location_id,
        )

    def test_same_plan_submitted_concurrently_writes_one_receipt(self):
        selection = self.selection(self.deactivate(), "cancel_deactivation")
        fingerprint = repairs.plan_inactive_status_repair(**selection)["fingerprint"]
        gate = Barrier(2, timeout=10)
        lock = repairs.lock_local_id_registry

        def start_together():
            gate.wait()
            lock()

        def apply():
            try:
                repairs.apply_inactive_status_repair(
                    **selection, expected_fingerprint=fingerprint
                )
                return "applied"
            except repairs.InactiveStatusRepairRefused as exc:
                return exc.code
            finally:
                connections.close_all()

        with (
            patch.object(repairs, "lock_local_id_registry", start_together),
            ThreadPoolExecutor(max_workers=2) as pool,
        ):
            futures = [pool.submit(apply) for _ in range(2)]
            outcomes = [future.result(timeout=30) for future in futures]
        self.assertCountEqual(outcomes, ["applied", "inactive_repair_stale"])
        self.assertEqual(AuditLog.objects.filter(metadata__event=EVENT).count(), 1)
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
