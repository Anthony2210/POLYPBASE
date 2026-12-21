"""Ownership episodes across institutions: one Box row per holder, reused on return.

Fixture names and codes are synthetic; no real aquarium data.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
import threading
from unittest import skipUnless
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError as ModelValidationError
from django.db import IntegrityError, connection, connections, transaction
from django.http import Http404
from django.test import TransactionTestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.exceptions import ValidationError
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain
from config.disposable_postgres import DisposablePostgresFlushMixin

from .box_donation import _current_episode_problem
from .box_ownership import (
    append_ownership_episode,
    enroll_origin_box,
    former_representation,
    latest_episode_of_box,
    verify_ownership_chain,
)
from .identity_resolution import resolve_box_global_id
from .models import (
    Box,
    BoxDonationProposal,
    BoxGlobalIdentity,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    new_box_global_identity,
)
from .test_box_donation import DonationTestCase
from .test_box_ownership import BoxOwnershipTestCase

T0 = timezone.now().replace(microsecond=0) - timedelta(days=30)


def box_snapshot(box):
    return Box.objects.filter(pk=box.pk).values().get()


class DonatedChainTestCase(BoxOwnershipTestCase):
    """a1 (A) and b1 (B) carry the same Global ID: one row per holder."""

    def donate_to_b(self, at=T0):
        origin = enroll_origin_box(organization=self.org_a, box=self.a1)
        arrival = append_ownership_episode(
            identity=origin.identity,
            organization=self.org_b,
            local_box=self.b1,
            handoff_at=at,
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        return origin, arrival


class TwoInstitutionChainTests(DonatedChainTestCase):
    def test_identity_has_one_row_in_each_institution(self):
        origin, arrival = self.donate_to_b()
        identity = origin.identity
        self.assertEqual(former_representation(identity, self.org_a).pk, self.a1.pk)
        self.assertEqual(former_representation(identity, self.org_b).pk, self.b1.pk)
        self.assertIsNone(former_representation(identity, self.org_c))
        origin.refresh_from_db()
        self.assertEqual(origin.ended_at, T0)
        self.assertEqual((arrival.sequence, arrival.started_at), (2, T0))
        self.assertIsNone(arrival.ended_at)
        self.assertEqual(verify_ownership_chain(identity), [])
        # Rows never move: each keeps its institution and Local ID.
        for box, org, code in (
            (self.a1, self.org_a, "OWN-A.001"),
            (self.b1, self.org_b, "OWN-B.001"),
        ):
            box.refresh_from_db()
            self.assertEqual((box.organization_id, box.global_code), (org.pk, code))

    def test_each_institution_resolves_only_its_own_row(self):
        self.donate_to_b()
        global_id = self.a1.global_identity_id
        for org, own in ((self.org_a, self.a1), (self.org_b, self.b1)):
            scoped = Box.objects.filter(organization=org)
            self.assertEqual(resolve_box_global_id(scoped, global_id).pk, own.pk)
            self.assertEqual(
                list(
                    scoped.filter(global_identity_id=global_id).values_list(
                        "pk", flat=True
                    )
                ),
                [own.pk],
            )
        # C holds a row with the Global ID but never joined this chain.
        self.assertEqual(
            resolve_box_global_id(
                Box.objects.filter(organization=self.org_c), global_id
            ).pk,
            self.c1.pk,
        )
        unrelated = self.box(self.org_c, "OWN-C.002")
        with self.assertRaises(Http404):
            resolve_box_global_id(
                Box.objects.filter(organization=self.org_c, pk=unrelated.pk), global_id
            )

    def test_children_of_each_row_stay_with_their_institution(self):
        BiologicalMeasurement.objects.create(
            box=self.a1,
            measured_on=T0.date() - timedelta(days=1),
            polyp_count=0,
            strobila_count=0,
        )
        self.donate_to_b()
        BiologicalMeasurement.objects.create(
            box=self.b1,
            measured_on=T0.date() + timedelta(days=1),
            polyp_count=3,
            strobila_count=None,
        )
        a_counts = list(
            BiologicalMeasurement.objects.filter(
                box__organization=self.org_a
            ).values_list("box_id", "strobila_count")
        )
        b_counts = list(
            BiologicalMeasurement.objects.filter(
                box__organization=self.org_b
            ).values_list("box_id", "strobila_count")
        )
        # 0 stays 0 and empty stays empty, each on its own holder's row.
        self.assertEqual(a_counts, [(self.a1.pk, 0)])
        self.assertEqual(b_counts, [(self.b1.pk, None)])

    def test_sender_sees_its_episode_as_no_longer_current(self):
        origin, _arrival = self.donate_to_b()
        latest = latest_episode_of_box(self.a1)
        self.assertEqual(latest.pk, origin.pk)
        self.assertIsNotNone(_current_episode_problem(self.org_a, latest))
        self.assertIsNone(
            _current_episode_problem(self.org_b, latest_episode_of_box(self.b1))
        )


class ReturnReusesFormerRowTests(DonatedChainTestCase):
    def return_to_a(self, at=T0 + timedelta(days=10), **kwargs):
        return append_ownership_episode(
            identity=GlobalBoxIdentity.objects.get(
                box_identity=self.a1.global_identity
            ),
            organization=self.org_a,
            handoff_at=at,
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
            **kwargs,
        )

    def test_return_reuses_the_former_row_and_local_id(self):
        origin, arrival = self.donate_to_b()
        before = box_snapshot(self.a1)
        back = self.return_to_a()
        self.assertEqual(
            (back.sequence, back.organization_id, back.local_box_id),
            (3, self.org_a.pk, self.a1.pk),
        )
        # No row is created, moved or rewritten; the old Local ID comes back.
        self.assertEqual(box_snapshot(self.a1), before)
        self.assertEqual(Box.objects.filter(organization=self.org_a).count(), 2)
        self.assertEqual(
            list(
                self.a1.ownership_episodes.order_by("sequence").values_list(
                    "sequence", flat=True
                )
            ),
            [1, 3],
        )
        origin.refresh_from_db()
        arrival.refresh_from_db()
        self.assertEqual(origin.ended_at, T0)  # the first holding stays closed
        self.assertEqual(arrival.ended_at, back.started_at)
        self.assertEqual(latest_episode_of_box(self.a1).pk, back.pk)
        self.assertIsNone(_current_episode_problem(self.org_a, back))
        self.assertEqual(verify_ownership_chain(back.identity), [])
        # Re-enrolling the reused row finds its current episode, never a new chain.
        self.assertEqual(
            enroll_origin_box(organization=self.org_a, box=self.a1).pk, back.pk
        )
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)

    def test_return_accepts_the_former_row_explicitly(self):
        self.donate_to_b()
        self.assertEqual(self.return_to_a(local_box=self.a1).local_box_id, self.a1.pk)

    def test_return_refuses_a_second_row_in_the_same_institution(self):
        self.donate_to_b()
        with self.assertRaises(ValidationError) as caught:
            self.return_to_a(local_box=self.a2)
        self.assertEqual(
            caught.exception.get_codes(), {"box": "box_representation_not_reused"}
        )
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 2)
        self.assertIsNone(latest_episode_of_box(self.b1).ended_at)

    def test_model_refuses_another_row_even_without_the_service(self):
        _origin, arrival = self.donate_to_b()
        at = T0 + timedelta(days=5)
        with self.assertRaises(ModelValidationError), transaction.atomic():
            arrival.ended_at = at
            arrival.save(update_fields=["ended_at"])
            BoxOwnershipEpisode.objects.create(
                identity=arrival.identity,
                sequence=3,
                organization=self.org_a,
                local_box=self.a2,
                started_at=at,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 2)

    def test_chain_check_reports_a_second_row_per_institution(self):
        _origin, arrival = self.donate_to_b()
        at = T0 + timedelta(days=5)
        with transaction.atomic():
            arrival.ended_at = at
            arrival.save(update_fields=["ended_at"])
            # Bypass save(): simulate corrupt data written outside the model.
            BoxOwnershipEpisode.objects.bulk_create(
                [
                    BoxOwnershipEpisode(
                        identity=arrival.identity,
                        sequence=3,
                        organization=self.org_a,
                        local_box=self.a2,
                        started_at=at,
                        arrival_transfer_id=uuid4(),
                        arrival_item_id=uuid4(),
                    )
                ]
            )
        self.assertIn(
            "representation_not_reused", verify_ownership_chain(arrival.identity)
        )


class AppendRefusalTests(BoxOwnershipTestCase):
    def test_first_arrival_needs_the_receivers_own_row(self):
        origin = enroll_origin_box(organization=self.org_a, box=self.a1)
        with self.assertRaises(ValidationError) as caught:
            append_ownership_episode(
                identity=origin.identity,
                organization=self.org_b,
                handoff_at=T0,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        self.assertEqual(
            caught.exception.get_codes(), {"box": "box_representation_required"}
        )
        origin.refresh_from_db()
        self.assertIsNone(origin.ended_at)

    def test_receiving_row_must_carry_the_chain_global_id(self):
        origin = enroll_origin_box(organization=self.org_a, box=self.a1)
        other = self.box(self.org_b, "OWN-B.002")
        with self.assertRaises(ValidationError):
            append_ownership_episode(
                identity=origin.identity,
                organization=self.org_b,
                local_box=other,
                handoff_at=T0,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        origin.refresh_from_db()
        self.assertIsNone(origin.ended_at)
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)

    def test_receiving_row_must_belong_to_the_receiver(self):
        origin = enroll_origin_box(organization=self.org_a, box=self.a1)
        with self.assertRaises(ValidationError):
            append_ownership_episode(
                identity=origin.identity,
                organization=self.org_b,
                local_box=self.c1,
                handoff_at=T0,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)

    def test_current_holder_cannot_hand_off_to_itself(self):
        origin = enroll_origin_box(organization=self.org_a, box=self.a1)
        with self.assertRaises(ValidationError):
            append_ownership_episode(
                identity=origin.identity,
                organization=self.org_a,
                handoff_at=T0,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )

    def test_unlinked_legacy_chain_cannot_change_institution(self):
        legacy = GlobalBoxIdentity.objects.create()
        BoxOwnershipEpisode.objects.create(
            identity=legacy, sequence=1, organization=self.org_a, local_box=self.a2
        )
        b2 = self.box(self.org_b, "OWN-B.002", global_identity=self.a2.global_identity)
        with self.assertRaises(ValidationError):
            append_ownership_episode(
                identity=legacy,
                organization=self.org_b,
                local_box=b2,
                handoff_at=T0,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        self.assertEqual(legacy.ownership_episodes.count(), 1)

    def test_a_row_serves_a_single_chain(self):
        origin = enroll_origin_box(organization=self.org_a, box=self.a1)
        other = GlobalBoxIdentity.objects.create()
        with self.assertRaises(ModelValidationError):
            BoxOwnershipEpisode.objects.create(
                identity=other, sequence=1, organization=self.org_a, local_box=self.a1
            )
        self.assertEqual(list(self.a1.ownership_episodes.all()), [origin])

    def test_database_refuses_two_current_episodes_on_one_row(self):
        enroll_origin_box(organization=self.org_a, box=self.a1)
        row = BoxOwnershipEpisode(
            identity=GlobalBoxIdentity.objects.create(),
            sequence=1,
            organization=self.org_a,
            local_box=self.a1,
        )
        with self.assertRaises(IntegrityError), transaction.atomic():
            BoxOwnershipEpisode.objects.bulk_create([row])


class SingleInstitutionBoxesUnchangedTests(BoxOwnershipTestCase):
    def test_enrolled_and_unenrolled_boxes_keep_their_rows(self):
        before = {box.pk: box_snapshot(box) for box in (self.a1, self.a2)}
        episode = enroll_origin_box(organization=self.org_a, box=self.a1)
        self.assertEqual(latest_episode_of_box(self.a1).pk, episode.pk)
        self.assertIsNone(latest_episode_of_box(self.a2))
        self.assertEqual(
            former_representation(episode.identity, self.org_a).pk, self.a1.pk
        )
        self.assertEqual({pk: box_snapshot(Box(pk=pk)) for pk in before}, before)
        self.assertEqual(verify_ownership_chain(episode.identity), [])


class ArrivalProposalProvenanceTests(DonationTestCase):
    def setUp(self):
        super().setUp()
        response = self.create()
        self.assertEqual(response.status_code, 201, response.data)
        self.proposal = BoxDonationProposal.objects.get()
        self.box_b = Box.objects.create(
            organization=self.org_b,
            strain=self.strain,
            global_code="DON-BBB-1.001",
            box_number="001",
            global_identity=self.box_a.global_identity,
        )

    def append(self, organization, local_box, proposal=None):
        return append_ownership_episode(
            identity=self.proposal.identity,
            organization=organization,
            local_box=local_box,
            handoff_at=T0,
            arrival_proposal=proposal or self.proposal,
        )

    def test_proposal_cites_the_arrival_once(self):
        arrival = self.append(self.org_b, self.box_b)
        self.assertEqual(arrival.arrival_proposal_id, self.proposal.pk)
        self.assertIsNone(arrival.arrival_transfer_id)
        self.assertEqual(verify_ownership_chain(arrival.identity), [])

    def test_proposal_must_target_the_receiving_institution(self):
        box_c = Box.objects.create(
            organization=self.org_c,
            strain=self.strain_c,
            global_code="DON-CCC-1.050",
            box_number="050",
            global_identity=self.box_a.global_identity,
        )
        with self.assertRaises(ValidationError):
            self.append(self.org_c, box_c)
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)

    def test_provenance_check_refuses_two_sources_or_none(self):
        origin = latest_episode_of_box(self.box_a)
        base = {
            "identity": origin.identity,
            "sequence": 2,
            "organization": self.org_b,
            "local_box": self.box_b,
            "started_at": T0,
        }
        for extra in (
            {},
            {
                "arrival_proposal": self.proposal,
                "arrival_transfer_id": uuid4(),
                "arrival_item_id": uuid4(),
            },
            {"arrival_proposal": self.proposal, "arrival_transfer_id": uuid4()},
        ):
            with (
                self.subTest(fields=sorted(extra)),
                self.assertRaises(IntegrityError),
                transaction.atomic(),
            ):
                BoxOwnershipEpisode.objects.bulk_create(
                    [BoxOwnershipEpisode(**base, **extra)]
                )
        origin_row = BoxOwnershipEpisode(
            identity=GlobalBoxIdentity.objects.create(),
            sequence=1,
            organization=self.org_a,
            local_box=self.box_a_other,
            arrival_proposal=self.proposal,
        )
        with self.assertRaises(IntegrityError), transaction.atomic():
            BoxOwnershipEpisode.objects.bulk_create([origin_row])


class EpisodeRouteIsolationTests(DonatedChainTestCase):
    def test_global_id_route_answers_each_holder_with_its_own_row(self):
        self.donate_to_b()
        user = get_user_model().objects.create_user(
            username="own-reader", email="own-reader@example.test", password="pw"
        )
        for org in (self.org_a, self.org_b):
            OrganizationMembership.objects.create(
                user=user, organization=org, role=OrganizationMembership.Role.VIEWER
            )
        client = APIClient()
        client.force_login(user)
        url = reverse("api_box_global_id_resolve", args=[self.a1.global_identity_id])
        for org, own in ((self.org_a, self.a1), (self.org_b, self.b1)):
            client.credentials(HTTP_X_ORGANIZATION_ID=str(org.pk))
            response = client.get(url)
            self.assertEqual(response.status_code, 200)
            self.assertEqual(
                (response.data["id"], response.data["global_code"]),
                (own.pk, own.global_code),
            )


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL row locks.")
class ConcurrentReturnPostgresTests(DisposablePostgresFlushMixin, TransactionTestCase):
    def setUp(self):
        self.org_a = Organization.objects.create(name="PG reuse A", slug="pg-reuse-a")
        self.org_b = Organization.objects.create(name="PG reuse B", slug="pg-reuse-b")
        species = Species.objects.create(scientific_name="PG reuse species")
        strain = Strain.objects.create(
            species=species, organization=self.org_a, code="PG-RUS"
        )
        global_id = new_box_global_identity(
            BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
        )
        self.row_a, self.row_b = (
            Box.objects.create(
                organization=org,
                strain=strain,
                global_code=f"PG-RUS.00{n}",
                box_number=f"00{n}",
                global_identity=global_id,
            )
            for n, org in enumerate((self.org_a, self.org_b), start=1)
        )
        origin = enroll_origin_box(organization=self.org_a, box=self.row_a)
        self.identity = origin.identity
        append_ownership_episode(
            identity=self.identity,
            organization=self.org_b,
            local_box=self.row_b,
            handoff_at=T0,
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.addCleanup(self.pool.shutdown, wait=True)

    def test_concurrent_returns_append_one_episode_on_the_former_row(self):
        barrier = threading.Barrier(2)

        def return_to_a():
            try:
                barrier.wait(20)
                append_ownership_episode(
                    identity=self.identity,
                    organization=self.org_a,
                    handoff_at=T0 + timedelta(days=1),
                    arrival_transfer_id=uuid4(),
                    arrival_item_id=uuid4(),
                )
                return "ok"
            except ValidationError as error:
                return error.get_codes()["box"]
            except IntegrityError:
                return "integrity_error"
            finally:
                connections.close_all()

        outcomes = sorted(
            future.result(20)
            for future in [self.pool.submit(return_to_a) for _ in range(2)]
        )
        self.assertEqual(outcomes, ["box_ownership_conflict", "ok"])
        self.assertEqual(
            list(
                BoxOwnershipEpisode.objects.order_by("sequence").values_list(
                    "sequence", "local_box_id", "ended_at"
                )
            ),
            [
                (1, self.row_a.pk, T0),
                (2, self.row_b.pk, T0 + timedelta(days=1)),
                (3, self.row_a.pk, None),
            ],
        )
        self.assertEqual(verify_ownership_chain(self.identity), [])
