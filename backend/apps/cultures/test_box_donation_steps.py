"""Donation proposal steps: transitions, roles, dates, replay, privacy, health."""

from datetime import date, datetime, time, timedelta
from unittest import mock
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError as ModelValidationError
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement, DailyTemperature
from apps.measurements.services import create_biological_measurement
from apps.organizations.models import Organization
from apps.taxonomy.models import GlobalStrainIdentity, Species, Strain

from . import box_donation
from .box_history import box_chart_lifecycle_events, box_history
from .data_health import run_data_health
from .data_health_plausibility import _lifecycle_transitions, check_weekly_record_gap
from .effective_history import project_history
from .effective_history_sources import load_box_source_history
from .inactive_status_repairs import (
    InactiveStatusRepairRefused,
    apply_inactive_status_repair,
    plan_inactive_status_repair,
)
from .missing_measurement_weeks import box_missing_measurement_weeks
from .models import (
    Box,
    BoxDonationProposal,
    BoxDonationTransitionReceipt,
    BoxGlobalIdentity,
    BoxLocation,
    BoxMovement,
    SubcultureEvent,
    ThermalZone,
    new_box_global_identity,
)
from .scientific_projection import project_verified_source_box_snapshot
from .services import (
    create_subculture,
    deactivate_box,
    move_box_to_thermal_zone,
    reactivate_box,
)
from .transferred_boxes import BoxTransferredError, sender_history_end
from .weekly_planning import (
    TRANSITIONS,
    _recent_transitions,
    overview_weekly_status,
    weekly_record_annotations,
)

Role = OrganizationMembership.Role
OUTGOING = reverse("api_box_donation_outgoing")
INCOMING = reverse("api_box_donation_incoming")


def detail_url(proposal_id):
    return reverse("api_box_donation_detail", args=[proposal_id])


def reverify_url(proposal_id):
    return reverse("api_box_donation_reverify", args=[proposal_id])


def accept_url(proposal_id):
    return reverse("api_box_donation_accept", args=[proposal_id])


def refuse_url(proposal_id):
    return reverse("api_box_donation_refuse", args=[proposal_id])


def handover_url(proposal_id):
    return reverse("api_box_donation_handover", args=[proposal_id])


def cancel_url(proposal_id):
    return reverse("api_box_donation_cancel", args=[proposal_id])


def not_received_url(proposal_id):
    return reverse("api_box_donation_not_received", args=[proposal_id])


class DonationStepsBase(TestCase):
    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.org_a = Organization.objects.create(name="Step Donor A", slug="step-don-a")
        cls.org_b = Organization.objects.create(
            name="Step Receiver B", slug="step-don-b"
        )
        cls.org_c = Organization.objects.create(name="Step Third C", slug="step-don-c")

        def make_user(name, first, last, *memberships, **extra):
            account = User.objects.create_user(
                username=f"step-{name}",
                first_name=first,
                last_name=last,
                email=f"{name}@example.test",
                password="pw",
                **extra,
            )
            for org, role in memberships:
                OrganizationMembership.objects.create(
                    user=account, organization=org, role=role
                )
            return account

        cls.admin_a = make_user(
            "admin-a", "SourceFirst", "SourceLast", (cls.org_a, Role.ADMIN)
        )
        cls.tech_a = make_user(
            "tech-a", "TechFirst", "TechLast", (cls.org_a, Role.LAB_TECHNICIAN)
        )
        cls.viewer_a = make_user(
            "viewer-a", "ViewFirst", "ViewLast", (cls.org_a, Role.VIEWER)
        )
        cls.admin_b = make_user(
            "admin-b", "RecvFirst", "RecvLast", (cls.org_b, Role.ADMIN)
        )
        cls.tech_b = make_user(
            "tech-b", "RecvTech", "RecvLast", (cls.org_b, Role.LAB_TECHNICIAN)
        )
        cls.viewer_b = make_user(
            "viewer-b", "RecvView", "RecvLast", (cls.org_b, Role.VIEWER)
        )
        cls.admin_c = make_user(
            "admin-c", "ThirdFirst", "ThirdLast", (cls.org_c, Role.ADMIN)
        )
        cls.dual = make_user(
            "dual",
            "DualFirst",
            "DualLast",
            (cls.org_a, Role.ADMIN),
            (cls.org_c, Role.ADMIN),
        )
        cls.root = make_user(
            "root", "RootFirst", "RootLast", is_superuser=True, is_staff=True
        )

        cls.species = Species.objects.create(scientific_name="Aurelia stepensis")
        cls.strain = Strain.objects.create(
            species=cls.species,
            organization=cls.org_a,
            code="STP-AAA-1",
            global_identity=GlobalStrainIdentity.objects.create(),
        )
        cls.zone_a1 = ThermalZone.objects.create(
            organization=cls.org_a, name="Secret Sender Tank 1"
        )
        cls.zone_a2 = ThermalZone.objects.create(
            organization=cls.org_a, name="Secret Sender Tank 2"
        )
        cls.zone_a_inactive = ThermalZone.objects.create(
            organization=cls.org_a, name="Closed Sender Tank", is_active=False
        )
        cls.zone_b = ThermalZone.objects.create(
            organization=cls.org_b, name="Receiver Tank B"
        )

    def setUp(self):
        self.today = timezone.localdate()
        self.start_day = self.today - timedelta(days=20)
        self.start_at = timezone.make_aware(
            datetime.combine(self.start_day, time(9, 0))
        )
        seq = Box.objects.count() + 1
        self.box = Box.objects.create(
            organization=self.org_a,
            strain=self.strain,
            global_code=f"STP-AAA-1.{seq:03d}",
            box_number=f"{seq:03d}",
            thermal_zone=self.zone_a1,
            entered_on=self.start_day,
            notes="Confidential sender box note",
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        self.location = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone_a1,
            starts_at=self.start_at,
            notes="Confidential location note",
        )
        self.measurement_day = self.today - timedelta(days=10)
        self.measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            user=self.admin_a,
            measured_on=self.measurement_day,
            polyp_count=10,
            ephyrae_count=0,
            strobila_count=0,
            notes="Confidential measurement note",
        )

    def client_for(self, user, org):
        client = APIClient()
        client.force_login(user)
        if org is not None:
            client.credentials(HTTP_X_ORGANIZATION_ID=str(org.pk))
        return client

    def propose(self, *, handover_mode="in_person", omit_mode=False, **overrides):
        ref = box_donation.source_history_reference(self.org_a, self.box)
        payload = {
            "request_id": str(uuid4()),
            "source_box_id": self.box.pk,
            "destination_institution_id": str(self.org_b.portable_id),
            "history_verified": True,
            "history_sha256": ref["sha256"],
            **overrides,
        }
        if not omit_mode:
            payload["handover_mode"] = handover_mode
        response = self.client_for(self.admin_a, self.org_a).post(
            OUTGOING, payload, format="json"
        )
        return response


class HandoverModeAndWorkflowTests(DonationStepsBase):
    def test_handover_mode_validation_storage_and_fingerprint(self):
        bad = self.propose(handover_mode="carrier")
        self.assertEqual((bad.status_code, bad.data["code"]), (400, "invalid_request"))
        req_id = str(uuid4())
        created = self.propose(handover_mode="shipped", request_id=req_id)
        self.assertEqual(created.status_code, 201)
        self.assertEqual(created.data["handover_mode"], "shipped")
        conflict = self.propose(handover_mode="in_person", request_id=req_id)
        self.assertEqual(
            (conflict.status_code, conflict.data["code"]),
            (409, "proposal_request_conflict"),
        )
        dest_detail = self.client_for(self.admin_b, self.org_b).get(
            detail_url(created.data["proposal_id"])
        )
        self.assertEqual(dest_detail.data["handover_mode"], "shipped")

    def test_accepted_box_stays_active_and_allows_records_and_movements(self):
        created = self.propose(handover_mode="in_person")
        pid = created.data["proposal_id"]
        accepted = self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        self.assertEqual(accepted.status_code, 200, accepted.data)
        self.assertEqual(
            (accepted.data["state"], accepted.data["revision"]), ("accepted", 2)
        )
        self.assertIsNotNone(accepted.data["accepted_at"])
        self.assertEqual(accepted["Cache-Control"], "no-store")

        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.assertEqual(self.box.thermal_zone_id, self.zone_a1.pk)
        self.assertIsNone(sender_history_end(self.box))

        # Records and movements remain allowed while accepted.
        record_day = self.today - timedelta(days=3)
        measurement = create_biological_measurement(
            box_id=self.box.pk,
            organization_ids=[self.org_a.pk],
            user=self.tech_a,
            data={"measured_on": record_day, "polyp_count": 0, "ephyrae_count": 0},
        )
        self.assertEqual(measurement.polyp_count, 0)
        move_at = timezone.make_aware(
            datetime.combine(self.today - timedelta(days=2), time(11, 0))
        )
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone_a2,
            moved_at=move_at,
            user=self.tech_a,
            notes="Moved while accepted",
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, self.zone_a2.pk)

    def test_handover_given_and_shipped_transfer_box_and_bound_sender_history(self):
        for index, (mode, expected_state, expected_audit) in enumerate(
            (
                ("in_person", "given", "box_donation_given"),
                ("shipped", "shipped", "box_donation_shipped"),
            ),
            start=1,
        ):
            with self.subTest(mode=mode):
                if index > 1:
                    self.setUp()
                created = self.propose(handover_mode=mode)
                pid = created.data["proposal_id"]
                self.assertEqual(
                    self.client_for(self.admin_b, self.org_b)
                    .post(accept_url(pid), {"expected_revision": 1}, format="json")
                    .status_code,
                    200,
                )
                handover_day = self.today - timedelta(days=2)
                handed = self.client_for(self.admin_a, self.org_a).post(
                    handover_url(pid),
                    {"expected_revision": 2, "handover_date": handover_day.isoformat()},
                    format="json",
                )
                self.assertEqual(handed.status_code, 200, handed.data)
                self.assertEqual(
                    (
                        handed.data["state"],
                        handed.data["revision"],
                        handed.data["handed_over_on"],
                    ),
                    (expected_state, 3, handover_day.isoformat()),
                )

                self.box.refresh_from_db()
                self.assertEqual(self.box.status, Box.Status.TRANSFERRED)
                self.assertIsNone(self.box.thermal_zone_id)
                self.assertFalse(
                    BoxLocation.objects.filter(
                        box=self.box, ends_at__isnull=True, end_date_unknown=False
                    ).exists()
                )
                end = sender_history_end(self.box)
                self.assertIsNotNone(end)
                self.assertEqual(timezone.localdate(end), handover_day)

                # Laboratory writes are refused once transferred.
                with self.assertRaises(BoxTransferredError):
                    create_biological_measurement(
                        box_id=self.box.pk,
                        organization_ids=[self.org_a.pk],
                        user=self.admin_a,
                        data={
                            "measured_on": self.today,
                            "polyp_count": 5,
                            "ephyrae_count": 0,
                        },
                    )
                # Share projection stops at handover_day and preserves real zero.
                BiologicalMeasurement.objects.create(
                    box=self.box,
                    measured_on=self.today,
                    polyp_count=99,
                    ephyrae_count=0,
                )
                snapshot = project_verified_source_box_snapshot(
                    source=self.org_a,
                    box_id=self.box.pk,
                    selectors=["observation.time", "observation.polyp_count"],
                )
                self.assertTrue(snapshot.ok, snapshot.diagnostics)
                self.assertEqual(
                    [
                        obs["time"]["measured_on"]
                        for obs in snapshot.snapshot["observations"]
                    ],
                    [self.measurement_day.isoformat()],
                )
                BiologicalMeasurement.objects.filter(
                    box=self.box, measured_on=self.today
                ).delete()

                audit = AuditLog.objects.filter(
                    organization=self.org_a,
                    object_type="box_donation_proposal",
                    object_id=pid,
                    metadata__event=expected_audit,
                ).get()
                self.assertEqual(audit.action, AuditLog.Action.TRANSFER)

                # Return to active via cancel for next subtest.
                returned = self.client_for(self.admin_a, self.org_a).post(
                    cancel_url(pid),
                    {"expected_revision": 3, "thermal_zone_id": self.zone_a1.pk},
                    format="json",
                )
                self.assertEqual(returned.status_code, 200, returned.data)
                self.box.refresh_from_db()
                self.assertEqual(self.box.status, Box.Status.ACTIVE)
                self.assertIsNone(sender_history_end(self.box))

    def test_legacy_proposal_without_mode_requires_mode_at_handover(self):
        created = self.propose(omit_mode=True)
        self.assertEqual(created.status_code, 201)
        self.assertIsNone(created.data["handover_mode"])
        pid = created.data["proposal_id"]
        self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        missing = self.client_for(self.admin_a, self.org_a).post(
            handover_url(pid),
            {"expected_revision": 2, "handover_date": self.today.isoformat()},
            format="json",
        )
        self.assertEqual(
            (missing.status_code, missing.data["code"]), (400, "handover_mode_required")
        )
        handed = self.client_for(self.admin_a, self.org_a).post(
            handover_url(pid),
            {
                "expected_revision": 2,
                "handover_date": self.today.isoformat(),
                "handover_mode": "shipped",
            },
            format="json",
        )
        self.assertEqual(handed.status_code, 200, handed.data)
        self.assertEqual(
            (handed.data["state"], handed.data["handover_mode"]), ("shipped", "shipped")
        )

    def test_cancel_and_not_received_after_handover_return_box_to_active(self):
        for index, (
            outcome_name,
            endpoint,
            expected_state,
            expected_event,
        ) in enumerate(
            (
                ("cancel", cancel_url, "cancelled", "box_donation_cancelled"),
                (
                    "not_received",
                    not_received_url,
                    "not_received",
                    "box_donation_not_received",
                ),
            ),
            start=1,
        ):
            with self.subTest(outcome=outcome_name):
                if index > 1:
                    self.setUp()
                pid = self.propose(handover_mode="shipped").data["proposal_id"]
                self.client_for(self.admin_b, self.org_b).post(
                    accept_url(pid), {"expected_revision": 1}, format="json"
                )
                self.client_for(self.admin_a, self.org_a).post(
                    handover_url(pid),
                    {
                        "expected_revision": 2,
                        "handover_date": (self.today - timedelta(days=1)).isoformat(),
                    },
                    format="json",
                )
                response = self.client_for(self.admin_a, self.org_a).post(
                    endpoint(pid),
                    {"expected_revision": 3, "thermal_zone_id": self.zone_a2.pk},
                    format="json",
                )
                self.assertEqual(response.status_code, 200, response.data)
                self.assertEqual(
                    (response.data["state"], response.data["revision"]),
                    (expected_state, 4),
                )
                self.box.refresh_from_db()
                self.assertEqual(self.box.status, Box.Status.ACTIVE)
                self.assertEqual(self.box.thermal_zone_id, self.zone_a2.pk)
                self.assertIsNone(sender_history_end(self.box))
                # Box can be recorded and re-proposed again.
                movement = (
                    BoxMovement.objects.filter(box=self.box).order_by("-pk").first()
                )
                self.assertEqual(movement.kind, BoxMovement.Kind.REACTIVATION)
                self.assertEqual(movement.to_thermal_zone_id, self.zone_a2.pk)
                audit = AuditLog.objects.filter(
                    organization=self.org_a,
                    object_type="box_donation_proposal",
                    object_id=pid,
                    metadata__event=expected_event,
                ).get()
                self.assertEqual(audit.metadata["movement_id"], movement.pk)

    def test_refusal_from_pending_and_accepted_is_final_and_leaves_box_active(self):
        # Pending -> refused
        pid1 = self.propose().data["proposal_id"]
        refused1 = self.client_for(self.admin_b, self.org_b).post(
            refuse_url(pid1), {"expected_revision": 1}, format="json"
        )
        self.assertEqual(
            (refused1.status_code, refused1.data["state"]), (200, "refused")
        )
        self.assertIsNotNone(refused1.data["refused_at"])
        # Refusal is final: cannot accept, cancel, or refuse again.
        self.assertEqual(
            self.client_for(self.admin_b, self.org_b)
            .post(accept_url(pid1), {"expected_revision": 2}, format="json")
            .data["code"],
            "proposal_not_pending",
        )
        self.assertEqual(
            self.client_for(self.admin_a, self.org_a)
            .post(cancel_url(pid1), {"expected_revision": 2}, format="json")
            .data["code"],
            "proposal_not_open",
        )

        # Accepted -> refused
        pid2 = self.propose().data["proposal_id"]
        self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid2), {"expected_revision": 1}, format="json"
        )
        refused2 = self.client_for(self.admin_b, self.org_b).post(
            refuse_url(pid2), {"expected_revision": 2}, format="json"
        )
        self.assertEqual(
            (refused2.status_code, refused2.data["state"]), (200, "refused")
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.assertEqual(self.box.thermal_zone_id, self.zone_a1.pk)

        # Accepted -> cancelled (pre-handover)
        pid3 = self.propose().data["proposal_id"]
        self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid3), {"expected_revision": 1}, format="json"
        )
        cancelled = self.client_for(self.admin_a, self.org_a).post(
            cancel_url(pid3), {"expected_revision": 2}, format="json"
        )
        self.assertEqual(
            (cancelled.status_code, cancelled.data["state"]), (200, "cancelled")
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)


class ReverificationTests(DonationStepsBase):
    def test_measurement_subculture_and_movement_while_pending_require_recheck(self):
        # 1. Measurement added while pending blocks accept until sender reverifies.
        pid = self.propose().data["proposal_id"]
        create_biological_measurement(
            box_id=self.box.pk,
            organization_ids=[self.org_a.pk],
            user=self.tech_a,
            data={
                "measured_on": self.today - timedelta(days=3),
                "polyp_count": 20,
                "ephyrae_count": 0,
            },
        )
        blocked = self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        self.assertEqual(
            (blocked.status_code, blocked.data["code"]), (409, "source_history_changed")
        )
        self.assertNotIn("sha256", str(blocked.data))

        detail = self.client_for(self.admin_a, self.org_a).get(detail_url(pid)).data
        self.assertFalse(detail["history_verification"]["current"])
        fresh_sha = detail["history_verification"]["current_sha256"]

        rechecked = self.client_for(self.admin_a, self.org_a).post(
            reverify_url(pid),
            {
                "expected_revision": 1,
                "history_verified": True,
                "history_sha256": fresh_sha,
            },
            format="json",
        )
        self.assertEqual(rechecked.status_code, 200, rechecked.data)
        self.assertEqual(
            (rechecked.data["state"], rechecked.data["revision"]), ("pending", 2)
        )
        self.assertTrue(rechecked.data["history_verification"]["current"])

        # 2. Subculture (stock change without modifying measurements!) blocks accept.
        self.box.refresh_from_db()
        create_subculture(
            parent_box=self.box,
            user=self.tech_a,
            organization=self.org_a,
            expected_current_state_revision=f"box:{self.box.pk}:{self.box.polyp_state_revision}",
            children=[{"thermal_zone": self.zone_a1, "allocated_polyps": 5}],
        )
        self.assertEqual(
            self.client_for(self.admin_b, self.org_b)
            .post(accept_url(pid), {"expected_revision": 2}, format="json")
            .data["code"],
            "source_history_changed",
        )
        detail = self.client_for(self.admin_a, self.org_a).get(detail_url(pid)).data
        self.assertFalse(detail["history_verification"]["current"])
        self.assertEqual(
            self.client_for(self.admin_a, self.org_a)
            .post(
                reverify_url(pid),
                {
                    "expected_revision": 2,
                    "history_verified": True,
                    "history_sha256": detail["history_verification"]["current_sha256"],
                },
                format="json",
            )
            .status_code,
            200,
        )

        # 3. Movement while pending also blocks accept until re-checked.
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone_a2,
            moved_at=timezone.make_aware(
                datetime.combine(self.today - timedelta(days=2), time(10, 0))
            ),
            user=self.tech_a,
            notes="Moved while pending",
        )
        self.assertEqual(
            self.client_for(self.admin_b, self.org_b)
            .post(accept_url(pid), {"expected_revision": 3}, format="json")
            .data["code"],
            "source_history_changed",
        )
        detail = self.client_for(self.admin_a, self.org_a).get(detail_url(pid)).data
        self.assertEqual(
            self.client_for(self.admin_a, self.org_a)
            .post(
                reverify_url(pid),
                {
                    "expected_revision": 3,
                    "history_verified": True,
                    "history_sha256": detail["history_verification"]["current_sha256"],
                },
                format="json",
            )
            .status_code,
            200,
        )
        # Acceptance now succeeds at revision 4.
        accepted = self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 4}, format="json"
        )
        self.assertEqual(
            (accepted.status_code, accepted.data["state"]), (200, "accepted")
        )

    def test_deactivated_box_while_pending_cannot_be_accepted(self):
        pid = self.propose().data["proposal_id"]
        deactivate_box(box=self.box, user=self.admin_a, reason="Lost culture")
        blocked = self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        self.assertEqual(
            (blocked.status_code, blocked.data["code"]),
            (409, "box_status_not_eligible"),
        )
        self.assertNotIn("Lost culture", str(blocked.data))


class RefusedTransitionsDatesAndScopeTests(DonationStepsBase):
    def test_refused_transitions_and_location_validation(self):
        pid = self.propose(handover_mode="in_person").data["proposal_id"]
        client_a = self.client_for(self.admin_a, self.org_a)
        client_b = self.client_for(self.admin_b, self.org_b)

        # Cannot handover or mark not_received while pending.
        self.assertEqual(
            client_a.post(
                handover_url(pid),
                {"expected_revision": 1, "handover_date": self.today.isoformat()},
                format="json",
            ).data["code"],
            "proposal_not_accepted",
        )
        self.assertEqual(
            client_a.post(
                not_received_url(pid),
                {"expected_revision": 1, "thermal_zone_id": self.zone_a1.pk},
                format="json",
            ).data["code"],
            "proposal_not_handed_over",
        )
        # Cannot pass return location when cancelling pre-handover.
        self.assertEqual(
            client_a.post(
                cancel_url(pid),
                {"expected_revision": 1, "thermal_zone_id": self.zone_a1.pk},
                format="json",
            ).data["code"],
            "return_location_not_applicable",
        )
        # Stale revision on accept.
        self.assertEqual(
            client_b.post(
                accept_url(pid), {"expected_revision": 2}, format="json"
            ).data["code"],
            "stale_proposal_revision",
        )
        # Accept -> rev 2.
        self.assertEqual(
            client_b.post(
                accept_url(pid), {"expected_revision": 1}, format="json"
            ).status_code,
            200,
        )
        # Cannot accept twice, reverify, or mark not_received while accepted.
        self.assertEqual(
            client_b.post(
                accept_url(pid), {"expected_revision": 2}, format="json"
            ).data["code"],
            "proposal_not_pending",
        )
        self.assertEqual(
            client_a.post(
                reverify_url(pid),
                {
                    "expected_revision": 2,
                    "history_verified": True,
                    "history_sha256": "0" * 64,
                },
                format="json",
            ).data["code"],
            "proposal_not_pending",
        )
        self.assertEqual(
            client_a.post(
                not_received_url(pid),
                {"expected_revision": 2, "thermal_zone_id": self.zone_a1.pk},
                format="json",
            ).data["code"],
            "proposal_not_handed_over",
        )
        # Handover mode mismatch refused.
        self.assertEqual(
            client_a.post(
                handover_url(pid),
                {
                    "expected_revision": 2,
                    "handover_date": self.today.isoformat(),
                    "handover_mode": "shipped",
                },
                format="json",
            ).data["code"],
            "handover_mode_mismatch",
        )
        # Second proposal while accepted refused.
        self.assertEqual(self.propose().data["code"], "donation_already_pending")

        # Handover -> rev 3.
        self.assertEqual(
            client_a.post(
                handover_url(pid),
                {"expected_revision": 2, "handover_date": self.today.isoformat()},
                format="json",
            ).status_code,
            200,
        )
        # Receiver cannot refuse after handover (fail-closed; box is already transferred).
        self.assertEqual(
            client_b.post(
                refuse_url(pid), {"expected_revision": 3}, format="json"
            ).data["code"],
            "proposal_already_handed_over",
        )
        # Cancel after handover requires an active source location.
        self.assertEqual(
            client_a.post(
                cancel_url(pid), {"expected_revision": 3}, format="json"
            ).data["code"],
            "return_location_required",
        )
        for bad_zone in (self.zone_a_inactive.pk, self.zone_b.pk, 999999):
            self.assertEqual(
                client_a.post(
                    cancel_url(pid),
                    {"expected_revision": 3, "thermal_zone_id": bad_zone},
                    format="json",
                ).data["code"],
                "return_location_invalid",
            )
            self.assertEqual(
                client_a.post(
                    not_received_url(pid),
                    {"expected_revision": 3, "thermal_zone_id": bad_zone},
                    format="json",
                ).data["code"],
                "return_location_invalid",
            )

    def test_handover_date_bounds(self):
        move_day = self.today - timedelta(days=5)
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone_a2,
            moved_at=timezone.make_aware(datetime.combine(move_day, time(14, 30))),
            user=self.admin_a,
            notes="Pre-donation move",
        )
        pid = self.propose(handover_mode="in_person").data["proposal_id"]
        self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        client_a = self.client_for(self.admin_a, self.org_a)

        # Future date refused.
        future = client_a.post(
            handover_url(pid),
            {
                "expected_revision": 2,
                "handover_date": (self.today + timedelta(days=1)).isoformat(),
            },
            format="json",
        )
        self.assertEqual(
            (future.status_code, future.data["code"]), (400, "handover_date_in_future")
        )
        # Before last movement refused.
        before_move = client_a.post(
            handover_url(pid),
            {
                "expected_revision": 2,
                "handover_date": (move_day - timedelta(days=1)).isoformat(),
            },
            format="json",
        )
        self.assertEqual(
            (before_move.status_code, before_move.data["code"]),
            (400, "handover_date_before_last_event"),
        )
        # Record after move tightens the bound.
        later_record = self.today - timedelta(days=3)
        create_biological_measurement(
            box_id=self.box.pk,
            organization_ids=[self.org_a.pk],
            user=self.admin_a,
            data={"measured_on": later_record, "polyp_count": 0, "ephyrae_count": 0},
        )
        before_record = client_a.post(
            handover_url(pid),
            {
                "expected_revision": 2,
                "handover_date": (later_record - timedelta(days=1)).isoformat(),
            },
            format="json",
        )
        self.assertEqual(
            (before_record.status_code, before_record.data["code"]),
            (400, "handover_date_before_last_event"),
        )
        # The box entry date also bounds handover.
        self.box.entered_on = later_record + timedelta(days=1)
        self.box.save(update_fields=["entered_on"])
        before_entry = client_a.post(
            handover_url(pid),
            {"expected_revision": 2, "handover_date": later_record.isoformat()},
            format="json",
        )
        self.assertEqual(
            (before_entry.status_code, before_entry.data["code"]),
            (400, "handover_date_before_last_event"),
        )
        transplant_day = later_record + timedelta(days=2)
        SubcultureEvent.objects.create(parent_box=self.box, event_date=transplant_day)
        before_transplant = client_a.post(
            handover_url(pid),
            {
                "expected_revision": 2,
                "handover_date": (transplant_day - timedelta(days=1)).isoformat(),
            },
            format="json",
        )
        self.assertEqual(
            (before_transplant.status_code, before_transplant.data["code"]),
            (400, "handover_date_before_last_event"),
        )
        # Exact date of the latest transplant is allowed.
        ok = client_a.post(
            handover_url(pid),
            {"expected_revision": 2, "handover_date": transplant_day.isoformat()},
            format="json",
        )
        self.assertEqual(ok.status_code, 200, ok.data)

    def test_roles_wrong_side_and_third_institution_isolation(self):
        pid = self.propose(handover_mode="in_person").data["proposal_id"]
        # Non-admins refused with 403.
        for user, org, url, body in (
            (
                self.tech_a,
                self.org_a,
                reverify_url(pid),
                {
                    "expected_revision": 1,
                    "history_verified": True,
                    "history_sha256": "0" * 64,
                },
            ),
            (
                self.viewer_a,
                self.org_a,
                handover_url(pid),
                {"expected_revision": 1, "handover_date": self.today.isoformat()},
            ),
            (self.tech_b, self.org_b, accept_url(pid), {"expected_revision": 1}),
            (self.viewer_b, self.org_b, refuse_url(pid), {"expected_revision": 1}),
            (
                self.tech_a,
                self.org_a,
                not_received_url(pid),
                {"expected_revision": 1, "thermal_zone_id": self.zone_a1.pk},
            ),
            (self.root, self.org_b, accept_url(pid), {"expected_revision": 1}),
        ):
            response = self.client_for(user, org).post(url, body, format="json")
            self.assertEqual(
                (response.status_code, response.data["code"]),
                (403, "donation_admin_required"),
            )

        # Wrong side and third institution get 404.
        for user, org, url, body in (
            (self.admin_a, self.org_a, accept_url(pid), {"expected_revision": 1}),
            (self.admin_a, self.org_a, refuse_url(pid), {"expected_revision": 1}),
            (
                self.admin_b,
                self.org_b,
                reverify_url(pid),
                {
                    "expected_revision": 1,
                    "history_verified": True,
                    "history_sha256": "0" * 64,
                },
            ),
            (
                self.admin_b,
                self.org_b,
                handover_url(pid),
                {"expected_revision": 1, "handover_date": self.today.isoformat()},
            ),
            (
                self.admin_b,
                self.org_b,
                not_received_url(pid),
                {"expected_revision": 1, "thermal_zone_id": self.zone_a1.pk},
            ),
            (self.admin_c, self.org_c, accept_url(pid), {"expected_revision": 1}),
            (self.admin_c, self.org_c, refuse_url(pid), {"expected_revision": 1}),
            (
                self.admin_c,
                self.org_c,
                handover_url(pid),
                {"expected_revision": 1, "handover_date": self.today.isoformat()},
            ),
            (self.admin_c, self.org_c, cancel_url(pid), {"expected_revision": 1}),
            (
                self.admin_c,
                self.org_c,
                not_received_url(pid),
                {"expected_revision": 1, "thermal_zone_id": self.zone_a1.pk},
            ),
            (self.dual, self.org_c, cancel_url(pid), {"expected_revision": 1}),
        ):
            response = self.client_for(user, org).post(url, body, format="json")
            self.assertEqual(
                (response.status_code, response.data["code"]),
                (404, "proposal_not_found"),
            )

    def test_strict_per_side_privacy_across_every_step(self):
        pid = self.propose(handover_mode="shipped").data["proposal_id"]
        client_a = self.client_for(self.admin_a, self.org_a)
        client_b = self.client_for(self.admin_b, self.org_b)

        def assert_receiver_clean(payload):
            text = str(payload)
            for forbidden in (
                "Confidential",
                "SourceFirst",
                "SourceLast",
                "admin-a@example.test",
                "RecvFirst",
                "RecvLast",
                "admin-b@example.test",
                "Secret Sender Tank",
                "history_verification",
                "sha256",
                "created_by",
                "handed_over_by",
                "cancelled_by",
                "not_received_by",
                "accepted_by",
                "refused_by",
                "thermal_zone",
            ):
                self.assertNotIn(forbidden, text)
            self.assertNotIn("id", payload["box"])

        def assert_sender_no_receiver_identity(payload):
            text = str(payload)
            for forbidden in (
                "RecvFirst",
                "RecvLast",
                "admin-b@example.test",
                "accepted_by",
                "refused_by",
            ):
                self.assertNotIn(forbidden, text)

        assert_receiver_clean(client_b.get(detail_url(pid)).data)
        accepted = client_b.post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        assert_receiver_clean(accepted.data)
        assert_sender_no_receiver_identity(client_a.get(detail_url(pid)).data)

        handed = client_a.post(
            handover_url(pid),
            {"expected_revision": 2, "handover_date": self.today.isoformat()},
            format="json",
        )
        assert_sender_no_receiver_identity(handed.data)
        assert_receiver_clean(client_b.get(detail_url(pid)).data)

        returned = client_a.post(
            not_received_url(pid),
            {"expected_revision": 3, "thermal_zone_id": self.zone_a2.pk},
            format="json",
        )
        assert_sender_no_receiver_identity(returned.data)
        assert_receiver_clean(client_b.get(detail_url(pid)).data)
        incoming = client_b.get(INCOMING).data["results"][0]
        assert_receiver_clean(incoming)


class IdempotentReplayAndAuditTests(DonationStepsBase):
    def test_idempotent_replay_and_conflict_for_every_transition(self):
        client_a = self.client_for(self.admin_a, self.org_a)
        client_b = self.client_for(self.admin_b, self.org_b)
        pid = self.propose(handover_mode="in_person").data["proposal_id"]

        # Reverify replay.
        reverify_req = str(uuid4())
        fresh_sha = client_a.get(detail_url(pid)).data["history_verification"][
            "current_sha256"
        ]
        body = {
            "expected_revision": 1,
            "history_verified": True,
            "history_sha256": fresh_sha,
            "request_id": reverify_req,
        }
        r1 = client_a.post(reverify_url(pid), body, format="json")
        r2 = client_a.post(reverify_url(pid), body, format="json")
        self.assertEqual((r1.status_code, r2.status_code), (200, 200))
        self.assertEqual((r1.data["revision"], r2.data["revision"]), (2, 2))
        self.assertEqual(
            AuditLog.objects.filter(
                metadata__event="box_donation_history_reverified"
            ).count(),
            1,
        )

        # Accept replay, including after handover has moved state forward.
        accept_req = str(uuid4())
        a1 = client_b.post(
            accept_url(pid),
            {"expected_revision": 2, "request_id": accept_req},
            format="json",
        )
        a2 = client_b.post(
            accept_url(pid),
            {"expected_revision": 2, "request_id": accept_req},
            format="json",
        )
        self.assertEqual(
            (a1.status_code, a2.status_code, a2.data["revision"]), (200, 200, 3)
        )
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.org_b, metadata__event="box_donation_accepted"
            ).count(),
            1,
        )
        # Reusing accept_req for a different action (refuse) conflicts.
        conflict = client_b.post(
            refuse_url(pid),
            {"expected_revision": 2, "request_id": accept_req},
            format="json",
        )
        self.assertEqual(
            (conflict.status_code, conflict.data["code"]),
            (409, "proposal_request_conflict"),
        )

        # Handover replay.
        handover_req = str(uuid4())
        h_body = {
            "expected_revision": 3,
            "handover_date": (self.today - timedelta(days=1)).isoformat(),
            "request_id": handover_req,
        }
        h1 = client_a.post(handover_url(pid), h_body, format="json")
        h2 = client_a.post(handover_url(pid), h_body, format="json")
        self.assertEqual(
            (h1.status_code, h2.status_code, h2.data["revision"]), (200, 200, 4)
        )
        self.assertEqual(
            AuditLog.objects.filter(metadata__event="box_donation_given").count(), 1
        )
        # Replaying accept_req AFTER handover returns current state without mutating.
        late_replay = client_b.post(
            accept_url(pid),
            {"expected_revision": 2, "request_id": accept_req},
            format="json",
        )
        self.assertEqual(
            (late_replay.status_code, late_replay.data["state"]), (200, "given")
        )

        # Not-received replay.
        nr_req = str(uuid4())
        nr_body = {
            "expected_revision": 4,
            "thermal_zone_id": self.zone_a2.pk,
            "request_id": nr_req,
        }
        n1 = client_a.post(not_received_url(pid), nr_body, format="json")
        n2 = client_a.post(not_received_url(pid), nr_body, format="json")
        self.assertEqual(
            (n1.status_code, n2.status_code, n2.data["revision"]), (200, 200, 5)
        )
        self.assertEqual(
            AuditLog.objects.filter(
                metadata__event="box_donation_not_received"
            ).count(),
            1,
        )
        # Reusing nr_req with another zone conflicts.
        bad_nr = client_a.post(
            not_received_url(pid),
            {
                "expected_revision": 4,
                "thermal_zone_id": self.zone_a1.pk,
                "request_id": nr_req,
            },
            format="json",
        )
        self.assertEqual(
            (bad_nr.status_code, bad_nr.data["code"]),
            (409, "proposal_request_conflict"),
        )

        # Receipts are protected against ORM update/delete.
        receipt = BoxDonationTransitionReceipt.objects.first()
        with self.assertRaises(ModelValidationError):
            receipt.delete()
        with self.assertRaises(ModelValidationError):
            BoxDonationTransitionReceipt.objects.filter(pk=receipt.pk).update(
                action="x"
            )

    def test_journals_project_every_new_action_on_the_right_institution(self):
        client_a = self.client_for(self.admin_a, self.org_a)
        client_b = self.client_for(self.admin_b, self.org_b)
        pid = self.propose(handover_mode="shipped").data["proposal_id"]
        sha = client_a.get(detail_url(pid)).data["history_verification"][
            "current_sha256"
        ]
        client_a.post(
            reverify_url(pid),
            {"expected_revision": 1, "history_verified": True, "history_sha256": sha},
            format="json",
        )
        client_b.post(accept_url(pid), {"expected_revision": 2}, format="json")
        client_a.post(
            handover_url(pid),
            {"expected_revision": 3, "handover_date": self.today.isoformat()},
            format="json",
        )
        client_a.post(
            not_received_url(pid),
            {"expected_revision": 4, "thermal_zone_id": self.zone_a2.pk},
            format="json",
        )
        pid2 = self.propose(handover_mode="in_person").data["proposal_id"]
        client_b.post(refuse_url(pid2), {"expected_revision": 1}, format="json")

        journal_a = client_a.get(
            reverse("api_account_audit_journal"), {"period": "all"}
        ).json()["results"]
        journal_b = client_b.get(
            reverse("api_account_audit_journal"), {"period": "all"}
        ).json()["results"]
        codes_a = {row["action_code"] for row in journal_a}
        codes_b = {row["action_code"] for row in journal_b}
        self.assertTrue(
            {
                "box_donation_proposed",
                "box_donation_history_reverified",
                "box_donation_shipped",
                "box_donation_not_received",
            }
            <= codes_a
        )
        self.assertFalse({"box_donation_accepted", "box_donation_refused"} & codes_a)
        self.assertEqual(codes_b, {"box_donation_accepted", "box_donation_refused"})

    def test_audit_failure_rolls_back_handover_and_box_return(self):
        pid = self.propose(handover_mode="in_person").data["proposal_id"]
        self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        with mock.patch.object(
            AuditLog.objects, "create", side_effect=RuntimeError("audit down")
        ):
            with self.assertRaises(RuntimeError):
                box_donation.handover_proposal(
                    actor=self.admin_a,
                    organization=self.org_a,
                    proposal_id=pid,
                    data={
                        "expected_revision": 2,
                        "handover_date": self.today.isoformat(),
                    },
                )
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.assertEqual(self.box.thermal_zone_id, self.zone_a1.pk)
        self.assertEqual(
            BoxDonationProposal.objects.get(proposal_id=pid).state, "accepted"
        )


class ActiveTransferredActiveReadersTests(DonationStepsBase):
    def test_planning_data_health_and_history_stay_clean_across_active_transferred_active(
        self,
    ):
        # Set up a box with an old start date and planned weekday on Monday.
        monday_today = self.today - timedelta(days=self.today.weekday())
        old_monday = monday_today - timedelta(weeks=12)
        handover_day = monday_today - timedelta(weeks=10)
        Box.objects.filter(pk=self.box.pk).update(
            entered_on=old_monday, planned_weekday=1
        )
        self.box.refresh_from_db()
        BoxLocation.objects.filter(pk=self.location.pk).update(
            starts_at=timezone.make_aware(datetime.combine(old_monday, time(8, 0)))
        )
        BiologicalMeasurement.objects.filter(pk=self.measurement.pk).update(
            measured_on=old_monday, week_start=old_monday
        )

        # Propose -> accept -> backdated handover 10 weeks ago.
        pid = self.propose(handover_mode="shipped").data["proposal_id"]
        self.client_for(self.admin_b, self.org_b).post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        self.assertEqual(
            self.client_for(self.admin_a, self.org_a)
            .post(
                handover_url(pid),
                {"expected_revision": 2, "handover_date": handover_day.isoformat()},
                format="json",
            )
            .status_code,
            200,
        )
        self.box.refresh_from_db()

        # While transferred: data health clean, missing weeks empty, effective history clean.
        health_transferred = run_data_health(organization_id=self.org_a.pk)
        self.assertEqual(
            health_transferred["summary"]["status"], "OK", health_transferred
        )
        self.assertEqual(health_transferred["summary"]["failing"], 0)
        missing_transferred = box_missing_measurement_weeks(
            box=self.box, user=self.admin_a
        )
        self.assertEqual(missing_transferred["missing_weeks"], [])
        self.assertEqual(
            missing_transferred["current_week"]["cannot_fill_reason"], "box_transferred"
        )
        source_transferred = load_box_source_history(
            organization_id=self.org_a.pk, box_id=self.box.pk
        )
        self.assertEqual(source_transferred.findings, ())
        self.assertEqual(project_history(source_transferred).conflicts, ())

        # Cancel after handover -> box returns to active in zone_a2 today.
        self.assertEqual(
            self.client_for(self.admin_a, self.org_a)
            .post(
                cancel_url(pid),
                {"expected_revision": 3, "thermal_zone_id": self.zone_a2.pk},
                format="json",
            )
            .status_code,
            200,
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)

        # Record today: 12-week gap across transferred interval is NOT an active gap!
        create_biological_measurement(
            box_id=self.box.pk,
            organization_ids=[self.org_a.pk],
            user=self.admin_a,
            data={"measured_on": self.today, "polyp_count": 0, "ephyrae_count": 0},
        )
        gap_check = check_weekly_record_gap(
            organization_id=self.org_a.pk, example_limit=10, min_missing_weeks=4
        )
        self.assertEqual(gap_check.count, 0)

        # Weekly planning reports zero false anomalies for weeks while transferred.
        tz = timezone.get_default_timezone()
        annotated = list(
            Box.objects.filter(pk=self.box.pk).annotate(
                **weekly_record_annotations(self.today, tz)
            )
        )
        per_box, summary = overview_weekly_status(
            boxes=annotated,
            organization_ids=[self.org_a.pk],
            today=self.today,
            tz=tz,
        )
        self.assertEqual(per_box[self.box.pk]["missed_weeks"], [])
        self.assertEqual(summary["counters"]["anomalies"], 0)
        missing_returned = box_missing_measurement_weeks(
            box=self.box, user=self.admin_a
        )
        self.assertEqual(missing_returned["missing_weeks"], [])

        # Data health, box history, and effective history are all clean after return.
        health_returned = run_data_health(organization_id=self.org_a.pk)
        self.assertEqual(health_returned["summary"]["status"], "OK", health_returned)
        self.assertEqual(health_returned["summary"]["failing"], 0)

        history = box_history(box=self.box, user=self.admin_a)
        reactivation_moves = [
            ev
            for ev in history["events"]
            if ev["provenance"] == "box_movement" and ev["kind"] == "reactivation"
        ]
        self.assertEqual(len(reactivation_moves), 1)
        self.assertTrue(reactivation_moves[0]["evidence"]["recorded_via_polypbase"])
        self.assertFalse(any(ev["kind"] == "deactivation" for ev in history["events"]))

        source_returned = load_box_source_history(
            organization_id=self.org_a.pk, box_id=self.box.pk
        )
        self.assertEqual(source_returned.findings, ())
        self.assertEqual(project_history(source_returned).conflicts, ())


class DonationAndInactiveRepairReadersTests(DonationStepsBase):
    def day(self, day):
        return date(2026, 9, day)

    def at(self, day):
        return datetime.combine(
            self.day(day), time(12), tzinfo=timezone.get_default_timezone()
        )

    def repair_then_handover(self):
        Box.objects.filter(pk=self.box.pk).update(
            created_on=self.day(1), entered_on=self.day(1), planned_weekday=1
        )
        BoxLocation.objects.filter(pk=self.location.pk).update(starts_at=self.at(1))
        BiologicalMeasurement.objects.filter(pk=self.measurement.pk).update(
            measured_on=self.day(1),
            week_start=BiologicalMeasurement.week_start_for(self.day(1)),
        )
        self.box.refresh_from_db()
        with mock.patch("django.utils.timezone.now", return_value=self.at(7)):
            deactivate_box(box=self.box, user=self.admin_a, reason="Incorrect")
        stop = AuditLog.objects.get(
            organization=self.org_a, metadata__transition="active->inactive"
        )
        with mock.patch("django.utils.timezone.now", return_value=self.at(9)):
            reactivate_box(box=self.box, thermal_zone=self.zone_a1, user=self.admin_a)
        selection = self.repair_selection(stop.pk)
        with mock.patch("django.utils.timezone.now", return_value=self.at(10)):
            plan = plan_inactive_status_repair(**selection)
            apply_inactive_status_repair(
                **selection, expected_fingerprint=plan["fingerprint"]
            )
        self.box.refresh_from_db()
        with mock.patch("django.utils.timezone.now", return_value=self.at(17)):
            pid = self.propose(handover_mode="shipped").data["proposal_id"]
            accepted = self.client_for(self.admin_b, self.org_b).post(
                accept_url(pid), {"expected_revision": 1}, format="json"
            )
            self.assertEqual(accepted.status_code, 200, accepted.data)
            handed = self.sender.post(
                handover_url(pid),
                {"expected_revision": 2, "handover_date": self.day(16).isoformat()},
                format="json",
            )
            self.assertEqual(handed.status_code, 200, handed.data)
        return pid

    def setUp(self):
        super().setUp()
        self.sender = self.client_for(self.admin_a, self.org_a)

    def repair_selection(self, audit_id):
        return dict(
            organization_id=self.org_a.pk,
            actor_id=self.admin_a.pk,
            box_id=self.box.pk,
            stop_audit_id=audit_id,
            operation="cancel_pair",
        )

    def return_box(self, pid, route):
        with mock.patch("django.utils.timezone.now", return_value=self.at(28)):
            response = self.sender.post(
                route(pid),
                {"expected_revision": 3, "thermal_zone_id": self.zone_a2.pk},
                format="json",
            )
            self.assertEqual(response.status_code, 200, response.data)
        self.box.refresh_from_db()
        return self.box.movements.get(kind=BoxMovement.Kind.REACTIVATION)

    def read_sender(self, route, *args, **params):
        with mock.patch("django.utils.timezone.now", return_value=self.at(30)):
            response = self.sender.get(reverse(route, args=args), params)
        self.assertEqual(response.status_code, 200, response.data)
        return response.data

    def test_repair_then_donation_and_cancel_across_readers(self):
        move = self.return_box(self.repair_then_handover(), cancel_url)
        tz = timezone.get_default_timezone()
        with self.assertNumQueries(1):
            transitions = _recent_transitions(
                organization_id=self.org_a.pk,
                box_ids=[self.box.pk],
                since=self.day(7),
                today=self.day(30),
                tz=tz,
            )
        expected = [
            (self.day(28), TRANSITIONS["transferred->active"]),
            (self.day(16), TRANSITIONS["active->transferred"]),
        ]
        self.assertEqual(transitions[self.box.pk], expected)
        with self.assertNumQueries(1):
            health_transitions = _lifecycle_transitions(
                [{"box_id": self.box.pk, "organization_id": self.org_a.pk}]
            )
        self.assertEqual(health_transitions[self.box.pk], expected)

        detail = self.read_sender("api_box_detail", self.box.pk)
        self.assertEqual(detail["status"], "active")
        self.assertEqual(detail["thermal_zone"]["id"], self.zone_a2.pk)
        with CaptureQueriesContext(connection) as queries:
            history = box_history(box=self.box, user=self.admin_a)
        self.assertEqual(sum('FROM "audit_auditlog"' in q["sql"] for q in queries), 1)
        events = history["events"]
        self.assertFalse(any(event["kind"] == "deactivation" for event in events))
        move_event = next(
            event for event in events if event["id"] == f"movement:{move.pk}"
        )
        self.assertTrue(move_event["evidence"]["recorded_via_polypbase"])
        self.assertEqual(box_chart_lifecycle_events(boxes=[self.box])[self.box.pk], [])
        source = load_box_source_history(
            organization_id=self.org_a.pk, box_id=self.box.pk
        )
        self.assertEqual(source.findings, ())
        self.assertEqual(project_history(source).conflicts, ())

        overview = self.read_sender("api_overview_active_boxes")["results"]
        row = next(row for row in overview if row["id"] == self.box.pk)
        self.assertEqual(row["lifecycle_events"], [])
        self.assertEqual(
            [(m["id"], m["kind"]) for m in row["movements"]],
            [(move.pk, "reactivation")],
        )
        self.assertEqual(row["missed_weeks"], ["2026-W40"])
        weeks = self.read_sender("api_box_missing_measurement_weeks", self.box.pk)
        self.assertEqual(weeks["missing_weeks"], [])

        DailyTemperature.objects.bulk_create(
            [
                DailyTemperature(
                    thermal_zone=zone, date=self.day(day), average_temperature_c=0
                )
                for zone in (self.zone_a1, self.zone_a2)
                for day in (8, 15, 21, 29)
            ]
        )
        readings = self.read_sender(
            "api_box_temperatures",
            self.box.pk,
            start=self.day(8).isoformat(),
            end=self.day(29).isoformat(),
        )["results"]
        self.assertCountEqual(
            [(r["date"], r["zone_id"], r["average_temperature_c"]) for r in readings],
            [
                (self.day(day), zone.pk, 0)
                for day, zone in (
                    (8, self.zone_a1),
                    (15, self.zone_a1),
                    (29, self.zone_a2),
                )
            ],
        )
        with mock.patch("django.utils.timezone.now", return_value=self.at(30)):
            create_biological_measurement(
                box_id=self.box.pk,
                organization_ids=[self.org_a.pk],
                user=self.admin_a,
                data={
                    "measured_on": self.day(30),
                    "polyp_count": 0,
                    "ephyrae_count": 0,
                },
            )
        self.assertEqual(
            check_weekly_record_gap(
                organization_id=self.org_a.pk,
                min_missing_weeks=1,
                example_limit=10,
            ).count,
            0,
        )
        health = run_data_health(organization_id=self.org_a.pk)
        self.assertEqual(health["summary"]["failing"], 0, health["checks"])

        journal = self.read_sender("api_profile_journal", period="all")["results"]
        self.assertTrue(
            {
                "box_deactivated",
                "box_reactivated",
                "box_inactive_status_repaired",
                "box_donation_shipped",
                "box_donation_cancelled",
            }.issubset({entry["action_code"] for entry in journal})
        )
        modifications = self.read_sender("api_box_modifications", self.box.pk)[
            "results"
        ]
        self.assertEqual(
            [entry["action_code"] for entry in modifications],
            ["box_inactive_status_repaired"],
        )
        self.assert_donation_absence_not_repairable(move)

    def test_not_received_return_is_not_an_inactive_repair_candidate(self):
        move = self.return_box(self.repair_then_handover(), not_received_url)
        self.assert_donation_absence_not_repairable(move)

    def assert_donation_absence_not_repairable(self, move):
        donation_audits = AuditLog.objects.filter(
            organization=self.org_a,
            object_type="box_donation_proposal",
            metadata__transition__in=("active->transferred", "transferred->active"),
        )
        self.assertEqual(donation_audits.count(), 2)
        audit_count = AuditLog.objects.count()
        revision = self.box.movement_history_revision
        for audit in donation_audits:
            selection = self.repair_selection(audit.pk)
            for repair, kwargs in (
                (plan_inactive_status_repair, {}),
                (apply_inactive_status_repair, {"expected_fingerprint": "0" * 64}),
            ):
                with self.subTest(audit=audit.pk, repair=repair.__name__):
                    with self.assertRaises(InactiveStatusRepairRefused) as refused:
                        repair(**selection, **kwargs)
                    self.assertEqual(refused.exception.code, "inactive_repair_stale")
        self.box.refresh_from_db()
        move.refresh_from_db()
        self.assertEqual(self.box.movement_history_revision, revision)
        self.assertEqual(move.kind, BoxMovement.Kind.REACTIVATION)
        self.assertEqual(AuditLog.objects.count(), audit_count)
