"""Comprehensive tests for removing, correcting, and undoing stored movements.

Covers every status (established with/without proven periods, environment_only,
already_represented, review), 0 °C, first/middle/last movements, pair removal,
unproven or changed periods, period boundary shifts on correction, stale
previews, idempotent replays, undo allowed and refused (moved, repaired,
donated, merged, inactive), two institutions and permissions, every reader of
#296 after remove/correct/undo, journals, data health drift immunity, and fixed
query counts.
"""

from datetime import UTC, date, datetime, time
from unittest.mock import patch
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureReading,
)

from .box_ownership import append_ownership_episode, enroll_origin_box
from .data_health import run_data_health
from .effective_history_sources import load_box_source_history
from .effective_temperature_sources import preview_box_temperature
from .history_preview_service import preview_box_history
from .inactive_status_repairs import (
    apply_inactive_status_repair,
    plan_inactive_status_repair,
)
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxGlobalIdentity,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
    ThermalZone,
)
from .reconstructed_movement_edits import (
    CORRECTION_EVENT,
    REMOVAL_EVENT,
    UNDO_EVENT,
)
from .reconstructed_movement_reader import (
    read_reconstructed_movements,
    read_reconstructed_movements_by_box,
    read_zone_history_rows,
)
from .reconstructed_movement_test_fixtures import ImportFixtures, paris
from .services import deactivate_box, move_box_to_thermal_zone
from .temperature_setpoints import box_setpoint_weeks


def week_monday(week):
    return date.fromisocalendar(2026, week, 1)


def week_instant(week):
    return datetime.combine(week_monday(week), time.min, tzinfo=PARIS)


def noon(day):
    return datetime.combine(day, time(12), tzinfo=PARIS)


REF_DATE = date(2026, 4, 15)
PREVIEW_START = datetime(2026, 2, 1, tzinfo=UTC)
PREVIEW_END = datetime(2026, 4, 1, tzinfo=UTC)
WRITE_PREFIXES = ("INSERT", "UPDATE", "DELETE", "CREATE", "ALTER", "DROP")


@override_settings(SECURE_SSL_REDIRECT=False)
class StoredMovementEditTests(ImportFixtures, TestCase):
    def setUp(self):
        super().setUp()
        users = get_user_model().objects
        self.second_admin = users.create_user(
            username="stored_admin_2",
            email="stored_admin_2@example.invalid",
            first_name="Second",
            last_name="Admin",
        )
        self.technician = users.create_user(
            username="stored_tech",
            email="stored_tech@example.invalid",
            first_name="Lab",
            last_name="Tech",
        )
        self.viewer = users.create_user(
            username="stored_viewer",
            email="stored_viewer@example.invalid",
            first_name="Lab",
            last_name="Viewer",
        )
        self.other_admin = users.create_user(
            username="stored_other_admin",
            email="stored_other_admin@example.invalid",
            first_name="Other",
            last_name="Admin",
        )
        self.admin.first_name = "Main"
        self.admin.last_name = "Admin"
        self.admin.save(update_fields=["first_name", "last_name"])
        roles = OrganizationMembership.Role
        for user, org, role in (
            (self.second_admin, self.org, roles.ADMIN),
            (self.technician, self.org, roles.LAB_TECHNICIAN),
            (self.viewer, self.org, roles.VIEWER),
            (self.other_admin, self.other, roles.ADMIN),
        ):
            OrganizationMembership.objects.create(
                organization=org, user=user, role=role
            )
        self.zone20 = self.mapping_zone(20, number=120)
        self.zone0 = self.mapping_zone(0, number=150)
        # Keep the fixture mapping boxes consistent for box_location_pointer_inconsistency.
        for loc in BoxLocation.objects.select_related("box").filter(
            box__organization=self.org, ends_at__isnull=True
        ):
            Box.objects.filter(pk=loc.box_id).update(
                status=Box.Status.ACTIVE, thermal_zone_id=loc.thermal_zone_id
            )
        self.api = self._client(self.admin)

    def _client(self, user):
        client = APIClient()
        client.force_authenticate(user)
        return client

    def _headers(self, org=None):
        return {"HTTP_X_ORGANIZATION_ID": str((org or self.org).pk)}

    def _import_org(self):
        plan = self.command()
        result = self.apply(plan)
        self.assertEqual(result["result"], "applied")
        return result

    def _row(self, box, index=0):
        rows = list(
            ReconstructedBoxMovement.objects.filter(
                organization=self.org, box=box
            ).order_by("starts_on", "origin_reading_id", "pk")
        )
        return rows[index]

    def _remove_preview(self, box, transition_id, *, client=None, org=None):
        return (client or self.api).get(
            reverse(
                "api_reconstructed_movement_removal_preview",
                args=[box.pk, transition_id],
            ),
            **self._headers(org),
        )

    def _remove_apply(
        self, box, transition_id, fingerprint, *, reason="", client=None, org=None
    ):
        return (client or self.api).post(
            reverse(
                "api_reconstructed_movement_removal_apply",
                args=[box.pk, transition_id],
            ),
            {"expected_fingerprint": fingerprint, "reason": reason},
            format="json",
            **self._headers(org),
        )

    def _correct_preview(
        self, box, transition_id, starts_on, ends_before, *, client=None, org=None
    ):
        return (client or self.api).get(
            reverse(
                "api_reconstructed_movement_correction_preview",
                args=[box.pk, transition_id],
            ),
            {"starts_on": starts_on, "ends_before": ends_before},
            **self._headers(org),
        )

    def _correct_apply(
        self,
        box,
        transition_id,
        starts_on,
        ends_before,
        fingerprint,
        *,
        reason="",
        client=None,
        org=None,
    ):
        return (client or self.api).post(
            reverse(
                "api_reconstructed_movement_correction_apply",
                args=[box.pk, transition_id],
            ),
            {
                "starts_on": starts_on,
                "ends_before": ends_before,
                "expected_fingerprint": fingerprint,
                "reason": reason,
            },
            format="json",
            **self._headers(org),
        )

    def _undo_preview(self, box, receipt_id, *, client=None, org=None):
        return (client or self.api).get(
            reverse(
                "api_reconstructed_movement_undo_preview",
                args=[box.pk, receipt_id],
            ),
            **self._headers(org),
        )

    def _undo_apply(
        self, box, receipt_id, fingerprint, *, reason="", client=None, org=None
    ):
        return (client or self.api).post(
            reverse(
                "api_reconstructed_movement_undo_apply",
                args=[box.pk, receipt_id],
            ),
            {"expected_fingerprint": fingerprint, "reason": reason},
            format="json",
            **self._headers(org),
        )

    def _do_remove(self, box, row, *, reason=""):
        preview = self._remove_preview(box, row.source_key)
        self.assertEqual(preview.status_code, 200, preview.content)
        apply = self._remove_apply(
            box, row.source_key, preview.json()["fingerprint"], reason=reason
        )
        self.assertEqual(apply.status_code, 200, apply.content)
        return preview.json(), apply.json()

    def _do_correct(self, box, row, starts_on, ends_before, *, reason=""):
        preview = self._correct_preview(box, row.source_key, starts_on, ends_before)
        self.assertEqual(preview.status_code, 200, preview.content)
        apply = self._correct_apply(
            box,
            row.source_key,
            starts_on,
            ends_before,
            preview.json()["fingerprint"],
            reason=reason,
        )
        self.assertEqual(apply.status_code, 200, apply.content)
        return preview.json(), apply.json()

    def _do_undo(self, box, receipt_id, *, reason=""):
        preview = self._undo_preview(box, receipt_id)
        self.assertEqual(preview.status_code, 200, preview.content)
        apply = self._undo_apply(
            box, receipt_id, preview.json()["fingerprint"], reason=reason
        )
        self.assertEqual(apply.status_code, 200, apply.content)
        return preview.json(), apply.json()

    def _data_health_check(self, name):
        report = run_data_health(organization_id=self.org.pk)
        return {check["name"]: check for check in report["checks"]}[name]

    def _assert_clean_health(self):
        report = run_data_health(organization_id=self.org.pk)
        checks = {check["name"]: check for check in report["checks"]}
        self.assertEqual(
            checks["reconstructed_movement_source_drift"]["count"],
            0,
            checks["reconstructed_movement_source_drift"],
        )
        self.assertEqual(
            checks["reconstructed_movement_period_snapshot"]["count"],
            0,
            checks["reconstructed_movement_period_snapshot"],
        )
        self.assertEqual(
            checks["reconstructed_movement_references"]["count"],
            0,
            checks["reconstructed_movement_references"],
        )
        self.assertEqual(
            checks["audit_dangling_location_reference"]["count"],
            0,
            checks["audit_dangling_location_reference"],
        )
        self.assertEqual(
            checks["box_location_pointer_inconsistency"]["count"],
            0,
            checks["box_location_pointer_inconsistency"],
        )
        self.assertEqual(
            checks["overlapping_location_periods"]["count"],
            0,
            checks["overlapping_location_periods"],
        )
        self.assertEqual(
            checks["non_positive_location_period"]["count"],
            0,
            checks["non_positive_location_period"],
        )

    def _assert_preview_writes_nothing(self, fn):
        before_rows = list(ReconstructedBoxMovement.objects.order_by("pk").values())
        before_periods = list(BoxLocation.objects.order_by("pk").values())
        before_audits = AuditLog.objects.count()
        with CaptureQueriesContext(connection) as ctx:
            response = fn()
        writes = [
            q["sql"]
            for q in ctx
            if q["sql"].lstrip().upper().startswith(WRITE_PREFIXES)
        ]
        self.assertEqual(writes, [], f"Preview issued writes: {writes}")
        self.assertEqual(
            list(ReconstructedBoxMovement.objects.order_by("pk").values()), before_rows
        )
        self.assertEqual(
            list(BoxLocation.objects.order_by("pk").values()), before_periods
        )
        self.assertEqual(AuditLog.objects.count(), before_audits)
        return response

    # --- Import receipt guard, permissions & multi-institution scope ---

    def test_refuses_without_import_receipt_on_all_endpoints(self):
        self.observe_pair(self.box)
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.ACTIVE)
        fake_id = "historical-transition:" + "0" * 32
        fp = "a" * 64
        for resp in (
            self._remove_preview(self.box, fake_id),
            self._remove_apply(self.box, fake_id, fp),
            self._correct_preview(
                self.box,
                fake_id,
                week_monday(7).isoformat(),
                week_monday(8).isoformat(),
            ),
            self._correct_apply(
                self.box,
                fake_id,
                week_monday(7).isoformat(),
                week_monday(8).isoformat(),
                fp,
            ),
            self._undo_preview(self.box, 999999),
            self._undo_apply(self.box, 999999, fp),
        ):
            self.assertEqual(resp.status_code, 409, resp.content)
            self.assertEqual(
                resp.json()["code"], "reconstructed_movement_import_required"
            )

    def test_permissions_and_two_institutions_scope(self):
        self.observe_pair(self.box)
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.ACTIVE)
        self._import_org()
        row = self._row(self.box)

        # Missing X-Organization-Id -> 403
        no_header = self.api.get(
            reverse(
                "api_reconstructed_movement_removal_preview",
                args=[self.box.pk, row.source_key],
            )
        )
        self.assertEqual(no_header.status_code, 403)

        # Technician and Viewer -> 403 reconstructed_movement_edit_forbidden
        for non_admin in (self.technician, self.viewer):
            client = self._client(non_admin)
            resp = self._remove_preview(self.box, row.source_key, client=client)
            self.assertEqual(resp.status_code, 403)
            self.assertEqual(
                resp.json()["code"], "reconstructed_movement_edit_forbidden"
            )
            resp_c = self._correct_preview(
                self.box,
                row.source_key,
                week_monday(7).isoformat(),
                week_monday(8).isoformat(),
                client=client,
            )
            self.assertEqual(resp_c.status_code, 403)
            self.assertEqual(
                resp_c.json()["code"], "reconstructed_movement_edit_forbidden"
            )

        # Other institution admin accessing org 1's box -> 404 (never leaks existence)
        other_client = self._client(self.other_admin)
        foreign_resp = self._remove_preview(
            self.box, row.source_key, client=other_client, org=self.other
        )
        self.assertEqual(foreign_resp.status_code, 404)

        # Other institution box without import receipt -> 409 import required
        other_strain = self.make_strain(self.other, number=2)
        other_box = self.make_box(50, strain=other_strain)
        Box.objects.filter(pk=other_box.pk).update(status=Box.Status.ACTIVE)
        no_import = self._remove_preview(
            other_box, row.source_key, client=other_client, org=self.other
        )
        self.assertEqual(no_import.status_code, 409)
        self.assertEqual(
            no_import.json()["code"], "reconstructed_movement_import_required"
        )

        # Preview response carries Cache-Control: no-store
        ok = self._remove_preview(self.box, row.source_key)
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok["Cache-Control"], "no-store")

    # --- Every status behavior ---

    def test_status_review_and_already_represented_are_refused(self):
        # 1. review (conflicting extra period)
        review_box = self.make_box(11)
        self.observe_pair(review_box)
        self.period_pair(review_box)
        BoxLocation.objects.create(
            box=review_box,
            thermal_zone=self.zone15,
            starts_at=paris(18),
            ends_at=paris(20),
        )
        Box.objects.filter(pk=review_box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 2. already_represented (BoxMovement)
        bm_box = self.make_box(12)
        self.observe_pair(bm_box)
        self.movement(bm_box)
        Box.objects.filter(pk=bm_box.pk).update(status=Box.Status.ACTIVE)

        # 3. already_represented (HistoricalBoxMovement)
        hbm_box = self.make_box(13)
        self.observe_pair(hbm_box)
        o_id, d_id = self.period_pair(hbm_box)
        HistoricalBoxMovement.objects.create(
            box=hbm_box,
            iso_year=2026,
            iso_week=7,
            from_thermal_zone=self.zone15,
            to_thermal_zone=self.zone10,
            origin_location_id=o_id,
            destination_location_id=d_id,
            candidate_key="a" * 64,
            plan_fingerprint="b" * 64,
        )
        Box.objects.filter(pk=hbm_box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        self._import_org()
        for box, expected_status in (
            (review_box, "review"),
            (bm_box, "already_represented"),
            (hbm_box, "already_represented"),
        ):
            row = self._row(box)
            self.assertEqual(row.status, expected_status)
            rem = self._remove_preview(box, row.source_key)
            self.assertEqual(rem.status_code, 409)
            self.assertEqual(
                rem.json()["code"], "reconstructed_movement_status_not_editable"
            )
            self.assertEqual(rem.json()["status"], expected_status)
            cor = self._correct_preview(
                box,
                row.source_key,
                week_monday(7).isoformat(),
                week_monday(8).isoformat(),
            )
            self.assertEqual(cor.status_code, 409)
            self.assertEqual(
                cor.json()["code"], "reconstructed_movement_status_not_editable"
            )

    def test_environment_only_remove_pair_correct_and_undo_with_zero_c(self):
        # 0 °C -> 7 °C -> 0 °C (unmapped 7 °C => both environment_only!)
        box = self.make_box(14)
        self.observe(box, 7, "0")
        self.observe(box, 9, "7")
        self.observe(box, 10, "0.0")
        Box.objects.filter(pk=box.pk).update(status=Box.Status.ACTIVE)
        self._import_org()

        r1, r2 = self._row(box, 0), self._row(box, 1)
        self.assertEqual(r1.status, "environment_only")
        self.assertEqual(r2.status, "environment_only")
        self.assertEqual(r1.from_environment_c, "0")

        # Correct r1 interval to W8..W9 (between W7 and W9 readings)
        preview, applied = self._do_correct(
            box,
            r1,
            week_monday(8).isoformat(),
            week_monday(10).isoformat(),
            reason="Narrowed",
        )
        self.assertEqual(preview["periods"], [])
        self.assertFalse(applied["periods_changed"])
        r1.refresh_from_db()
        self.assertEqual(
            (r1.starts_on, r1.ends_before), (week_monday(8), week_monday(10))
        )
        self.assertEqual(r1.revision, 2)
        self._assert_clean_health()

        # Undo correction
        _, undone = self._do_undo(box, applied["receipt_id"])
        self.assertEqual(undone["undone_receipt_id"], applied["receipt_id"])
        r1.refresh_from_db()
        self.assertEqual(
            (r1.starts_on, r1.ends_before), (week_monday(7), week_monday(10))
        )
        self.assertEqual(r1.revision, 3)

        # Remove r1: r2 returns to 0 °C (0 == 0.0) so both go together!
        rem_preview, rem_applied = self._do_remove(box, r1, reason="Sensor glitch")
        self.assertTrue(rem_preview["removed_together"])
        self.assertEqual(
            [m["role"] for m in rem_preview["removed_movements"]],
            ["selected", "return_to_same_location"],
        )
        self.assertEqual(rem_applied["transition_ids"], [r1.source_key, r2.source_key])
        self.assertEqual(
            read_reconstructed_movements(organization_id=self.org.pk, box_ids=[box.pk]),
            [],
        )
        self._assert_clean_health()

        # Undo pair removal -> both restored!
        self._do_undo(box, rem_applied["receipt_id"])
        self.assertEqual(
            len(
                read_reconstructed_movements(
                    organization_id=self.org.pk, box_ids=[box.pk]
                )
            ),
            2,
        )
        self._assert_clean_health()

    # --- Established with proven periods: first, middle, last, pair, recorded closer, deactivation ---

    def test_last_movement_with_proven_periods_updates_current_zone_and_undo_restores(
        self,
    ):
        # 15 °C -> 0 °C (scientific zero destination zone!)
        box = self.make_box(15)
        self.observe_pair(box, "0")
        p1 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        p2 = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone0, starts_at=week_instant(8)
        )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone0
        )
        self._import_org()
        row = self._row(box)
        self.assertEqual(
            (row.origin_location_id, row.destination_location_id), (p1.pk, p2.pk)
        )
        self.assertEqual(row.to_thermal_zone_id, self.zone0.pk)

        readings_before = list(
            HistoricalTemperatureReading.objects.order_by("pk").values()
        )
        bio_before = list(BiologicalMeasurement.objects.order_by("pk").values())

        # Preview writes nothing
        preview_resp = self._assert_preview_writes_nothing(
            lambda: self._remove_preview(box, row.source_key)
        )
        self.assertEqual(preview_resp.status_code, 200)
        preview = preview_resp.json()
        self.assertTrue(preview["current_location"]["changed"])
        self.assertEqual(preview["current_location"]["before"]["id"], self.zone0.pk)
        self.assertEqual(preview["current_location"]["after"]["id"], self.zone15.pk)
        self.assertEqual(len(preview["periods"]), 2)

        # Inactive origin zone blocks returning current location to it
        ThermalZone.objects.filter(pk=self.zone15.pk).update(is_active=False)
        refused = self._remove_preview(box, row.source_key)
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["code"], "movement_destination_inactive")
        ThermalZone.objects.filter(pk=self.zone15.pk).update(is_active=True)

        # Apply removal
        applied = self._remove_apply(
            box, row.source_key, preview["fingerprint"], reason="Never moved"
        )
        self.assertEqual(applied.status_code, 200)
        data = applied.json()
        self.assertTrue(data["current_location_changed"])
        self.assertFalse(data["replayed"])

        # Same request sent twice -> idempotent replay
        replay = self._remove_apply(
            box, row.source_key, preview["fingerprint"], reason="Never moved"
        )
        self.assertEqual(replay.status_code, 200)
        self.assertTrue(replay.json()["replayed"])
        self.assertEqual(replay.json()["receipt_id"], data["receipt_id"])

        # Another admin sending same fingerprint -> stale 409
        other = self._remove_apply(
            box,
            row.source_key,
            preview["fingerprint"],
            client=self._client(self.second_admin),
        )
        self.assertEqual(other.status_code, 409)
        self.assertEqual(other.json()["code"], "reconstructed_movement_edit_stale")

        box.refresh_from_db()
        row.refresh_from_db()
        self.assertTrue(row.is_removed)
        self.assertEqual(row.revision, 2)
        self.assertEqual(box.thermal_zone_id, self.zone15.pk)
        self.assertFalse(BoxLocation.objects.filter(pk=p2.pk).exists())
        p1.refresh_from_db()
        self.assertIsNone(p1.ends_at)
        self._assert_clean_health()

        # Invariant: measurements and original readings untouched
        self.assertEqual(
            list(HistoricalTemperatureReading.objects.order_by("pk").values()),
            readings_before,
        )
        self.assertEqual(
            list(BiologicalMeasurement.objects.order_by("pk").values()),
            bio_before,
        )

        # Undo restores p2 with exact original ID, closes p1, restores current zone
        undo_preview, undo_applied = self._do_undo(box, data["receipt_id"])
        self.assertTrue(undo_preview["current_location"]["changed"])
        self.assertTrue(undo_applied["current_location_changed"])
        box.refresh_from_db()
        row.refresh_from_db()
        p1.refresh_from_db()
        self.assertFalse(row.is_removed)
        self.assertEqual(row.revision, 3)
        self.assertEqual(box.thermal_zone_id, self.zone0.pk)
        self.assertEqual(p1.ends_at, week_instant(8))
        p2_restored = BoxLocation.objects.get(pk=p2.pk)
        self.assertEqual(p2_restored.thermal_zone_id, self.zone0.pk)
        self.assertEqual(p2_restored.starts_at, week_instant(8))
        self.assertIsNone(p2_restored.ends_at)
        self._assert_clean_health()

        # Undo replay with same actor & fingerprint
        undo_replay = self._undo_apply(
            box, data["receipt_id"], undo_preview["fingerprint"]
        )
        self.assertEqual(undo_replay.status_code, 200)
        self.assertTrue(undo_replay.json()["replayed"])

        # Undo already undone -> 409
        already = self._undo_preview(box, data["receipt_id"])
        self.assertEqual(already.status_code, 409)
        self.assertEqual(
            already.json()["code"], "reconstructed_movement_undo_already_undone"
        )

    def test_first_and_middle_movements_relink_next_stored_and_recorded_movements(self):
        # Box chain:
        # P1 (15) --R1(W7->W8)--> P2 (10) --R2(W8->W9)--> P3 (20) --M_rec(W10)--> P4 (0)
        box = self.make_box(16)
        self.observe(box, 7, "15")
        self.observe(box, 8, "10")
        self.observe(box, 9, "20")
        p1 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        p2 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone10,
            starts_at=week_instant(8),
            ends_at=week_instant(9),
        )
        p3 = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone20, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone20
        )
        box.refresh_from_db()
        recorded = move_box_to_thermal_zone(
            box=box,
            thermal_zone=self.zone0,
            moved_at=noon(week_monday(10)),
            user=self.admin,
            notes="Recorded final move",
        )
        self._import_org()
        r1, r2 = self._row(box, 0), self._row(box, 1)

        # 1. Remove FIRST movement R1 (15 -> 10): R2 (10 -> 20) origin becomes 15 and origin_location_id becomes P1
        prev1, app1 = self._do_remove(box, r1)
        self.assertEqual(prev1["next_movement"]["source"], "reconstructed")
        self.assertEqual(prev1["next_movement"]["effect"], "origin_changed")
        self.assertEqual(
            prev1["next_movement"]["from_location"]["after"]["id"], self.zone15.pk
        )
        r2.refresh_from_db()
        self.assertEqual(r2.from_thermal_zone_id, self.zone15.pk)
        self.assertEqual(r2.imported_from_thermal_zone_id, self.zone10.pk)
        self.assertEqual(r2.origin_location_id, p1.pk)
        self.assertEqual(r2.revision, 2)
        self.assertFalse(BoxLocation.objects.filter(pk=p2.pk).exists())
        self._assert_clean_health()

        # 2. Remove MIDDLE movement R2 (now 15 -> 20): recorded M_rec (20 -> 0) origin becomes 15 and origin_location becomes P1!
        recorded_before = (
            recorded.moved_at,
            recorded.to_thermal_zone_id,
            recorded.user_id,
            recorded.notes,
            recorded.kind,
        )
        prev2, app2 = self._do_remove(box, r2)
        self.assertEqual(prev2["next_movement"]["source"], "recorded")
        self.assertEqual(prev2["next_movement"]["effect"], "origin_changed")
        self.assertEqual(prev2["next_movement"]["id"], recorded.pk)
        self.assertEqual(
            prev2["next_movement"]["from_location"]["after"]["id"], self.zone15.pk
        )
        recorded.refresh_from_db()
        self.assertEqual(recorded.from_thermal_zone_id, self.zone15.pk)
        self.assertEqual(recorded.origin_location_id, p1.pk)
        self.assertEqual(recorded.revision, 1)
        self.assertEqual(
            (
                recorded.moved_at,
                recorded.to_thermal_zone_id,
                recorded.user_id,
                recorded.notes,
                recorded.kind,
            ),
            recorded_before,
        )
        self.assertFalse(BoxLocation.objects.filter(pk=p3.pk).exists())
        self._assert_clean_health()

        # Box history still recognizes the recorded movement as recorded via Polypbase!
        hist = self.api.get(
            reverse("api_box_history", args=[box.pk]), **self._headers()
        )
        self.assertEqual(hist.status_code, 200)
        rec_events = [
            e for e in hist.json()["events"] if e["recorded_movement_id"] == recorded.pk
        ]
        self.assertEqual(len(rec_events), 1)
        self.assertTrue(rec_events[0]["evidence"]["recorded_via_polypbase"])

        # Cannot undo app1 while app2 depends on R2 & P1
        refused_undo1 = self._undo_preview(box, app1["receipt_id"])
        self.assertEqual(refused_undo1.status_code, 409)
        self.assertEqual(
            refused_undo1.json()["code"],
            "reconstructed_movement_undo_dependency_changed",
        )

        # Undo app2 -> restores R2, P3, and recorded movement (revision advances 1 -> 2!)
        self._do_undo(box, app2["receipt_id"])
        recorded.refresh_from_db()
        self.assertEqual(recorded.from_thermal_zone_id, self.zone20.pk)
        self.assertEqual(recorded.origin_location_id, p3.pk)
        self.assertEqual(recorded.revision, 2)
        self._assert_clean_health()

        # Box history STILL replays 0 -> 1 -> 2 cleanly after undo!
        hist2 = self.api.get(
            reverse("api_box_history", args=[box.pk]), **self._headers()
        )
        rec_events2 = [
            e
            for e in hist2.json()["events"]
            if e["recorded_movement_id"] == recorded.pk
        ]
        self.assertTrue(rec_events2[0]["evidence"]["recorded_via_polypbase"])
        # The first edit is now the latest active edit and can also be undone.
        self._do_undo(box, app1["receipt_id"])
        r2.refresh_from_db()
        self.assertEqual(r2.origin_location_id, p2.pk)
        self.assertTrue(BoxLocation.objects.filter(pk=p2.pk).exists())
        self._assert_clean_health()

    def test_undo_two_relinks_of_the_same_recorded_departure(self):
        box = self.make_box(70)
        for week, temp in ((7, "15"), (8, "10"), (9, "20")):
            self.observe(box, week, temp)
        periods = [
            BoxLocation.objects.create(
                box=box,
                thermal_zone=zone,
                starts_at=week_instant(start),
                ends_at=week_instant(end) if end else None,
            )
            for zone, start, end in (
                (self.zone15, 6, 8),
                (self.zone10, 8, 9),
                (self.zone20, 9, None),
            )
        ]
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone20
        )
        box.refresh_from_db()
        recorded = move_box_to_thermal_zone(
            box=box,
            thermal_zone=self.zone0,
            moved_at=noon(week_monday(10)),
            user=self.admin,
            notes="",
        )
        original_period_ids = set(
            BoxLocation.objects.filter(box=box).values_list("pk", flat=True)
        )
        self._import_org()
        first, second = self._row(box), self._row(box, 1)
        _, later_removal = self._do_remove(box, second)
        _, earlier_removal = self._do_remove(box, first)
        self.assertEqual(
            self._undo_preview(box, later_removal["receipt_id"]).status_code, 409
        )
        self._do_undo(box, earlier_removal["receipt_id"])
        self._do_undo(box, later_removal["receipt_id"])
        recorded.refresh_from_db()
        self.assertEqual(recorded.revision, 4)
        self.assertEqual(recorded.origin_location_id, periods[2].pk)
        self.assertEqual(recorded.from_thermal_zone_id, self.zone20.pk)
        self.assertEqual(
            set(BoxLocation.objects.filter(box=box).values_list("pk", flat=True)),
            original_period_ids,
        )
        history = self.api.get(
            reverse("api_box_history", args=[box.pk]), **self._headers()
        ).json()
        event = next(
            e for e in history["events"] if e["recorded_movement_id"] == recorded.pk
        )
        self.assertTrue(event["evidence"]["recorded_via_polypbase"])

    def test_pair_removal_with_proven_periods_and_relinked_recorded_closer(self):
        # P1(15) --R1--> P2(10) --R2--> P3(15) --M_rec--> P4(20)
        box = self.make_box(17)
        self.observe(box, 7, "15")
        self.observe(box, 8, "10")
        self.observe(box, 9, "15")
        p1 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        p2 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone10,
            starts_at=week_instant(8),
            ends_at=week_instant(9),
        )
        p3 = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone15, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )
        box.refresh_from_db()
        recorded = move_box_to_thermal_zone(
            box=box,
            thermal_zone=self.zone20,
            moved_at=noon(week_monday(10)),
            user=self.admin,
            notes="Recorded closer after pair",
        )
        self._import_org()
        r1, r2 = self._row(box, 0), self._row(box, 1)

        prev, app = self._do_remove(box, r1)
        self.assertTrue(prev["removed_together"])
        self.assertEqual(app["transition_ids"], [r1.source_key, r2.source_key])
        self.assertEqual(prev["next_movement"]["effect"], "relinked")
        self.assertFalse(BoxLocation.objects.filter(pk__in=[p2.pk, p3.pk]).exists())
        recorded.refresh_from_db()
        self.assertEqual(recorded.origin_location_id, p1.pk)
        self.assertEqual(recorded.from_thermal_zone_id, self.zone15.pk)
        self._assert_clean_health()

        # Undo restores both stored rows, both deleted periods, and recorded closer
        self._do_undo(box, app["receipt_id"])
        self.assertTrue(BoxLocation.objects.filter(pk=p2.pk).exists())
        self.assertTrue(BoxLocation.objects.filter(pk=p3.pk).exists())
        recorded.refresh_from_db()
        self.assertEqual(recorded.origin_location_id, p3.pk)
        self._assert_clean_health()

    def test_recorded_return_to_same_location_is_refused(self):
        # P1(15) --R1--> P2(10) --M_rec--> P3(15): cannot delete recorded M_rec
        box = self.make_box(18)
        self.observe_pair(box)
        self.period_pair(box)
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        box.refresh_from_db()
        m_return = move_box_to_thermal_zone(
            box=box,
            thermal_zone=self.zone15,
            moved_at=noon(week_monday(10)),
            user=self.admin,
            notes="Recorded return",
        )
        self._import_org()
        r1 = self._row(box)
        resp = self._remove_preview(box, r1.source_key)
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(
            resp.json()["code"], "reconstructed_movement_pair_not_editable"
        )
        self.assertEqual(resp.json()["blocking_movement"]["id"], m_return.pk)

    # --- Correction bounds, period boundary shifting, and refusals ---

    def test_correction_with_proven_periods_keeps_or_shifts_boundary_and_undo_restores(
        self,
    ):
        # Readings in W7 (15 °C) and W10 (10 °C); proven boundary at Mon(W9)
        box = self.make_box(19)
        self.observe(box, 7, "15")
        self.observe(box, 10, "10")
        p1 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(9),
        )
        p2 = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        self._import_org()
        row = self._row(box)

        # Validation refusals: non-Monday, inverted, no-change, out-of-bounds
        self.assertEqual(
            self._correct_preview(
                box, row.source_key, "2026-02-10", week_monday(10).isoformat()
            ).status_code,
            400,
        )
        self.assertEqual(
            self._correct_preview(
                box,
                row.source_key,
                week_monday(9).isoformat(),
                week_monday(9).isoformat(),
            ).status_code,
            400,
        )
        self.assertEqual(
            self._correct_preview(
                box,
                row.source_key,
                week_monday(7).isoformat(),
                week_monday(11).isoformat(),
            ).status_code,
            400,
        )
        oob = self._correct_preview(
            box, row.source_key, week_monday(6).isoformat(), week_monday(10).isoformat()
        )
        self.assertEqual(oob.status_code, 400)
        self.assertEqual(
            oob.json()["code"], "reconstructed_movement_interval_out_of_bounds"
        )
        self.assertEqual(oob.json()["min_starts_on"], week_monday(7).isoformat())
        self.assertEqual(oob.json()["max_ends_before"], week_monday(11).isoformat())

        # Case 1: Corrected interval W8..W9 ([Mon(W8), Mon(W10))) still encloses Mon(W9) -> periods untouched!
        prev_keep, app_keep = self._do_correct(
            box, row, week_monday(8).isoformat(), week_monday(10).isoformat()
        )
        self.assertEqual(prev_keep["periods"], [])
        self.assertFalse(app_keep["periods_changed"])
        p1.refresh_from_db()
        p2.refresh_from_db()
        self.assertEqual(p1.ends_at, week_instant(9))
        self.assertEqual(p2.starts_at, week_instant(9))
        self._assert_clean_health()

        # Case 2: Narrow to single week W8 ([Mon(W8), Mon(W9))) -> Mon(W9) is outside -> shifts boundary to Mon(W8)!
        prev_shift, app_shift = self._do_correct(
            box, row, week_monday(8).isoformat(), week_monday(9).isoformat()
        )
        self.assertEqual(len(prev_shift["periods"]), 2)
        self.assertTrue(app_shift["periods_changed"])
        p1.refresh_from_db()
        p2.refresh_from_db()
        self.assertEqual(p1.ends_at, week_instant(8))
        self.assertEqual(p2.starts_at, week_instant(8))
        self._assert_clean_health()

        # Replay of correction returns 200 replayed=True
        replay = self._correct_apply(
            box,
            row.source_key,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
            prev_shift["fingerprint"],
        )
        self.assertEqual(replay.status_code, 200)
        self.assertTrue(replay.json()["replayed"])

        # Undo shift restores boundary to Mon(W9) and interval to W8..W9
        self._do_undo(box, app_shift["receipt_id"])
        p1.refresh_from_db()
        p2.refresh_from_db()
        row.refresh_from_db()
        self.assertEqual(p1.ends_at, week_instant(9))
        self.assertEqual(p2.starts_at, week_instant(9))
        self.assertEqual(
            (row.starts_on, row.ends_before), (week_monday(8), week_monday(10))
        )
        self._assert_clean_health()

    def test_undo_successive_edits_in_reverse_order(self):
        boxes = {
            case: self.make_box(i)
            for i, case in enumerate(
                (
                    "correct_correct",
                    "correct_remove",
                    "remove_correct_neighbour",
                    "three",
                ),
                65,
            )
        }
        for case, box in boxes.items():
            self.observe(box, 7, "15")
            self.observe(box, 11, "10")
            if case == "remove_correct_neighbour":
                self.observe(box, 15, "20")
        self._import_org()

        def correct(box, row, start, end):
            return self._do_correct(
                box, row, week_monday(start).isoformat(), week_monday(end).isoformat()
            )[1]["receipt_id"]

        for case, box in boxes.items():
            with self.subTest(case=case):
                row = self._row(box)
                if case == "remove_correct_neighbour":
                    neighbour = self._row(box, 1)
                    steps = [
                        self._do_remove(box, row)[1]["receipt_id"],
                        correct(box, neighbour, 12, 15),
                    ]
                else:
                    steps = [correct(box, row, 8, 12)]
                    if case == "correct_remove":
                        steps.append(self._do_remove(box, row)[1]["receipt_id"])
                    else:
                        steps.append(correct(box, row, 9, 12))
                        if case == "three":
                            steps.append(correct(box, row, 10, 12))
                blocked = self._undo_preview(box, steps[0])
                self.assertEqual(blocked.status_code, 409, blocked.content)
                for receipt_id in reversed(steps):
                    self._do_undo(box, receipt_id)
                current = self._row(box)
                self.assertFalse(current.is_removed)
                self.assertEqual(
                    (current.starts_on, current.ends_before),
                    (row.starts_on, row.ends_before),
                )
                self.assertGreater(current.revision, row.revision)

    def test_unproven_or_changed_periods_are_refused(self):
        box = self.make_box(20)
        self.observe_pair(box)
        p1_id, p2_id = self.period_pair(box)
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        self._import_org()
        row = self._row(box)

        # Tamper period end -> gap between P1 and P2 -> unproven
        BoxLocation.objects.filter(pk=p1_id).update(ends_at=paris(15))
        for resp in (
            self._remove_preview(box, row.source_key),
            self._correct_preview(
                box,
                row.source_key,
                week_monday(7).isoformat(),
                week_monday(8).isoformat(),
            ),
        ):
            self.assertEqual(resp.status_code, 409)
            self.assertEqual(
                resp.json()["code"], "reconstructed_movement_period_unproven"
            )

        # Restore gap, add overlapping period -> unproven
        BoxLocation.objects.filter(pk=p1_id).update(ends_at=paris(16))
        overlap = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone20, starts_at=paris(10), ends_at=paris(12)
        )
        self.assertEqual(
            self._remove_preview(box, row.source_key).json()["code"],
            "reconstructed_movement_period_unproven",
        )
        overlap.delete()

        # Zero-length period guard on correction shift: set P1.starts_at == Mon(W7)
        BoxLocation.objects.filter(pk=p1_id).update(starts_at=week_instant(7))
        zero_len = self._correct_preview(
            box, row.source_key, week_monday(7).isoformat(), week_monday(8).isoformat()
        )
        self.assertEqual(zero_len.status_code, 409)
        self.assertEqual(
            zero_len.json()["code"], "reconstructed_movement_chronology_conflict"
        )

    def test_correction_boundary_shift_refusals_for_movement_lifecycle_and_evidence(
        self,
    ):
        # 1. Recorded movement lying inside the affected periods blocks boundary shift
        box_m = self.make_box(40)
        self.observe(box_m, 7, "15")
        self.observe(box_m, 10, "10")
        p1_m = BoxLocation.objects.create(
            box=box_m,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(9),
        )
        BoxLocation.objects.create(
            box=box_m, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box_m.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 2. Lifecycle status change between old and new boundary blocks boundary shift
        box_lc = self.make_box(41)
        self.observe(box_lc, 7, "15")
        self.observe(box_lc, 10, "10")
        BoxLocation.objects.create(
            box=box_lc,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(9),
        )
        BoxLocation.objects.create(
            box=box_lc, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box_lc.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 3. HistoricalBoxMovement evidence referencing the proven periods blocks shift
        box_h = self.make_box(42)
        self.observe(box_h, 7, "15")
        self.observe(box_h, 10, "10")
        p1_h = BoxLocation.objects.create(
            box=box_h,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(9),
        )
        p2_h = BoxLocation.objects.create(
            box=box_h, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box_h.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 4. Other audit referencing origin period in closed_location_ids blocks shift
        box_a = self.make_box(43)
        self.observe(box_a, 7, "15")
        self.observe(box_a, 10, "10")
        p1_a = BoxLocation.objects.create(
            box=box_a,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(9),
        )
        BoxLocation.objects.create(
            box=box_a, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=box_a.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        self._import_org()

        # Add blocking facts after import so the rows start as established with proven periods.
        m_inside = BoxMovement.objects.create(
            box=box_m,
            from_thermal_zone=self.zone15,
            to_thermal_zone=self.zone20,
            moved_at=noon(week_monday(8)),
        )
        r_m = self._row(box_m)
        res_m = self._correct_preview(
            box_m,
            r_m.source_key,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
        )
        self.assertEqual(res_m.status_code, 409)
        self.assertEqual(
            res_m.json()["code"], "reconstructed_movement_chronology_conflict"
        )
        self.assertEqual(res_m.json()["blocking_movement"]["id"], m_inside.pk)
        m_inside.delete()
        BoxMovement.objects.create(
            box=box_m,
            from_thermal_zone=self.zone15,
            to_thermal_zone=self.zone10,
            moved_at=p1_m.ends_at,
        )
        res_m2 = self._correct_preview(
            box_m,
            r_m.source_key,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
        )
        self.assertEqual(res_m2.status_code, 409)
        self.assertEqual(
            res_m2.json()["code"], "reconstructed_movement_period_unproven"
        )

        # Real deactivation audit at Mon(W8) noon (between target Mon(W8) 00:00 and boundary Mon(W9) 00:00)
        BoxLocation.objects.filter(box=box_lc).delete()
        p1_lc = BoxLocation.objects.create(
            box=box_lc,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
        )
        Box.objects.filter(pk=box_lc.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )
        box_lc.refresh_from_db()
        with patch("django.utils.timezone.now", return_value=noon(week_monday(8))):
            deactivate_box(box=box_lc, user=self.admin, reason="Synthetic stop")
        lc_audit = AuditLog.objects.filter(
            organization=self.org,
            object_type="box",
            metadata__box_id=box_lc.pk,
            metadata__transition="active->inactive",
        ).get()
        # Restore the proven period pair while keeping the real deactivation audit at Mon(W8) noon.
        BoxLocation.objects.filter(pk=p1_lc.pk).update(ends_at=week_instant(9))
        p2_lc = BoxLocation.objects.create(
            box=box_lc, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        ReconstructedBoxMovement.objects.filter(box=box_lc).update(
            origin_location_id=p1_lc.pk, destination_location_id=p2_lc.pk
        )
        Box.objects.filter(pk=box_lc.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        r_lc = self._row(box_lc)
        res_lc = self._correct_preview(
            box_lc,
            r_lc.source_key,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
        )
        self.assertEqual(res_lc.status_code, 409)
        self.assertEqual(res_lc.json()["code"], "movement_lifecycle_barrier")
        self.assertEqual(res_lc.json()["blocking_event"]["audit_id"], lc_audit.pk)

        HistoricalBoxMovement.objects.create(
            box=box_h,
            iso_year=2026,
            iso_week=8,
            from_thermal_zone=self.zone15,
            to_thermal_zone=self.zone10,
            origin_location=p1_h,
            destination_location=p2_h,
            candidate_key="c" * 64,
            plan_fingerprint="d" * 64,
        )
        r_h = self._row(box_h)
        res_h = self._correct_preview(
            box_h,
            r_h.source_key,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
        )
        self.assertEqual(res_h.status_code, 409)
        self.assertEqual(res_h.json()["code"], "movement_historical_evidence")

        # Real deactivation audit closing p1_a outside [Mon(W8), Mon(W9)] triggers
        # the audit-reference guard rather than the lifecycle-barrier check.
        BoxLocation.objects.filter(box=box_a).exclude(pk=p1_a.pk).delete()
        BoxLocation.objects.filter(pk=p1_a.pk).update(ends_at=None)
        Box.objects.filter(pk=box_a.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )
        box_a.refresh_from_db()
        with patch("django.utils.timezone.now", return_value=noon(week_monday(11))):
            deactivate_box(box=box_a, user=self.admin, reason="Later stop")
        BoxLocation.objects.filter(pk=p1_a.pk).update(ends_at=week_instant(9))
        p2_a = BoxLocation.objects.create(
            box=box_a, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        ReconstructedBoxMovement.objects.filter(box=box_a).update(
            origin_location_id=p1_a.pk, destination_location_id=p2_a.pk
        )
        Box.objects.filter(pk=box_a.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        r_a = self._row(box_a)
        res_a = self._correct_preview(
            box_a,
            r_a.source_key,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
        )
        self.assertEqual(res_a.status_code, 409)
        self.assertEqual(res_a.json()["code"], "movement_removal_reference_unproven")

    def test_unpaired_removal_checks_the_next_departure(self):
        def unpaired(number):
            box = self.make_box(number)
            self.observe(box, 7, "15")
            self.observe(box, 8, "10")
            return box

        review, represented, recorded, historical, unrelated = (
            unpaired(number) for number in range(60, 65)
        )
        for box in (review, represented):
            self.observe(box, 10, "20")
            BoxMovement.objects.create(
                box=box,
                from_thermal_zone=self.zone10,
                to_thermal_zone=self.zone20 if box == represented else self.zone0,
                moved_at=noon(week_monday(10)),
            )
        for box, origin in ((recorded, self.zone10), (unrelated, self.zone0)):
            BoxMovement.objects.create(
                box=box,
                from_thermal_zone=origin,
                to_thermal_zone=self.zone20,
                moved_at=noon(week_monday(10)),
            )
        origin = BoxLocation.objects.create(
            box=historical,
            thermal_zone=self.zone10,
            starts_at=week_instant(9),
            ends_at=week_instant(10),
        )
        destination = BoxLocation.objects.create(
            box=historical,
            thermal_zone=self.zone20,
            starts_at=week_instant(10),
        )
        HistoricalBoxMovement.objects.create(
            box=historical,
            iso_year=2026,
            iso_week=10,
            from_thermal_zone=self.zone10,
            to_thermal_zone=self.zone20,
            origin_location=origin,
            destination_location=destination,
            candidate_key="a" * 64,
            plan_fingerprint="b" * 64,
        )
        self._import_org()
        self.assertEqual(self._row(review, 1).status, "review")
        self.assertEqual(self._row(represented, 1).status, "already_represented")
        for box in (review, represented, recorded, historical):
            with self.subTest(box=box.pk):
                row = self._row(box)
                self.assertEqual(row.status, "established")
                self.assertIsNone(row.origin_location_id)
                response = self._remove_preview(box, row.source_key)
                self.assertEqual(response.status_code, 409, response.content)
                self.assertEqual(
                    response.json()["code"], "reconstructed_movement_period_unproven"
                )
                row.refresh_from_db()
                self.assertFalse(row.is_removed)
        self._do_remove(unrelated, self._row(unrelated))

    def test_undone_edits_cannot_be_replayed(self):
        self.observe(self.box, 7, "15")
        self.observe(self.box, 10, "10")
        self._import_org()
        row = self._row(self.box)
        start, end = week_monday(8).isoformat(), week_monday(9).isoformat()
        for edit, apply in (
            (
                lambda: self._do_remove(self.box, row),
                lambda fp: self._remove_apply(self.box, row.source_key, fp),
            ),
            (
                lambda: self._do_correct(self.box, row, start, end),
                lambda fp: self._correct_apply(
                    self.box, row.source_key, start, end, fp
                ),
            ),
        ):
            with self.subTest(edit=edit):
                preview, receipt = edit()
                fingerprint = preview["fingerprint"]
                replay = apply(fingerprint)
                self.assertEqual(replay.status_code, 200)
                self.assertTrue(replay.json()["replayed"])
                self.assertEqual(replay.json()["receipt_id"], receipt["receipt_id"])
                self._do_undo(self.box, receipt["receipt_id"])
                count = AuditLog.objects.count()
                stale = apply(fingerprint)
                self.assertEqual(stale.status_code, 409, stale.content)
                self.assertEqual(
                    stale.json()["code"], "reconstructed_movement_edit_stale"
                )
                self.assertEqual(AuditLog.objects.count(), count)

    def test_unpaired_abc_origin_update_and_undo(self):
        # Unpaired A -> B followed by unpaired B -> C: B -> C leaves from A, undo restores both
        box_u = self.make_box(44)
        self.observe(box_u, 7, "15")
        self.observe(box_u, 8, "10")
        self.observe(box_u, 9, "20")
        Box.objects.filter(pk=box_u.pk).update(status=Box.Status.ACTIVE)
        self._import_org()

        u1, u2 = self._row(box_u, 0), self._row(box_u, 1)
        prev_u, app_u = self._do_remove(box_u, u1)
        self.assertEqual(prev_u["next_movement"]["source"], "reconstructed")
        self.assertEqual(prev_u["next_movement"]["effect"], "origin_changed")
        self.assertEqual(
            prev_u["next_movement"]["from_location"]["after"]["id"], self.zone15.pk
        )
        u2.refresh_from_db()
        self.assertEqual(u2.from_thermal_zone_id, self.zone15.pk)
        self.assertEqual(u2.imported_from_thermal_zone_id, self.zone10.pk)
        self._assert_clean_health()

        self._do_undo(box_u, app_u["receipt_id"])
        u1.refresh_from_db()
        u2.refresh_from_db()
        self.assertFalse(u1.is_removed)
        self.assertEqual(u2.from_thermal_zone_id, self.zone10.pk)
        self._assert_clean_health()

    def test_unproven_recorded_next_movement_is_refused(self):
        # Paired A -> B followed by recorded B -> C with unproven destination period -> refused
        box_r = self.make_box(45)
        self.observe_pair(box_r)
        BoxLocation.objects.create(
            box=box_r,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        p2_r = BoxLocation.objects.create(
            box=box_r,
            thermal_zone=self.zone10,
            starts_at=week_instant(8),
            ends_at=noon(week_monday(10)),
        )
        m_bad = BoxMovement.objects.create(
            box=box_r,
            from_thermal_zone=self.zone10,
            to_thermal_zone=self.zone20,
            origin_location=p2_r,
            moved_at=noon(week_monday(10)),
        )
        Box.objects.filter(pk=box_r.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone20
        )
        self._import_org()

        r_bad = self._row(box_r)
        refused = self._remove_preview(box_r, r_bad.source_key)
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(
            refused.json()["code"], "reconstructed_movement_period_unproven"
        )
        self.assertEqual(refused.json()["blocking_movement"]["id"], m_bad.pk)

    # --- Box lifecycle states: inactive, moved, repaired, donated, merged ---

    def test_inactive_box_removal_keeps_deactivation_and_undo_blocks_after_repair_or_move(
        self,
    ):
        # 1. Inactive box: P2 closed by deactivation -> remove keeps deactivation, undo allowed
        box = self.make_box(21)
        self.observe_pair(box)
        p1 = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(8),
        )
        p2 = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone10, starts_at=week_instant(8)
        )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        box.refresh_from_db()
        with patch("django.utils.timezone.now", return_value=noon(week_monday(10))):
            deactivate_box(box=box, user=self.admin, reason="Stopped")
        self._import_org()
        row = self._row(box)

        prev, app = self._do_remove(box, row)
        self.assertIsNotNone(prev["deactivation_kept"])
        self.assertFalse(prev["current_location"]["changed"])
        p1.refresh_from_db()
        self.assertEqual(p1.ends_at, noon(week_monday(10)))
        self.assertFalse(BoxLocation.objects.filter(pk=p2.pk).exists())
        self._assert_clean_health()

        # Repair inactive status on the box -> undo of stored removal is now REFUSED!
        stop_audit = AuditLog.objects.filter(
            organization=self.org,
            object_type="box",
            metadata__box_id=box.pk,
            metadata__transition="active->inactive",
        ).get()
        repair_plan = plan_inactive_status_repair(
            organization_id=self.org.pk,
            box_id=box.pk,
            stop_audit_id=stop_audit.pk,
            operation="cancel_deactivation",
            actor_id=self.admin.pk,
        )
        apply_inactive_status_repair(
            organization_id=self.org.pk,
            box_id=box.pk,
            stop_audit_id=stop_audit.pk,
            operation="cancel_deactivation",
            actor_id=self.admin.pk,
            expected_fingerprint=repair_plan["fingerprint"],
        )
        refused = self._undo_preview(box, app["receipt_id"])
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(
            refused.json()["code"], "reconstructed_movement_undo_dependency_changed"
        )

    def test_box_moved_refuses_undo_and_donated_or_merged_refuses_all_edits(self):
        # 1. Box moved after period-merging removal -> undo refused
        box = self.make_box(22)
        self.observe_pair(box)
        self.period_pair(box)
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        self._import_org()
        row = self._row(box)
        _, app = self._do_remove(box, row)
        box.refresh_from_db()
        move_box_to_thermal_zone(
            box=box,
            thermal_zone=self.zone20,
            moved_at=noon(week_monday(11)),
            user=self.admin,
            notes="Move after removal",
        )
        refused = self._undo_preview(box, app["receipt_id"])
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(
            refused.json()["code"], "reconstructed_movement_undo_dependency_changed"
        )
        self.assertEqual(refused.json()["reason_code"], "history_revision_changed")

        # 2. Donated (transferred) box -> 409 box_transferred on remove/correct/undo
        donated = self.make_box(23)
        identity = BoxGlobalIdentity.objects.create()
        Box.objects.filter(pk=donated.pk).update(
            global_identity=identity, status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )
        donated.refresh_from_db()
        self.observe_pair(donated)
        # Re-seed stored row for donated box manually in this already-imported org
        from .historical_location_transitions import project_historical_transitions

        (tr,) = project_historical_transitions(
            organization_id=self.org.pk, box_ids=[donated.pk]
        )
        donated_row = ReconstructedBoxMovement.from_projection(self.org.pk, tr)
        donated_row.save()
        _, donated_app = self._do_remove(donated, donated_row)

        # Now donate the box
        other_strain = self.make_strain(self.other, number=3)
        receiver = self.make_box(23, strain=other_strain)
        Box.objects.filter(pk=receiver.pk).update(global_identity=identity)
        ep = enroll_origin_box(organization=self.org, box=donated)
        append_ownership_episode(
            identity=ep.identity,
            organization=self.other,
            local_box=receiver,
            handoff_at=datetime(2026, 3, 20, tzinfo=UTC),
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        Box.objects.filter(pk=donated.pk).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        for resp in (
            self._remove_preview(donated, donated_row.source_key),
            self._correct_preview(
                donated,
                donated_row.source_key,
                week_monday(7).isoformat(),
                week_monday(8).isoformat(),
            ),
            self._undo_preview(donated, donated_app["receipt_id"]),
        ):
            self.assertEqual(resp.status_code, 409)
            self.assertEqual(resp.json()["code"], "box_transferred")

        # 3. Merged box -> 404
        merged = self.make_box(24)
        Box.objects.filter(pk=merged.pk).update(
            merged_into=box, status=Box.Status.INACTIVE
        )
        self.assertEqual(
            self._remove_preview(merged, donated_row.source_key).status_code, 404
        )

    def test_stale_preview_refused_after_concurrent_change(self):
        box = self.make_box(25)
        self.observe(box, 7, "15")
        self.observe(box, 10, "10")
        Box.objects.filter(pk=box.pk).update(status=Box.Status.ACTIVE)
        self._import_org()
        row = self._row(box)

        rem_preview = self._remove_preview(box, row.source_key).json()
        # Apply a correction first, making the removal preview stale
        self._do_correct(
            box, row, week_monday(8).isoformat(), week_monday(10).isoformat()
        )
        stale = self._remove_apply(box, row.source_key, rem_preview["fingerprint"])
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()["code"], "reconstructed_movement_edit_stale")

    # --- Reader by reader after remove, correct, undo + journals + drift + query budgets ---

    def test_every_reader_and_journals_reflect_correct_remove_and_undo(self):
        # Unpaired established box (W7 15 °C -> W10 10 °C) so it affects ALL readers:
        # Details (box_history), zone history & summary, box setpoints, Overview,
        # family charts, effective history / temperature preview!
        parent = self.make_box(30)
        BoxLocation.objects.create(
            box=parent, thermal_zone=self.zone15, starts_at=week_instant(6)
        )
        Box.objects.filter(pk=parent.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )
        box = self.make_box(31)
        self.observe(box, 7, "15")
        self.observe(box, 10, "10")
        Box.objects.filter(pk=box.pk).update(status=Box.Status.ACTIVE)
        # Paired box for box_setpoint_weeks verification alongside the unpaired box.
        setpoint_box = self.make_box(32)
        self.observe(setpoint_box, 7, "15")
        self.observe(setpoint_box, 10, "10")
        BoxLocation.objects.create(
            box=setpoint_box,
            thermal_zone=self.zone15,
            starts_at=week_instant(6),
            ends_at=week_instant(9),
        )
        BoxLocation.objects.create(
            box=setpoint_box, thermal_zone=self.zone10, starts_at=week_instant(9)
        )
        Box.objects.filter(pk=setpoint_box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )
        BoxLineage.objects.create(parent_box=parent, child_box=box)
        self._import_org()
        row = self._row(box)
        sp_row = self._row(setpoint_box)

        def snapshot_all_readers():
            history = self.api.get(
                reverse("api_box_history", args=[box.pk]), **self._headers()
            ).json()["historical_transitions"]
            zone_hist = self.api.get(
                reverse("api_thermal_zone_history", args=[self.zone15.pk]),
                **self._headers(),
            ).json()["results"]
            zone_sides = read_zone_history_rows(zone=self.zone15)
            setpoints = box_setpoint_weeks(setpoint_box)
            overview = self.api.get(
                reverse("api_overview_active_boxes"),
                {"complete_history": "1", "reference_date": REF_DATE.isoformat()},
                **self._headers(),
            ).json()["results"]
            ov_box = next(item for item in overview if item["id"] == box.pk)
            family = self.api.get(
                reverse("api_box_lineage_charts", args=[parent.pk]),
                {"box_ids": str(box.pk), "reference_date": REF_DATE.isoformat()},
                **self._headers(),
            ).json()["results"][0]
            eff_source = load_box_source_history(
                organization_id=self.org.pk, box_id=box.pk
            )
            eff_preview = preview_box_history(
                actor=self.admin,
                organization_id=self.org.pk,
                box_id=box.pk,
                start=PREVIEW_START,
                end=PREVIEW_END,
            )
            eff_temp = preview_box_temperature(
                organization_id=self.org.pk,
                box_id=setpoint_box.pk,
                start=PREVIEW_START,
                end=PREVIEW_END,
            )
            return {
                "direct": read_reconstructed_movements(
                    organization_id=self.org.pk, box_ids=[box.pk]
                ),
                "by_box": read_reconstructed_movements_by_box(
                    organization_ids=[self.org.pk], boxes=[box]
                ).get(box.pk, []),
                "history": history,
                "zone_hist": [
                    r for r in zone_hist if r.get("transition_id") == row.source_key
                ],
                "zone_sides": [
                    r for r in zone_sides if r.get("transition_id") == row.source_key
                ],
                "setpoints": setpoints,
                "overview_transitions": ov_box["historical_transitions"],
                "family_transitions": family["historical_transitions"],
                "eff_events": [
                    e for e in eff_source.events if e.identity.key == row.source_key
                ],
                "eff_preview_keys": [
                    e.identity.key for e in eff_preview.before.history.events
                ],
                "eff_temp": eff_temp,
            }

        baseline = snapshot_all_readers()
        self.assertEqual(len(baseline["direct"]), 1)
        self.assertEqual(len(baseline["zone_sides"]), 1)
        self.assertEqual(
            baseline["zone_sides"][0]["historical_interval"]["from_iso_week"], 7
        )
        self.assertEqual(
            baseline["zone_sides"][0]["historical_interval"]["to_iso_week"], 10
        )

        # 1. CORRECT to single week W8 ([Mon(W8), Mon(W9))) on both boxes
        _, app_corr = self._do_correct(
            box,
            row,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
            reason="Notebook W8",
        )
        _, sp_corr = self._do_correct(
            setpoint_box,
            sp_row,
            week_monday(8).isoformat(),
            week_monday(9).isoformat(),
            reason="Notebook W8",
        )
        after_corr = snapshot_all_readers()
        for key in (
            "direct",
            "by_box",
            "history",
            "overview_transitions",
            "family_transitions",
        ):
            self.assertEqual(
                after_corr[key][0]["interval"]["starts_on"], week_monday(8).isoformat()
            )
            self.assertEqual(
                after_corr[key][0]["interval"]["ends_before"],
                week_monday(9).isoformat(),
            )
        self.assertEqual(
            after_corr["zone_sides"][0]["historical_interval"]["from_iso_week"], 8
        )
        self.assertEqual(
            after_corr["zone_sides"][0]["historical_interval"]["to_iso_week"], 8
        )
        self.assertEqual(
            after_corr["zone_hist"][0]["historical_interval"]["from_iso_week"], 8
        )
        self.assertEqual(
            after_corr["eff_events"][0].details["from_iso_week"], [2026, 8]
        )
        self.assertEqual(after_corr["eff_events"][0].details["to_iso_week"], [2026, 8])
        self.assertNotEqual(after_corr["setpoints"], baseline["setpoints"])
        self._assert_clean_health()

        # 2. UNDO correction -> every reader returns to exact baseline!
        self._do_undo(box, app_corr["receipt_id"])
        self._do_undo(setpoint_box, sp_corr["receipt_id"])
        after_undo_corr = snapshot_all_readers()
        for key in (
            "direct",
            "by_box",
            "history",
            "zone_sides",
            "setpoints",
            "overview_transitions",
            "family_transitions",
        ):
            self.assertEqual(
                after_undo_corr[key],
                baseline[key],
                f"Reader {key} diverged after undo correct",
            )
        self._assert_clean_health()

        # 3. REMOVE on both boxes
        _, app_rem = self._do_remove(box, row, reason="False reading")
        _, sp_rem = self._do_remove(setpoint_box, sp_row, reason="False reading")
        after_rem = snapshot_all_readers()
        for key in (
            "direct",
            "by_box",
            "history",
            "zone_hist",
            "zone_sides",
            "overview_transitions",
            "family_transitions",
            "eff_events",
        ):
            self.assertEqual(
                after_rem[key], [], f"Reader {key} still returned removed row"
            )
        self.assertNotIn(row.source_key, after_rem["eff_preview_keys"])
        # Without the transition and with merged period, setpoint stays at zone15 (no zone10 setpoint!)
        self.assertFalse(
            any(pt["zone_id"] == self.zone10.pk for pt in after_rem["setpoints"])
        )
        self._assert_clean_health()

        # 4. UNDO remove -> every reader returns to exact baseline!
        self._do_undo(box, app_rem["receipt_id"])
        self._do_undo(setpoint_box, sp_rem["receipt_id"])
        after_undo_rem = snapshot_all_readers()
        for key in (
            "direct",
            "by_box",
            "history",
            "zone_sides",
            "setpoints",
            "overview_transitions",
            "family_transitions",
        ):
            self.assertEqual(
                after_undo_rem[key],
                baseline[key],
                f"Reader {key} diverged after undo remove",
            )
        self._assert_clean_health()

        # 4. Journals: Admin journal, Personal journal, and Box "Journal" tab (modifications)
        expected_codes = {REMOVAL_EVENT, CORRECTION_EVENT, UNDO_EVENT}
        for route_name, args in (
            ("api_account_audit_journal", []),
            ("api_profile_journal", []),
            ("api_box_modifications", [box.pk]),
        ):
            resp = self.api.get(
                reverse(route_name, args=args), {"period": "all"}, **self._headers()
            )
            self.assertEqual(resp.status_code, 200, resp.content)
            rows = resp.json()["results"]
            seen = {item["action_code"] for item in rows}
            self.assertTrue(
                expected_codes <= seen,
                f"{route_name} missing codes: {expected_codes - seen}",
            )
            corr_row = next(
                item for item in rows if item["action_code"] == CORRECTION_EVENT
            )
            self.assertTrue(corr_row["comparison"]["available"])

        # 5. Real post-import source mutation STILL triggers drift even on an Admin-edited box!
        self._do_remove(box, row)
        self._do_remove(setpoint_box, sp_row)
        self._assert_clean_health()
        ThermalZone.objects.filter(pk=self.zone10.pk).update(target_temperature_c=9)
        drift = self._data_health_check("reconstructed_movement_source_drift")
        self.assertGreaterEqual(drift["count"], 1)

    def test_fixed_query_counts_as_boxes_scale(self):
        boxes = []
        for idx in range(1, 9):
            b = self.make_box(60 + idx)
            self.observe_pair(b)
            Box.objects.filter(pk=b.pk).update(status=Box.Status.ACTIVE)
            boxes.append(b)
        self._import_org()
        # Mark half removed so removed-row filtering is exercised at scale
        for b in boxes[:4]:
            self._do_remove(b, self._row(b))

        with CaptureQueriesContext(connection) as q1:
            read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk], boxes=boxes[:1]
            )
        with CaptureQueriesContext(connection) as q8:
            read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk], boxes=boxes
            )
        self.assertEqual(len(q1), len(q8))
        self.assertEqual(len(q8), 2)

        with CaptureQueriesContext(connection) as z1:
            read_zone_history_rows(zone=self.zone15)
        self.assertEqual(len(z1), 2)
