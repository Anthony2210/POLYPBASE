from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest import skipUnless
from unittest.mock import patch

from django.db import connection, connections
from django.test import Client, TransactionTestCase
from django.urls import reverse

from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from config.disposable_postgres import DisposablePostgresFlushMixin

from . import inactive_status_repairs as repairs
from .inactive_status_receipts import EVENT
from .models import Box, BoxLocation, BoxMovement
from .test_inactive_status_repairs import RepairFixture, instant


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL row locks.")
class InactiveStatusRepairRouteConcurrencyTests(
    RepairFixture, DisposablePostgresFlushMixin, TransactionTestCase
):
    def client_for_admin(self):
        client = Client(HTTP_X_ORGANIZATION_ID=str(self.org.pk))
        client.force_login(self.actor)
        return client

    def body(self, stop, operation, **params):
        client = self.client_for_admin()
        preview = client.get(
            reverse("api_box_inactive_status_repair_preview", args=[self.box.pk]),
            {"stop_audit_id": stop.pk, "operation": operation, **params},
        )
        self.assertEqual(preview.status_code, 200, preview.content)
        return {
            "stop_audit_id": stop.pk,
            "operation": operation,
            "expected_fingerprint": preview.json()["fingerprint"],
            **params,
        }

    def race(self, body, other=None):
        """Apply through the route while ``other`` (or a second apply) races it.

        Both sides start together: the apply waits at the barrier just before
        it takes the local ID registry lock, the competitor right before it
        writes. The returned outcomes keep submission order.
        """
        clients = [self.client_for_admin(), self.client_for_admin()]
        gate = Barrier(2, timeout=10)
        lock = repairs.lock_local_id_registry
        url = reverse("api_box_inactive_status_repair_apply", args=[self.box.pk])

        def start_together():
            gate.wait()
            lock()

        def apply(client):
            try:
                response = client.post(url, data=body, content_type="application/json")
                return response.status_code, response.json()
            finally:
                connections.close_all()

        def compete():
            try:
                gate.wait()
                return other()
            except Exception as exc:  # The competitor's refusal is an outcome.
                return exc
            finally:
                connections.close_all()

        with (
            patch.object(repairs, "lock_local_id_registry", start_together),
            ThreadPoolExecutor(max_workers=2) as pool,
        ):
            futures = [pool.submit(apply, clients[0])]
            futures.append(
                pool.submit(apply, clients[1])
                if other is None
                else pool.submit(compete)
            )
            return [future.result(timeout=30) for future in futures]

    def receipts(self):
        return AuditLog.objects.filter(metadata__event=EVENT)

    def test_same_apply_submitted_twice_repairs_once(self):
        body = self.body(self.deactivate(), "cancel_deactivation")
        outcomes = self.race(body)
        self.assertEqual([status for status, _ in outcomes], [200, 200])
        self.assertCountEqual(
            [payload["replayed"] for _, payload in outcomes], [False, True]
        )
        receipt = self.receipts().get()
        self.assertEqual(
            {payload["receipt_id"] for _, payload in outcomes}, {receipt.pk}
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        # PostgreSQL triggers also advance the revision on period writes, so
        # compare against the state after the race: a replay writes nothing.
        revision = self.box.movement_history_revision
        url = reverse("api_box_inactive_status_repair_apply", args=[self.box.pk])
        replay = self.client_for_admin().post(
            url, data=body, content_type="application/json"
        )
        self.assertEqual(replay.json()["replayed"], True, replay.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.movement_history_revision, revision)
        self.assertEqual(self.receipts().count(), 1)

    def test_apply_against_a_move_never_mixes_both_histories(self):
        stop = self.deactivate()
        self.reactivate(self.zone)
        body = self.body(stop, "cancel_pair")
        (status, payload), moved = self.race(body, lambda: self.depart(self.other))
        self.assertIsInstance(moved, BoxMovement, moved)
        moved.refresh_from_db()
        self.box.refresh_from_db()
        if status == 200:
            # The repair committed first: the move leaves the joined stay.
            self.assertEqual(moved.origin_location_id, self.period.pk)
            self.assertEqual(self.receipts().count(), 1)
            self.assertFalse(
                self.box.movements.filter(kind=BoxMovement.Kind.REACTIVATION).exists()
            )
        else:
            # The move committed first: the previewed history no longer holds.
            self.assertEqual((status, payload["code"]), (409, "inactive_repair_stale"))
            self.assertFalse(self.receipts().exists())
            self.assertTrue(
                self.box.movements.filter(kind=BoxMovement.Kind.REACTIVATION).exists()
            )
        (open_period,) = self.box.locations.filter(ends_at__isnull=True)
        self.assertEqual(open_period.thermal_zone_id, self.other.pk)
        self.assertEqual(self.box.thermal_zone_id, self.other.pk)
        self.assertEqual(moved.destination_location_id, open_period.pk)

    def test_apply_against_a_record_after_the_new_end_serializes(self):
        stop = self.deactivate()
        body = self.body(stop, "extend_to_date", end_on="2026-09-11")

        def record():
            return BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=instant(12).date(),
                polyp_count=0,
                temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
            )

        (status, payload), created = self.race(body, record)
        self.assertIsInstance(created, BiologicalMeasurement, created)
        self.box.refresh_from_db()
        self.period.refresh_from_db()
        if status == 200:
            # The repair committed first; the record was written after it.
            self.assertEqual(self.box.deactivated_on, instant(11).date())
            self.assertEqual(self.receipts().count(), 1)
        else:
            self.assertEqual(
                (status, payload["code"]), (409, "inactive_repair_record_conflict")
            )
            self.assertEqual(
                payload["blocking_record"],
                {
                    "id": created.pk,
                    "date": "2026-09-12",
                    "week_start": "2026-09-07",
                    "temporal_precision": "exact_date",
                },
            )
            self.assertEqual(self.box.deactivated_on, instant(8).date())
            self.assertEqual(self.period.ends_at, instant(8))
            self.assertFalse(self.receipts().exists())
        self.assertEqual(
            BiologicalMeasurement.objects.get(pk=created.pk).polyp_count, 0
        )
        self.assertEqual(BoxLocation.objects.filter(box=self.box).count(), 1)
