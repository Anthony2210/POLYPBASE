"""PostgreSQL evidence for donation proposal locking, idempotency and races.

Skipped on SQLite. Run only against a freshly created, empty, disposable local
cluster (for example `config.sharing_pgqa_settings`, model-synced schema), never
a shared, copied or production database.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time as dt_time, timedelta
import threading
import time
from unittest import skipUnless
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import connection, connections, transaction
from django.test import TransactionTestCase
from django.utils import timezone

from config.disposable_postgres import DisposablePostgresFlushMixin

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from apps.measurements.services import create_biological_measurement
from apps.organizations.models import Organization
from apps.taxonomy.models import GlobalStrainIdentity, Species, Strain

from . import box_donation
from .box_donation import DonationError
from .box_ownership import enroll_origin_box_as_admin
from .models import (
    Box,
    BoxDonationProposal,
    BoxGlobalIdentity,
    BoxLocation,
    BoxMovement,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    ThermalZone,
    new_box_global_identity,
)
from .transferred_boxes import BoxTransferredError

WAIT = 20


def _worker(function):
    def run():
        try:
            return ("ok", function())
        except DonationError as error:
            return ("refused", error.code)
        except BoxTransferredError:
            return ("refused", "box_transferred")
        finally:
            connections.close_all()

    return run


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL row locks and partial unique indexes.",
)
class BoxDonationPostgresTests(DisposablePostgresFlushMixin, TransactionTestCase):
    def setUp(self):
        User = get_user_model()
        self.org_a = Organization.objects.create(name="PG donor A", slug="pg-don-a")
        self.org_b = Organization.objects.create(name="PG receiver B", slug="pg-don-b")
        self.org_c = Organization.objects.create(name="PG receiver C", slug="pg-don-c")
        self.admin = User.objects.create_user(
            username="pg-don-admin", email="pg-don-admin@example.org", password="pw"
        )
        self.admin2 = User.objects.create_user(
            username="pg-don-admin2", email="pg-don-admin2@example.org", password="pw"
        )
        self.admin_b = User.objects.create_user(
            username="pg-don-admin-b", email="pg-don-admin-b@example.org", password="pw"
        )
        for user in (self.admin, self.admin2):
            OrganizationMembership.objects.create(
                user=user,
                organization=self.org_a,
                role=OrganizationMembership.Role.ADMIN,
            )
        OrganizationMembership.objects.create(
            user=self.admin_b,
            organization=self.org_b,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(scientific_name="PG donation species")
        self.strain = Strain.objects.create(
            species=species,
            organization=self.org_a,
            code="PGD-AAA-1",
            global_identity=GlobalStrainIdentity.objects.create(),
        )
        self.zone_a = ThermalZone.objects.create(
            organization=self.org_a, name="PG Donor Zone"
        )
        self.zone_a2 = ThermalZone.objects.create(
            organization=self.org_a, name="PG Donor Return Zone"
        )
        self.today = timezone.localdate()
        self.box = Box.objects.create(
            organization=self.org_a,
            strain=self.strain,
            global_code="PGD-AAA-1.001",
            box_number="001",
            thermal_zone=self.zone_a,
            entered_on=self.today - timedelta(days=15),
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone_a,
            starts_at=timezone.make_aware(
                datetime.combine(self.today - timedelta(days=15), dt_time(9, 0))
            ),
        )
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=self.today - timedelta(days=10), polyp_count=0
        )
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.addCleanup(self.pool.shutdown, wait=True)

    def wait_for_lock_waiter(self):
        """Return once another backend is blocked on a row lock (no timing guess)."""
        deadline = time.monotonic() + WAIT
        with connections["default"].cursor() as cursor:
            while time.monotonic() < deadline:
                cursor.execute(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
                if cursor.fetchone()[0]:
                    return
                time.sleep(0.05)
        self.fail("No backend ever waited on the Box lock.")

    def enroll(self, *, hold=None, release=None, barrier=None):
        def run():
            if barrier is not None:
                barrier.wait(WAIT)
            with transaction.atomic():
                episode, created = enroll_origin_box_as_admin(
                    actor=self.admin,
                    organization=self.org_a,
                    box=self.box,
                )
                if hold is not None:
                    hold.set()
                    release.wait(WAIT)
            return (episode.pk, created)

        return run

    def test_enrollment_waiting_on_the_box_lock_does_not_audit_again(self):
        holding, release = threading.Event(), threading.Event()
        first = self.pool.submit(_worker(self.enroll(hold=holding, release=release)))
        self.assertTrue(holding.wait(WAIT))
        # The second caller starts while the first enrollment is uncommitted,
        # so a read before the lock would still see "not enrolled".
        second = self.pool.submit(_worker(self.enroll()))
        self.wait_for_lock_waiter()
        release.set()
        results = [first.result(WAIT), second.result(WAIT)]
        self.assertEqual([r[0] for r in results], ["ok", "ok"])
        self.assertEqual(results[0][1][0], results[1][1][0])
        self.assertEqual([r[1][1] for r in results], [True, False])
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)
        self.assertEqual(
            AuditLog.objects.filter(object_type="global_box_identity").count(), 1
        )

    def test_simultaneous_enrollments_audit_exactly_once(self):
        barrier = threading.Barrier(2)
        futures = [
            self.pool.submit(_worker(self.enroll(barrier=barrier))) for _ in range(2)
        ]
        results = [f.result(WAIT) for f in futures]
        self.assertEqual([r[0] for r in results], ["ok", "ok"])
        self.assertEqual(results[0][1][0], results[1][1][0])
        self.assertEqual(sorted(r[1][1] for r in results), [False, True])
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)
        self.assertEqual(
            AuditLog.objects.filter(object_type="global_box_identity").count(), 1
        )

    def test_concurrent_proposals_audit_one_enrollment(self):
        barrier = threading.Barrier(2)
        futures = [
            self.pool.submit(
                self.create(self.admin, self.payload(self.org_b), barrier)
            ),
            self.pool.submit(
                self.create(self.admin2, self.payload(self.org_c), barrier)
            ),
        ]
        self.assertEqual(sorted(f.result(WAIT)[0] for f in futures), ["ok", "refused"])
        self.assertEqual(
            AuditLog.objects.filter(object_type="global_box_identity").count(), 1
        )
        self.assertEqual(
            AuditLog.objects.filter(object_type="box_donation_proposal").count(), 1
        )

    def payload(self, destination, request_id=None):
        return {
            "request_id": str(request_id or uuid4()),
            "source_box_id": self.box.pk,
            "destination_institution_id": str(destination.portable_id),
            "history_verified": True,
            "history_sha256": box_donation.source_history_reference(
                self.org_a, self.box
            )["sha256"],
        }

    def create(self, actor, payload, barrier=None):
        def run():
            if barrier is not None:
                barrier.wait(WAIT)
            proposal, created = box_donation.create_proposal(
                actor=actor,
                organization=self.org_a,
                data=payload,
            )
            return (str(proposal.proposal_id), created)

        return _worker(run)

    def test_concurrent_proposals_for_one_box_yield_one_pending_and_one_identity(self):
        barrier = threading.Barrier(2)
        futures = [
            self.pool.submit(
                self.create(self.admin, self.payload(self.org_b), barrier)
            ),
            self.pool.submit(
                self.create(self.admin2, self.payload(self.org_c), barrier)
            ),
        ]
        results = sorted(f.result(WAIT)[0] for f in futures)
        self.assertEqual(results, ["ok", "refused"])
        refused = [f.result()[1] for f in futures if f.result()[0] == "refused"]
        self.assertEqual(refused, ["donation_already_pending"])
        self.assertEqual(BoxDonationProposal.objects.filter(state="pending").count(), 1)
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)

    def test_concurrent_identical_requests_create_once(self):
        barrier = threading.Barrier(2)
        payload = self.payload(self.org_b)
        futures = [
            self.pool.submit(self.create(self.admin, payload, barrier))
            for _ in range(2)
        ]
        results = [f.result(WAIT) for f in futures]
        self.assertEqual([r[0] for r in results], ["ok", "ok"])
        self.assertEqual(results[0][1][0], results[1][1][0])
        self.assertEqual(sorted(r[1][1] for r in results), [False, True])
        self.assertEqual(BoxDonationProposal.objects.count(), 1)

    def test_concurrent_cancellations_have_one_winner(self):
        proposal, _created = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data=self.payload(self.org_b),
        )
        barrier = threading.Barrier(2)

        def cancel(actor):
            def run():
                barrier.wait(WAIT)
                return box_donation.cancel_proposal(
                    actor=actor,
                    organization=self.org_a,
                    proposal_id=proposal.proposal_id,
                    data={"expected_revision": 1},
                ).revision

            return _worker(run)

        results = sorted(
            f.result(WAIT)
            for f in [
                self.pool.submit(cancel(self.admin)),
                self.pool.submit(cancel(self.admin2)),
            ]
        )
        self.assertEqual(results[0], ("ok", 2))
        self.assertEqual(results[1][0], "refused")
        self.assertIn(results[1][1], {"proposal_not_open", "stale_proposal_revision"})
        self.assertEqual(BoxDonationProposal.objects.get().revision, 2)

    def test_demotion_committed_while_waiting_is_observed(self):
        holding, release = threading.Event(), threading.Event()
        payload = self.payload(self.org_b)

        def demote():
            with transaction.atomic():
                # Membership changes lock the institution first.
                Organization.objects.select_for_update().get(pk=self.org_a.pk)
                OrganizationMembership.objects.filter(
                    user=self.admin, organization=self.org_a
                ).update(
                    role=OrganizationMembership.Role.VIEWER,
                )
                holding.set()
                release.wait(WAIT)
            return "demoted"

        demotion = self.pool.submit(_worker(demote))
        self.assertTrue(holding.wait(WAIT))
        creation = self.pool.submit(self.create(self.admin, payload))
        release.set()
        self.assertEqual(demotion.result(WAIT), ("ok", "demoted"))
        self.assertEqual(creation.result(WAIT), ("refused", "donation_admin_required"))
        self.assertEqual(BoxDonationProposal.objects.count(), 0)
        self.assertEqual(GlobalBoxIdentity.objects.count(), 0)

    def test_measurement_committed_while_waiting_makes_the_reference_stale(self):
        holding, release = threading.Event(), threading.Event()
        payload = self.payload(self.org_b)

        def measure():
            with transaction.atomic():
                BiologicalMeasurement.objects.create(
                    box=self.box, measured_on=date(2026, 3, 9), polyp_count=5
                )
                holding.set()
                release.wait(WAIT)
            return "measured"

        measurement = self.pool.submit(_worker(measure))
        self.assertTrue(holding.wait(WAIT))
        creation = self.pool.submit(self.create(self.admin, payload))
        release.set()
        self.assertEqual(measurement.result(WAIT), ("ok", "measured"))
        self.assertEqual(creation.result(WAIT), ("refused", "source_history_changed"))
        self.assertEqual(GlobalBoxIdentity.objects.count(), 0)

    def test_concurrent_accept_and_cancel_have_one_winner_without_deadlock(self):
        proposal, _ = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data={**self.payload(self.org_b), "handover_mode": "in_person"},
        )
        barrier = threading.Barrier(2)

        def accept():
            barrier.wait(WAIT)
            return box_donation.accept_proposal(
                actor=self.admin_b,
                organization=self.org_b,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 1},
            ).state

        def cancel():
            barrier.wait(WAIT)
            return box_donation.cancel_proposal(
                actor=self.admin,
                organization=self.org_a,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 1},
            ).state

        results = sorted(
            f.result(WAIT)
            for f in (
                self.pool.submit(_worker(accept)),
                self.pool.submit(_worker(cancel)),
            )
        )
        self.assertEqual(results[0][0], "ok")
        self.assertIn(results[0][1], {"accepted", "cancelled"})
        self.assertEqual(results[1][0], "refused")
        proposal.refresh_from_db()
        self.assertEqual(proposal.state, results[0][1])
        self.assertEqual(proposal.revision, 2)

    def test_concurrent_accept_and_record_serialize_on_box_lock(self):
        proposal, _ = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data={**self.payload(self.org_b), "handover_mode": "in_person"},
        )
        barrier = threading.Barrier(2)

        def accept():
            barrier.wait(WAIT)
            return box_donation.accept_proposal(
                actor=self.admin_b,
                organization=self.org_b,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 1},
            ).state

        def record():
            barrier.wait(WAIT)
            create_biological_measurement(
                box_id=self.box.pk,
                organization_ids=[self.org_a.pk],
                user=self.admin,
                data={
                    "measured_on": self.today - timedelta(days=3),
                    "polyp_count": 7,
                    "ephyrae_count": 0,
                },
            )
            return "recorded"

        accept_future = self.pool.submit(_worker(accept))
        record_future = self.pool.submit(_worker(record))
        accept_res = accept_future.result(WAIT)
        record_res = record_future.result(WAIT)

        # Measurement always succeeds (box stays active whether pending or accepted).
        self.assertEqual(record_res, ("ok", "recorded"))
        proposal.refresh_from_db()
        if accept_res[0] == "ok":
            # Accept committed first, then measurement succeeded on the active box.
            self.assertEqual(proposal.state, "accepted")
        else:
            # Measurement committed first, so accept observed stale history.
            self.assertEqual(accept_res, ("refused", "source_history_changed"))
            self.assertEqual(proposal.state, "pending")

    def test_concurrent_handover_and_record_serialize_on_box_lock(self):
        proposal, _ = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data={**self.payload(self.org_b), "handover_mode": "shipped"},
        )
        box_donation.accept_proposal(
            actor=self.admin_b,
            organization=self.org_b,
            proposal_id=proposal.proposal_id,
            data={"expected_revision": 1},
        )
        barrier = threading.Barrier(2)
        handover_day = self.today - timedelta(days=5)
        record_day = self.today - timedelta(days=2)

        def handover():
            barrier.wait(WAIT)
            return box_donation.handover_proposal(
                actor=self.admin,
                organization=self.org_a,
                proposal_id=proposal.proposal_id,
                data={
                    "expected_revision": 2,
                    "handover_date": handover_day.isoformat(),
                },
            ).state

        def record():
            barrier.wait(WAIT)
            create_biological_measurement(
                box_id=self.box.pk,
                organization_ids=[self.org_a.pk],
                user=self.admin,
                data={"measured_on": record_day, "polyp_count": 4, "ephyrae_count": 0},
            )
            return "recorded"

        h_res = self.pool.submit(_worker(handover))
        r_res = self.pool.submit(_worker(record))
        handover_res, record_res = h_res.result(WAIT), r_res.result(WAIT)

        # Exactly one wins: either handover wins and record gets box_transferred,
        # or record wins and earlier handover_date is refused.
        self.assertEqual(sorted([handover_res[0], record_res[0]]), ["ok", "refused"])
        self.box.refresh_from_db()
        if handover_res[0] == "ok":
            self.assertEqual(record_res, ("refused", "box_transferred"))
            self.assertEqual(self.box.status, Box.Status.TRANSFERRED)
        else:
            self.assertEqual(
                handover_res, ("refused", "handover_date_before_last_event")
            )
            self.assertEqual(self.box.status, Box.Status.ACTIVE)

    def test_concurrent_handover_and_refuse_have_one_winner_without_deadlock(self):
        proposal, _ = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data={**self.payload(self.org_b), "handover_mode": "in_person"},
        )
        box_donation.accept_proposal(
            actor=self.admin_b,
            organization=self.org_b,
            proposal_id=proposal.proposal_id,
            data={"expected_revision": 1},
        )
        barrier = threading.Barrier(2)

        def handover():
            barrier.wait(WAIT)
            return box_donation.handover_proposal(
                actor=self.admin,
                organization=self.org_a,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 2, "handover_date": self.today.isoformat()},
            ).state

        def refuse():
            barrier.wait(WAIT)
            return box_donation.refuse_proposal(
                actor=self.admin_b,
                organization=self.org_b,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 2},
            ).state

        results = sorted(
            f.result(WAIT)
            for f in (
                self.pool.submit(_worker(handover)),
                self.pool.submit(_worker(refuse)),
            )
        )
        self.assertEqual(results[0][0], "ok")
        self.assertIn(results[0][1], {"given", "refused"})
        self.assertEqual(results[1][0], "refused")
        self.box.refresh_from_db()
        if results[0][1] == "given":
            self.assertEqual(self.box.status, Box.Status.TRANSFERRED)
        else:
            self.assertEqual(self.box.status, Box.Status.ACTIVE)

    def test_concurrent_cancel_and_not_received_after_handover_return_once(self):
        proposal, _ = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data={**self.payload(self.org_b), "handover_mode": "shipped"},
        )
        box_donation.accept_proposal(
            actor=self.admin_b,
            organization=self.org_b,
            proposal_id=proposal.proposal_id,
            data={"expected_revision": 1},
        )
        box_donation.handover_proposal(
            actor=self.admin,
            organization=self.org_a,
            proposal_id=proposal.proposal_id,
            data={
                "expected_revision": 2,
                "handover_date": (self.today - timedelta(days=1)).isoformat(),
            },
        )
        barrier = threading.Barrier(2)

        def cancel():
            barrier.wait(WAIT)
            return box_donation.cancel_proposal(
                actor=self.admin,
                organization=self.org_a,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 3, "thermal_zone_id": self.zone_a.pk},
            ).state

        def not_received():
            barrier.wait(WAIT)
            return box_donation.mark_not_received_proposal(
                actor=self.admin2,
                organization=self.org_a,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 3, "thermal_zone_id": self.zone_a2.pk},
            ).state

        results = sorted(
            f.result(WAIT)
            for f in (
                self.pool.submit(_worker(cancel)),
                self.pool.submit(_worker(not_received)),
            )
        )
        self.assertEqual(results[0][0], "ok")
        self.assertIn(results[0][1], {"cancelled", "not_received"})
        self.assertEqual(results[1][0], "refused")
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.assertEqual(
            BoxMovement.objects.filter(
                box=self.box, kind=BoxMovement.Kind.REACTIVATION
            ).count(),
            1,
        )

    def test_concurrent_idempotent_accept_commits_once(self):
        proposal, _ = box_donation.create_proposal(
            actor=self.admin,
            organization=self.org_a,
            data={**self.payload(self.org_b), "handover_mode": "in_person"},
        )
        request_id = str(uuid4())
        barrier = threading.Barrier(2)

        def accept():
            barrier.wait(WAIT)
            updated = box_donation.accept_proposal(
                actor=self.admin_b,
                organization=self.org_b,
                proposal_id=proposal.proposal_id,
                data={"expected_revision": 1, "request_id": request_id},
            )
            return (updated.state, updated.revision)

        results = [
            f.result(WAIT)
            for f in (
                self.pool.submit(_worker(accept)),
                self.pool.submit(_worker(accept)),
            )
        ]
        self.assertEqual(results, [("ok", ("accepted", 2)), ("ok", ("accepted", 2))])
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.org_b, metadata__event="box_donation_accepted"
            ).count(),
            1,
        )
