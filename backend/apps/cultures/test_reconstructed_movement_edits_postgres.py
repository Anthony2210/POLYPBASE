"""PostgreSQL concurrency and migration 0039 rollback tests for stored movement edits."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time
from threading import Barrier
from unittest import skipUnless

from django.core.management import call_command
from django.db import close_old_connections, connection, connections
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.executor import MigrationExecutor
from django.test import TransactionTestCase

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.rollback_preflight import guarded_migrations
from django.contrib.auth import get_user_model

from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxLocation,
    ReconstructedBoxMovement,
)
from .movement_corrections import BoxMovementConflict, correct_box_movement
from .reconstructed_movement_edits import (
    REMOVAL_EVENT,
    UNDO_EVENT,
    apply_reconstructed_movement_removal,
    apply_reconstructed_movement_undo,
    plan_reconstructed_movement_removal,
    plan_reconstructed_movement_undo,
)
from .reconstructed_movement_test_fixtures import ImportFixtures
from .services import move_box_to_thermal_zone


def week_monday(week):
    return date.fromisocalendar(2026, week, 1)


def week_instant(week):
    return datetime.combine(week_monday(week), time.min, tzinfo=PARIS)


def noon(day):
    return datetime.combine(day, time(12), tzinfo=PARIS)


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL row locks and real concurrent transactions",
)
class ReconstructedMovementEditPostgresTests(
    ImportFixtures, DisposablePostgresFlushMixin, TransactionTestCase
):
    def setUp(self):
        super().setUp()
        self.second_admin = get_user_model().objects.create_user(
            username="pg_stored_admin_2",
            email="pg_stored_admin_2@example.invalid",
        )
        OrganizationMembership.objects.create(
            organization=self.org,
            user=self.second_admin,
            role=OrganizationMembership.Role.ADMIN,
        )
        self.zone20 = self.mapping_zone(20, number=120)

    def _setup_paired_box(self):
        self.observe_pair(self.box)
        p1 = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        p2 = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone10, starts_at=week_instant(8)
        )
        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        self.box.refresh_from_db()
        self.apply(self.command())
        row = ReconstructedBoxMovement.objects.get(
            organization=self.org, box=self.box
        )
        return p1, p2, row

    def _run_concurrent(self, *callables):
        barrier = Barrier(len(callables))

        def wrapped(fn):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                return ("ok", fn())
            except Exception as exc:
                return ("err", exc)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=len(callables)) as pool:
            futures = [pool.submit(wrapped, fn) for fn in callables]
            return [future.result(timeout=20) for future in futures]

    def test_two_admins_removing_same_stored_movement_commit_once(self):
        _, _, row = self._setup_paired_box()
        p1 = plan_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.admin,
        )
        p2 = plan_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.second_admin,
        )
        results = self._run_concurrent(
            lambda: apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
                expected_fingerprint=p1["fingerprint"],
            ),
            lambda: apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.second_admin,
                expected_fingerprint=p2["fingerprint"],
            ),
        )
        ok = [val for kind, val in results if kind == "ok"]
        errs = [val for kind, val in results if kind == "err"]
        self.assertEqual(len(ok), 1, results)
        self.assertEqual(len(errs), 1, results)
        self.assertIsInstance(errs[0], BoxMovementConflict)
        self.assertEqual(errs[0].error_code, "reconstructed_movement_edit_stale")
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.org, metadata__event=REMOVAL_EVENT
            ).count(),
            1,
        )

    def test_same_admin_concurrent_duplicate_remove_commits_once_and_replays(self):
        _, _, row = self._setup_paired_box()
        plan = plan_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.admin,
        )
        results = self._run_concurrent(
            lambda: apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
                expected_fingerprint=plan["fingerprint"],
            ),
            lambda: apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
                expected_fingerprint=plan["fingerprint"],
            ),
        )
        self.assertTrue(all(kind == "ok" for kind, _ in results), results)
        payloads = [val for _, val in results]
        self.assertEqual(sorted(p["replayed"] for p in payloads), [False, True])
        self.assertEqual(payloads[0]["receipt_id"], payloads[1]["receipt_id"])
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.org, metadata__event=REMOVAL_EVENT
            ).count(),
            1,
        )

    def test_removal_racing_live_move_serializes_without_corruption(self):
        _, _, row = self._setup_paired_box()
        plan = plan_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.admin,
        )
        results = self._run_concurrent(
            lambda: apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
                expected_fingerprint=plan["fingerprint"],
            ),
            lambda: move_box_to_thermal_zone(
                box=Box.objects.get(pk=self.box.pk),
                thermal_zone=self.zone20,
                moved_at=noon(week_monday(11)),
                user=self.second_admin,
                notes="Concurrent live move",
            ),
        )
        # Either removal wins then move departs from zone15, OR move wins then
        # removal fails stale; in both cases open periods and pointer agree.
        self.box.refresh_from_db()
        open_periods = list(BoxLocation.objects.filter(box=self.box, ends_at__isnull=True))
        self.assertEqual(len(open_periods), 1, results)
        self.assertEqual(open_periods[0].thermal_zone_id, self.box.thermal_zone_id)

    def test_removal_racing_correction_of_next_recorded_movement_serializes(self):
        self.observe_pair(self.box)
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone10, starts_at=week_instant(8)
        )
        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        self.box.refresh_from_db()
        recorded = move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone20,
            moved_at=noon(week_monday(10)),
            user=self.admin,
            notes="Recorded closer",
        )
        self.apply(self.command())
        row = ReconstructedBoxMovement.objects.get(
            organization=self.org, box=self.box
        )
        plan = plan_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.admin,
        )
        results = self._run_concurrent(
            lambda: apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
                expected_fingerprint=plan["fingerprint"],
            ),
            lambda: correct_box_movement(
                box_id=self.box.pk,
                movement_id=recorded.pk,
                organization_ids=[self.org.pk],
                user=self.second_admin,
                data={"expected_revision": recorded.revision, "notes": "Updated"},
            ),
        )
        ok = [kind for kind, _ in results if kind == "ok"]
        errs = [val for kind, val in results if kind == "err"]
        self.assertEqual(len(ok), 1, results)
        self.assertEqual(len(errs), 1, results)
        self.assertIsInstance(errs[0], BoxMovementConflict)
        self.assertIn(
            errs[0].error_code,
            ("box_movement_changed", "reconstructed_movement_edit_stale"),
        )

    def test_concurrent_undo_by_two_admins_commits_once(self):
        _, _, row = self._setup_paired_box()
        rem_plan = plan_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.admin,
        )
        rem_res = apply_reconstructed_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            transition_id=row.source_key,
            actor=self.admin,
            expected_fingerprint=rem_plan["fingerprint"],
        )
        u1 = plan_reconstructed_movement_undo(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            receipt_id=rem_res["receipt_id"],
            actor=self.admin,
        )
        u2 = plan_reconstructed_movement_undo(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            receipt_id=rem_res["receipt_id"],
            actor=self.second_admin,
        )
        results = self._run_concurrent(
            lambda: apply_reconstructed_movement_undo(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                receipt_id=rem_res["receipt_id"],
                actor=self.admin,
                expected_fingerprint=u1["fingerprint"],
            ),
            lambda: apply_reconstructed_movement_undo(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                receipt_id=rem_res["receipt_id"],
                actor=self.second_admin,
                expected_fingerprint=u2["fingerprint"],
            ),
        )
        ok = [val for kind, val in results if kind == "ok"]
        errs = [val for kind, val in results if kind == "err"]
        self.assertEqual(len(ok), 1, results)
        self.assertEqual(len(errs), 1, results)
        self.assertIsInstance(errs[0], BoxMovementConflict)
        self.assertEqual(errs[0].error_code, "reconstructed_movement_edit_stale")
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.org, metadata__event=UNDO_EVENT
            ).count(),
            1,
        )


class ReconstructedMovementEditMigrationTests(
    ImportFixtures, DisposablePostgresFlushMixin, TransactionTestCase
):
    previous = ("cultures", "0038_reconstructed_movements")
    current = ("cultures", "0039_reconstructed_movement_edits")

    def test_migration_0039_reverses_when_unedited_and_refuses_when_edited(self):
        self.observe_pair(self.box)
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.ACTIVE)
        self.apply(self.command())
        row = ReconstructedBoxMovement.objects.get(
            organization=self.org, box=self.box
        )
        try:
            # Unedited rows allow clean reverse and forward re-apply
            executor = MigrationExecutor(connection)
            plan = executor.migration_plan([self.previous])
            self.assertEqual(
                [guard for _, guard in guarded_migrations(plan)],
                ["refuse_reconstructed_movement_edit_loss"],
            )
            call_command("migrate", *self.previous, verbosity=0, interactive=False)
            self.assertNotIn(
                self.current, MigrationExecutor(connection).loader.applied_migrations
            )
            call_command("migrate", *self.current, verbosity=0, interactive=False)
            self.assertIn(
                self.current, MigrationExecutor(connection).loader.applied_migrations
            )

            # Once edited, rollback is refused!
            rem = plan_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
            )
            apply_reconstructed_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                transition_id=row.source_key,
                actor=self.admin,
                expected_fingerprint=rem["fingerprint"],
            )
            with self.assertRaisesMessage(
                IrreversibleError,
                "Rollback would drop stored reconstructed movement edits.",
            ):
                call_command("migrate", *self.previous, verbosity=0, interactive=False)
            self.assertIn(
                self.current, MigrationExecutor(connection).loader.applied_migrations
            )
            self.assertTrue(ReconstructedBoxMovement.objects.get(pk=row.pk).is_removed)
        finally:
            executor = MigrationExecutor(connection)
            executor.migrate(executor.loader.graph.leaf_nodes())
