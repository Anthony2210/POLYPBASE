from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization

from .inactive_status_receipts import EVENT
from .inactive_status_repair_api import explain_plan
from .inactive_status_repairs import plan_inactive_status_repair
from .models import Box, BoxLocation, BoxMovement, ThermalZone
from .services import move_box_to_thermal_zone, qualify_pending_box
from .test_inactive_status_repairs import RepairFixture, instant

WRITES = ("INSERT", "UPDATE", "DELETE")


class RepairRouteFixture(RepairFixture):
    def setUp(self):
        super().setUp()
        self.technician = get_user_model().objects.create_user(
            username="repair-technician", email="repair-technician@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.org,
            user=self.technician,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        self.client.force_login(self.actor)

    def url(self, name, box=None):
        return reverse(
            f"api_box_inactive_status_repair{name}", args=[(box or self.box).pk]
        )

    def headers(self, org=None):
        return {"HTTP_X_ORGANIZATION_ID": str((org or self.org).pk)}

    def options(self, **kwargs):
        return self.client.get(self.url("s"), **self.headers(), **kwargs)

    def preview(self, stop, operation, **params):
        return self.client.get(
            self.url("_preview"),
            {"stop_audit_id": stop.pk, "operation": operation, **params},
            **self.headers(),
        )

    def post(self, body, *, box=None, org=None):
        return self.client.post(
            self.url("_apply", box),
            data=body,
            content_type="application/json",
            **self.headers(org),
        )

    def apply(self, stop, operation, **params):
        preview = self.preview(stop, operation, **params)
        self.assertEqual(preview.status_code, 200, preview.content)
        body = {
            "stop_audit_id": stop.pk,
            "operation": operation,
            "expected_fingerprint": preview.json()["fingerprint"],
            **params,
        }
        return preview.json(), body, self.post(body)

    def qualify_inactive(self):
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.PENDING_REVIEW)
        with patch("django.utils.timezone.now", return_value=instant(8)):
            qualify_pending_box(
                box=self.box,
                target_status=Box.Status.INACTIVE,
                user=self.actor,
                reason_missing_from_history=True,
            )
        return AuditLog.objects.latest("pk")

    def receipts(self):
        return AuditLog.objects.filter(metadata__event=EVENT)


def location(zone):
    return {"id": zone.pk, "name": zone.name}


class InactiveStatusRepairRouteCaseTests(RepairRouteFixture, TestCase):
    def test_terminal_cancel_previews_without_writing_and_applies_once(self):
        stop = self.deactivate()
        options = self.options()
        self.assertEqual(options.status_code, 200, options.content)
        self.assertEqual(
            options.json()["results"],
            [
                {
                    "audit_id": stop.pk,
                    "transition": "active->inactive",
                    "date": "2026-09-08",
                    "operations": ["cancel_deactivation", "extend_to_date"],
                }
            ],
        )
        audits = AuditLog.objects.count()
        with CaptureQueriesContext(connection) as queries:
            preview = self.preview(stop, "cancel_deactivation")
        self.assertEqual(preview.status_code, 200, preview.content)
        self.assertFalse(
            [q["sql"] for q in queries if q["sql"].lstrip().upper().startswith(WRITES)]
        )
        self.assertEqual(AuditLog.objects.count(), audits)
        self.assertEqual(preview["Cache-Control"], "no-store")
        plan = preview.json()
        self.assertEqual(
            plan["status"],
            {
                "before": {
                    "status": "inactive",
                    "location": None,
                    "deactivated_on": "2026-09-08",
                    "stop_reason": "Incorrect",
                    "stop_reason_missing_from_history": False,
                },
                "after": {
                    "status": "active",
                    "location": location(self.zone),
                    "deactivated_on": None,
                    "stop_reason": "",
                    "stop_reason_missing_from_history": False,
                },
            },
        )
        self.assertEqual(
            plan["events"],
            [
                {
                    "audit_id": stop.pk,
                    "transition": "active->inactive",
                    "at": instant(8).isoformat(),
                    "effect": "removed",
                    "after": None,
                }
            ],
        )
        self.assertEqual(plan["periods"][0]["effect"], "changed")
        self.assertEqual(plan["periods"][0]["after"]["ends_at"], None)
        self.assertEqual(plan["movements"], [])

        _, body, applied = self.apply(stop, "cancel_deactivation")
        self.assertEqual(applied.status_code, 200, applied.content)
        self.assertIs(applied.json()["replayed"], False)
        receipt = self.receipts().get()
        self.assertEqual(applied.json()["receipt_id"], receipt.pk)
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        revision = self.box.movement_history_revision

        repeated = self.post(body)
        self.assertEqual(repeated.status_code, 200, repeated.content)
        self.assertEqual(repeated.json(), {**applied.json(), "replayed": True})
        self.assertEqual(self.receipts().count(), 1)
        self.box.refresh_from_db()
        self.assertEqual(self.box.movement_history_revision, revision)
        self.assertEqual(self.options().json()["results"], [])

    def test_pair_minutes_apart_then_later_move_joins_and_relinks(self):
        stop = self.deactivate()
        reactivation = self.reactivate(self.zone)
        departure = self.depart(self.other)
        departure.refresh_from_db()  # The stored instant, as the plan reads it.
        resume = AuditLog.objects.get(metadata__transition="inactive->active")
        self.assertEqual(
            self.options().json()["results"],
            [
                {
                    "audit_id": stop.pk,
                    "transition": "active->inactive",
                    "date": "2026-09-08",
                    "operations": ["cancel_pair"],
                }
            ],
        )
        refused = self.preview(stop, "cancel_deactivation")
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(
            refused.json()["code"], "inactive_repair_pair_required", refused.content
        )
        self.assertEqual(
            refused.json()["blocking_event"],
            {
                "audit_id": resume.pk,
                "transition": "inactive->active",
                "date": "2026-09-08",
            },
        )

        plan, _, applied = self.apply(stop, "cancel_pair")
        self.assertEqual(
            [(row["audit_id"], row["effect"]) for row in plan["events"]],
            [(stop.pk, "removed"), (resume.pk, "removed")],
        )
        self.assertEqual(
            [row["effect"] for row in plan["periods"]], ["changed", "removed"]
        )
        self.assertEqual(
            plan["periods"][0]["after"]["ends_at"], departure.moved_at.isoformat()
        )
        reactivation_change, departure_change = plan["movements"]
        self.assertEqual(
            (reactivation_change["role"], reactivation_change["effect"]),
            ("reactivation", "removed"),
        )
        self.assertEqual(reactivation_change["before"]["id"], reactivation.pk)
        self.assertEqual(
            (departure_change["role"], departure_change["effect"]),
            ("next_departure", "relinked"),
        )
        self.assertEqual(
            departure_change["after"],
            {
                "id": departure.pk,
                "kind": "ordinary",
                "moved_at": departure.moved_at.isoformat(),
                "date": "2026-09-15",
                "from_location": location(self.zone),
                "to_location": location(self.other),
                "note": "Keep this note",
            },
        )
        self.assertEqual(departure_change["before"], departure_change["after"])
        self.assertEqual(plan["status"]["after"]["location"], location(self.other))
        self.assertEqual(applied.status_code, 200, applied.content)
        departure.refresh_from_db()
        self.assertEqual(departure.moved_at, instant(15))
        self.assertEqual(departure.origin_location_id, self.period.pk)
        self.assertFalse(self.box.movements.filter(pk=reactivation.pk).exists())

    def test_pair_in_another_location_keeps_the_move_on_its_recorded_day(self):
        stop = self.deactivate()
        reactivation = self.reactivate(self.other)
        plan, _, applied = self.apply(stop, "cancel_pair")
        (change,) = plan["movements"]
        self.assertEqual(change["effect"], "reclassified")
        self.assertEqual(change["before"]["kind"], "reactivation")
        self.assertIsNone(change["before"]["from_location"])
        self.assertEqual(
            change["after"],
            {
                **change["before"],
                "kind": "ordinary",
                "from_location": location(self.zone),
            },
        )
        self.assertEqual(change["after"]["date"], "2026-09-08")
        self.assertEqual(applied.status_code, 200, applied.content)
        reactivation.refresh_from_db()
        self.assertEqual(reactivation.kind, BoxMovement.Kind.ORDINARY)

    def test_qualification_needs_a_location_of_this_institution(self):
        stop = self.qualify_inactive()
        self.assertEqual(
            self.options().json()["results"][0]["operations"], ["qualify_active"]
        )
        foreign = ThermalZone.objects.create(
            organization=Organization.objects.create(name="Foreign repair lab"),
            name="Foreign secret room",
        )
        for zone_id in (foreign.pk, 0):
            refused = self.preview(stop, "qualify_active", zone_id=zone_id)
            self.assertEqual(refused.status_code, 400)
            self.assertEqual(
                refused.json(),
                {
                    "code": "inactive_repair_zone_invalid",
                    "detail": "Choose an active location in this institution.",
                },
            )
        for zone_id in ("abc", "-1", "1.5"):
            invalid = self.preview(stop, "qualify_active", zone_id=zone_id)
            self.assertEqual(invalid.json()["code"], "inactive_repair_invalid")
        self.assertEqual(
            self.preview(stop, "qualify_active").json()["code"],
            "inactive_repair_invalid",
        )
        plan, _, applied = self.apply(stop, "qualify_active", zone_id=self.other.pk)
        self.assertEqual(
            plan["events"][0]["after"],
            {"transition": "pending_review->active", "at": "2026-09-08T00:00:00+00:00"},
        )
        (period,) = plan["periods"]
        self.assertEqual(period["effect"], "created")
        self.assertEqual(period["after"]["location"], location(self.other))
        self.assertEqual(applied.status_code, 200, applied.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, self.other.pk)

    def test_qualification_is_not_listed_without_an_active_location(self):
        stop = self.qualify_inactive()
        ThermalZone.objects.filter(organization=self.org).update(is_active=False)
        self.assertEqual(self.options().json()["results"], [])
        self.assertEqual(
            self.preview(stop, "qualify_active", zone_id=self.zone.pk).json()["code"],
            "inactive_repair_zone_invalid",
        )

    def test_extension_dates_are_validated_and_name_the_blocking_record(self):
        stop = self.deactivate()
        for end_on in ("2026-09-31", "11/09/2026", "20260911", ""):
            invalid = self.preview(stop, "extend_to_date", end_on=end_on)
            self.assertEqual(invalid.status_code, 400, end_on)
            self.assertEqual(invalid.json()["code"], "inactive_repair_invalid")
        with patch(
            "apps.cultures.inactive_status_repairs.timezone.localdate",
            return_value=instant(20).date(),
        ):
            for end_on in ("2026-09-08", "2026-09-21"):
                refused = self.preview(stop, "extend_to_date", end_on=end_on)
                self.assertEqual(refused.status_code, 400)
                self.assertEqual(
                    refused.json(),
                    {
                        "code": "inactive_repair_end_invalid",
                        "detail": "Choose a later end date no later than today.",
                        "stopped_on": "2026-09-08",
                        "latest_end_on": "2026-09-20",
                    },
                )
        record = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=instant(12).date(),
            polyp_count=0,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
        )
        refused = self.preview(stop, "extend_to_date", end_on="2026-09-11")
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["code"], "inactive_repair_record_conflict")
        self.assertEqual(
            refused.json()["blocking_record"],
            {
                "id": record.pk,
                "date": "2026-09-12",
                "week_start": "2026-09-07",
                "temporal_precision": "exact_date",
            },
        )
        record.delete()
        plan, _, applied = self.apply(stop, "extend_to_date", end_on="2026-09-11")
        self.assertEqual(plan["status"]["after"]["deactivated_on"], "2026-09-11")
        self.assertEqual(
            plan["periods"][0]["after"]["ends_at"], "2026-09-12T00:00:00+02:00"
        )
        self.assertEqual(applied.status_code, 200, applied.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.deactivated_on, instant(11).date())

    def test_occupied_reactivation_week_uses_the_week_conflict_fields(self):
        early = move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.other,
            moved_at=instant(7),
            user=self.actor,
            notes="",
        )
        stop = self.deactivate()
        self.reactivate(self.zone)
        refused = self.preview(stop, "cancel_pair")
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(
            refused.json(),
            {
                "code": "box_movement_week_conflict",
                "detail": "The reactivation week already contains a movement.",
                "conflicting_movement_id": early.pk,
                "iso_week_start": "2026-09-07",
                "iso_year": 2026,
                "iso_week": 37,
                "blocking_movement": {
                    "id": early.pk,
                    "kind": "ordinary",
                    "date": "2026-09-07",
                },
            },
        )

    def test_later_movement_is_named_with_its_date(self):
        stop = self.deactivate()
        BoxLocation.objects.filter(pk=self.period.pk).update(ends_at=instant(8))
        blocker = BoxMovement.objects.create(
            box=self.box,
            kind=BoxMovement.Kind.UNCLASSIFIED,
            moved_at=instant(10),
            to_thermal_zone=self.other,
            user=self.actor,
        )
        refused = self.preview(stop, "cancel_deactivation")
        self.assertEqual(refused.status_code, 409, refused.content)
        self.assertEqual(refused.json()["code"], "inactive_repair_movement_conflict")
        self.assertEqual(
            refused.json()["blocking_movement"],
            {"id": blocker.pk, "kind": "unclassified", "date": "2026-09-10"},
        )
        self.assertNotIn("movement_id", refused.json())


class InactiveStatusRepairRouteAccessTests(RepairRouteFixture, TestCase):
    def test_other_roles_and_missing_context_are_refused_on_every_route(self):
        stop = self.deactivate()
        plan = plan_inactive_status_repair(
            **self.selection(stop, "cancel_deactivation")
        )
        body = {
            "stop_audit_id": stop.pk,
            "operation": "cancel_deactivation",
            "expected_fingerprint": plan["fingerprint"],
        }
        self.client.force_login(self.technician)
        responses = [
            self.options(),
            self.preview(stop, "cancel_deactivation"),
            self.post(body),
        ]
        for response in responses:
            self.assertEqual(response.status_code, 403, response.content)
            self.assertEqual(response.json()["code"], "inactive_repair_forbidden")
        self.client.force_login(self.actor)
        missing = self.client.get(self.url("s"))
        self.assertEqual(missing.status_code, 403)
        self.client.logout()
        self.assertIn(self.options().status_code, (401, 403))
        self.assertFalse(self.receipts().exists())

    def test_another_institution_box_is_not_found(self):
        stop = self.deactivate()
        foreign_org = Organization.objects.create(name="Other repair lab")
        OrganizationMembership.objects.create(
            organization=foreign_org,
            user=self.actor,
            role=OrganizationMembership.Role.ADMIN,
        )
        stranger = get_user_model().objects.create_user(
            username="repair-stranger", email="repair-stranger@example.org"
        )
        OrganizationMembership.objects.create(
            organization=foreign_org,
            user=stranger,
            role=OrganizationMembership.Role.ADMIN,
        )
        body = {
            "stop_audit_id": stop.pk,
            "operation": "cancel_deactivation",
            "expected_fingerprint": "0" * 64,
        }
        for user in (self.actor, stranger):
            self.client.force_login(user)
            for response in (
                self.client.get(self.url("s"), **self.headers(foreign_org)),
                self.client.get(
                    self.url("_preview"),
                    {"stop_audit_id": stop.pk, "operation": "cancel_deactivation"},
                    **self.headers(foreign_org),
                ),
                self.post(body, org=foreign_org),
            ):
                self.assertEqual(response.status_code, 404, response.content)
        # A stranger cannot select the box's own institution either.
        self.client.force_login(stranger)
        self.assertEqual(self.options().status_code, 403)

    def test_platform_superuser_keeps_the_admin_override(self):
        stop = self.deactivate()
        admin = get_user_model().objects.create_superuser(
            username="repair-platform-api", email="repair-platform-api@example.org"
        )
        self.client.force_login(admin)
        _, _, applied = self.apply(stop, "cancel_deactivation")
        self.assertEqual(applied.status_code, 200, applied.content)
        self.assertEqual(self.receipts().get().user_id, admin.pk)

    def test_transferred_and_merged_boxes_are_refused(self):
        stop = self.deactivate()
        plan = plan_inactive_status_repair(
            **self.selection(stop, "cancel_deactivation")
        )
        body = {
            "stop_audit_id": stop.pk,
            "operation": "cancel_deactivation",
            "expected_fingerprint": plan["fingerprint"],
        }
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.TRANSFERRED)
        for response in (
            self.options(),
            self.preview(stop, "cancel_deactivation"),
            self.post(body),
        ):
            self.assertEqual(response.status_code, 409, response.content)
            self.assertEqual(response.json()["code"], "box_transferred")
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.INACTIVE)
        alias = Box.objects.create(
            organization=self.org,
            strain=self.box.strain,
            global_code="ARP-LAB-1.002",
            box_number="002",
            status=Box.Status.INACTIVE,
            merged_into=self.box,
        )
        self.assertEqual(self.options().json()["code"], "inactive_repair_merged")
        self.assertEqual(
            self.client.get(self.url("s", alias), **self.headers()).status_code, 404
        )
        self.assertFalse(self.receipts().exists())

    def test_stale_or_malformed_fingerprint_is_refused_without_writing(self):
        stop = self.deactivate()
        preview = self.preview(stop, "cancel_deactivation").json()
        body = {
            "stop_audit_id": stop.pk,
            "operation": "cancel_deactivation",
            "expected_fingerprint": preview["fingerprint"],
        }
        for fingerprint in (None, "", "ABC", preview["fingerprint"].upper(), 42):
            response = self.post({**body, "expected_fingerprint": fingerprint})
            self.assertEqual(response.status_code, 400, fingerprint)
            self.assertEqual(response.json()["code"], "inactive_repair_invalid")
        for broken in (
            {"stop_audit_id": str(stop.pk)},
            {"stop_audit_id": True},
            {"operation": 3},
        ):
            self.assertEqual(self.post({**body, **broken}).status_code, 400, broken)
        self.assertEqual(
            self.post({**body, "operation": "delete_everything"}).json()["code"],
            "inactive_repair_invalid",
        )
        BoxLocation.objects.filter(pk=self.period.pk).update(notes="New evidence")
        stale = self.post(body)
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(
            stale.json(),
            {
                "code": "inactive_repair_stale",
                "detail": "The repair plan changed. Preview it again.",
            },
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.INACTIVE)
        self.assertFalse(self.receipts().exists())

    def test_another_admin_repeating_a_repaired_plan_is_refused(self):
        stop = self.deactivate()
        _, body, applied = self.apply(stop, "cancel_deactivation")
        self.assertEqual(applied.status_code, 200, applied.content)
        other_admin = get_user_model().objects.create_user(
            username="repair-second-admin", email="repair-second-admin@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.org,
            user=other_admin,
            role=OrganizationMembership.Role.ADMIN,
        )
        self.client.force_login(other_admin)
        repeated = self.post(body)
        self.assertEqual(repeated.status_code, 409)
        self.assertEqual(repeated.json()["code"], "inactive_repair_stale")
        self.assertEqual(self.receipts().count(), 1)

    def test_explanation_never_names_a_location_outside_the_institution(self):
        stop = self.deactivate()
        plan = plan_inactive_status_repair(
            **self.selection(stop, "cancel_deactivation")
        )
        foreign = ThermalZone.objects.create(
            organization=Organization.objects.create(name="Hidden lab"),
            name="Hidden room",
        )
        plan["after"]["thermal_zone_id"] = foreign.pk
        plan["period_changes"][0]["after"]["thermal_zone_id"] = foreign.pk
        explained = explain_plan(self.box, plan)
        self.assertIsNone(explained["status"]["after"]["location"])
        self.assertIsNone(explained["periods"][0]["after"]["location"])
        self.assertNotIn("Hidden room", str(explained))


class InactiveStatusRepairRouteQueryTests(RepairRouteFixture, TestCase):
    def warm(self):
        # Log in and warm the session outside the budget.
        self.client.get(self.url("s"), **self.headers())

    def test_other_roles_are_refused_before_any_repair_query(self):
        stop = self.deactivate()
        self.client.force_login(self.technician)
        self.warm()
        # Session, user, language preference, organization context, box and
        # one membership read. The list then refreshes the session (savepoint,
        # update, release) like other reads; the preview never writes it.
        for request, budget in (
            (self.options, 9),
            (lambda: self.preview(stop, "cancel_deactivation"), 6),
        ):
            with self.assertNumQueries(budget):
                self.assertEqual(request().status_code, 403)

    def test_admin_route_budgets(self):
        # Pinned for a pair with a later departure. The list plans the two
        # lifecycle events against four options each; apply adds the registry,
        # box, movement and period locks, the writes and the receipt.
        stop = self.deactivate()
        self.reactivate(self.zone)
        self.depart(self.other)
        self.warm()
        with self.assertNumQueries(30):
            self.assertEqual(self.options().status_code, 200)
        with self.assertNumQueries(20):
            preview = self.preview(stop, "cancel_pair")
        self.assertEqual(preview.status_code, 200)
        body = {
            "stop_audit_id": stop.pk,
            "operation": "cancel_pair",
            "expected_fingerprint": preview.json()["fingerprint"],
        }
        with self.assertNumQueries(35):
            self.assertEqual(self.post(body).status_code, 200)
