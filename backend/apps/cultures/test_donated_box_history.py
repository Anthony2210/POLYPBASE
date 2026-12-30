import csv
from datetime import UTC, datetime, timedelta
from unittest.mock import patch
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db.models import QuerySet
from django.test import override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership, UserProfilePhoto
from apps.accounts.test_profile_photo import flat_jpeg
from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
    Observation,
)

from .box_ownership import append_ownership_episode, enroll_origin_box
from .models import (
    Box,
    BoxDonationProposal,
    BoxLocation,
    BoxMovement,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    ThermalZone,
)
from .test_box_donation_steps import (
    DonationStepsBase,
    accept_url,
    cancel_url,
    handover_url,
    not_received_url,
)
from .test_box_ownership import BoxOwnershipTestCase

FIRST = datetime(2026, 1, 19, tzinfo=UTC)
SECOND = FIRST + timedelta(days=14)
THIRD = SECOND + timedelta(days=14)
ROLE = OrganizationMembership.Role


def history_url(box):
    return reverse("api_donated_box_history", args=[box.pk])


@override_settings(SECURE_SSL_REDIRECT=False)
class DonatedBoxHistoryTests(BoxOwnershipTestCase):
    @classmethod
    def box(cls, organization, code, zone=None, global_identity=None):
        # Original temperature evidence requires a canonical workbook label.
        prefix, number = code.split(".")
        return super().box(
            organization, f"OWN-{prefix[-1] * 3}-1.{number}", zone, global_identity
        )

    @classmethod
    def setUpTestData(cls):
        super().setUpTestData()
        cls.zone_b = ThermalZone.objects.create(organization=cls.org_b, name="Tank B")
        cls.people = {}
        for organization, role in (
            (cls.org_a, ROLE.ADMIN),
            (cls.org_b, ROLE.LAB_TECHNICIAN),
            (cls.org_b, ROLE.VIEWER),
            (cls.org_c, ROLE.VIEWER),
        ):
            index = len(cls.people)
            user = get_user_model().objects.create_user(
                username=f"actor-private-{index}",
                email=f"private-{index}@example.test",
                first_name="PrivateFirst",
                last_name="PrivateLast",
            )
            OrganizationMembership.objects.create(
                organization=organization, user=user, role=role
            )
            cls.people[organization.pk, role] = user
        cls.viewer = cls.people[cls.org_b.pk, ROLE.VIEWER]
        cls.sender = cls.people[cls.org_a.pk, ROLE.ADMIN]

    def get(
        self,
        box,
        org=None,
        role=ROLE.VIEWER,
        endpoint="api_donated_box_history",
        **params,
    ):
        org = org or self.org_b
        self.client = APIClient()
        self.client.force_authenticate(self.people[org.pk, role])
        return self.client.get(
            reverse(endpoint, args=[box.pk]),
            params,
            HTTP_X_ORGANIZATION_ID=str(org.pk),
        )

    def slices(self, *args, **kwargs):
        response = self.get(*args, **kwargs)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertIn("no-store", response["Cache-Control"])
        return response.json()["slices"]

    def first(self):
        episode = enroll_origin_box(organization=self.org_a, box=self.a1)
        return self.handoff(episode, self.b1, FIRST)

    def handoff(self, previous, recipient, at):
        episode = append_ownership_episode(
            identity=previous.identity,
            organization=recipient.organization,
            local_box=recipient,
            handoff_at=at,
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        Box.objects.filter(pk=previous.local_box_id).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        Box.objects.filter(pk=recipient.pk).update(status=Box.Status.ACTIVE)
        return episode

    def record(self, box, day, count=0, **kwargs):
        return BiologicalMeasurement.objects.create(
            box=box, measured_on=day, polyp_count=count, **kwargs
        )

    def stay(self, box, zone, at, **kwargs):
        return BoxLocation.objects.create(
            box=box, thermal_zone=zone, starts_at=at, **kwargs
        )

    def temperature(self, zone, day, value=0):
        return DailyTemperature.objects.create(
            thermal_zone=zone, date=day, average_temperature_c=value
        )

    def historical_temperature(self, measurement, value):
        iso = measurement.measured_on.isocalendar()
        reading = HistoricalTemperatureReading.objects.create(
            biological_measurement=measurement,
            iso_year=iso.year,
            iso_week=iso.week,
            temperature_c=value,
        )
        HistoricalTemperatureEvidence.objects.create(
            reading=reading,
            source_file="private-source.xlsx",
            source_sha256="a" * 64,
            sheet="S",
            temperature_cell="C3",
            source_value=value,
            source_box=measurement.box.global_code,
            polyp_cell="F3",
            polyp_value=str(measurement.polyp_count),
            ephyrae_cell="F4",
            ephyrae_value=str(measurement.ephyrae_count),
            week_cell="F1",
            week_value=str(iso.week),
            source_iso_year=iso.year,
            source_iso_week=iso.week,
        )

    def test_never_donated_detail_is_unchanged(self):
        self.record(self.a1, FIRST.date(), notes="Ordinary local note")

        def detail():
            result = self.get(self.a1, self.org_a, ROLE.ADMIN, "api_box_detail")
            self.assertEqual(result.status_code, 200, result.data)
            return result.json()

        before = detail()
        self.assertEqual(
            before["biological_measurements"][0]["notes"], "Ordinary local note"
        )
        self.assertEqual(self.slices(self.a1, self.org_a, ROLE.ADMIN), [])
        enroll_origin_box(organization=self.org_a, box=self.a1)
        self.assertEqual(self.slices(self.a1, self.org_a, ROLE.ADMIN), [])
        self.assertEqual(detail(), before)

    def test_donated_history_never_contains_a_photo_url(self):
        self.first()
        UserProfilePhoto.objects.create(user=self.sender, jpeg=flat_jpeg())
        self.record(
            self.a1,
            (FIRST - timedelta(days=12)).date(),
            user=self.sender,
            original_observer=self.sender,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            notes="Donor demo note",
        )
        response = self.get(self.b1)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertTrue(response.json()["slices"])
        content = response.content.decode()
        self.assertNotIn("photo_url", content)
        self.assertNotIn("/api/profile/photo", content)

    def test_receiver_roles_get_only_allow_list_with_explicit_redaction(self):
        self.first()
        before = FIRST - timedelta(days=12)
        Box.objects.filter(pk=self.a1.pk).update(notes="Private box note")
        observed = self.record(
            self.a1,
            before.date(),
            strobila_count=None,
            salinity_psu=0,
            user=self.sender,
            original_observer=self.sender,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            notes="Private record note",
        )
        self.record(
            self.a1, before.date(), 99, duplicate_of=observed, notes="Private duplicate"
        )
        self.record(self.a1, FIRST.date() + timedelta(days=1), 98)
        self.record(self.b1, FIRST.date(), 7)
        Observation.objects.create(
            box=self.a1, notes="Private observation", user=self.sender
        )
        movement = BoxMovement.objects.create(
            box=self.a1,
            moved_at=before,
            to_thermal_zone=self.zone_a,
            user=self.sender,
            notes="Private movement note",
        )
        BoxMovement.objects.create(
            box=self.a1, moved_at=FIRST, to_thermal_zone=self.zone_a
        )
        stay = self.stay(self.a1, self.zone_a, before, notes="Private stay note")
        self.temperature(self.zone_a, before.date())
        self.temperature(self.zone_a, FIRST.date(), 88)
        self.historical_temperature(observed, "0.00")
        label = {"name": self.zone_a.name, "institution_name": self.org_a.name}
        payload = self.slices(self.b1)[0]
        self.assertEqual(
            self.slices(self.b1, self.org_b, ROLE.LAB_TECHNICIAN), [payload]
        )
        self.assertEqual(
            payload,
            {
                "sequence": 1,
                "institution_name": self.org_a.name,
                "is_local": False,
                "starts_at": None,
                "ends_at": FIRST.isoformat().replace("+00:00", "Z"),
                "handed_over_on": None,
                "disclosure": {
                    "box_notes": "not_shared",
                    "record_notes": "not_shared",
                    "movement_notes": "not_shared",
                    "location_notes": "not_shared",
                    "observations": "not_shared",
                    "authors": "not_shared",
                },
                "records": [
                    {
                        "measured_on": before.date().isoformat(),
                        "week_start": observed.week_start.isoformat(),
                        "temporal_precision": "legacy_unverified",
                        "polyp_count": 0,
                        "ephyrae_count": 0,
                        "strobila_count": None,
                        "salinity_psu": "0.00",
                        "polyp_count_estimated": None,
                        "ephyrae_count_estimated": None,
                        "culture_status": "not_specified",
                        "needs_attention": False,
                    }
                ],
                "movements": [
                    {
                        "moved_at": before.isoformat().replace("+00:00", "Z"),
                        "kind": "unclassified",
                        "from_location": None,
                        "to_location": label,
                    }
                ],
                "locations": [
                    {
                        "location": label,
                        "starts_at": before.isoformat().replace("+00:00", "Z"),
                        "ends_at": FIRST.isoformat().replace("+00:00", "Z"),
                        "end_date_unknown": False,
                    }
                ],
                "daily_temperatures": [
                    {
                        "date": before.date().isoformat(),
                        "location": label,
                        "average_temperature_c": 0,
                        "min_temperature_c": None,
                        "max_temperature_c": None,
                    }
                ],
                "historical_temperatures": [
                    {"iso_year": 2026, "iso_week": 2, "temperature_c": "0.00"}
                ],
            },
        )
        full_json = self.get(self.b1).content.decode()
        for private in (
            "Private",
            "actor-private",
            "@example.test",
            "private-source",
            self.a1.global_code,
            str(self.a1.global_identity_id),
        ):
            self.assertNotIn(private, full_json)
        Box.objects.filter(pk=self.a1.pk).update(notes="")
        BiologicalMeasurement.objects.filter(pk=observed.pk).update(notes=None)
        BoxMovement.objects.filter(pk=movement.pk).update(notes="")
        BoxLocation.objects.filter(pk=stay.pk).update(notes="")
        Observation.objects.filter(box=self.a1).delete()
        self.assertEqual(self.slices(self.b1), [payload])

    def test_three_holders_and_former_holders(self):
        second = self.first()
        self.handoff(second, self.c1, SECOND)
        self.record(self.a1, FIRST.date() - timedelta(days=8), 1)
        self.record(self.b1, FIRST.date() - timedelta(days=3), 9)
        b_day = SECOND.date() - timedelta(days=3)
        self.record(self.b1, b_day, 2)
        self.record(self.c1, SECOND.date(), 3)
        a, b = self.slices(self.c1, self.org_c)
        self.assertEqual(
            [a["institution_name"], b["institution_name"]],
            [self.org_a.name, self.org_b.name],
        )
        self.assertEqual(
            [r["polyp_count"] for row in (a, b) for r in row["records"]], [1, 2]
        )
        self.assertEqual(b["records"][0]["measured_on"], b_day.isoformat())
        self.assertEqual(self.slices(self.a1, self.org_a, ROLE.ADMIN), [])
        self.assertEqual(self.slices(self.b1), [])
        self.assertEqual(self.get(self.c1, self.org_a, ROLE.ADMIN).status_code, 404)
        self.assertEqual(self.get(self.b1, self.org_c).status_code, 404)
        local = self.get(self.a1, self.org_a, ROLE.ADMIN, "api_box_detail").json()
        self.assertEqual(
            [row["polyp_count"] for row in local["biological_measurements"]], [1]
        )

    def test_return_reuses_same_box_and_does_not_fill_away_period(self):
        second = self.first()
        old = FIRST - timedelta(days=3)
        self.stay(self.a1, self.zone_a, old)
        self.record(self.a1, old.date(), 1)
        self.record(self.a1, (FIRST + timedelta(days=2)).date(), 99)
        self.record(self.b1, (FIRST + timedelta(days=3)).date(), 2)
        self.temperature(self.zone_a, old.date())
        self.temperature(self.zone_a, (FIRST + timedelta(days=2)).date(), 99)
        returned = self.handoff(second, self.a1, SECOND)
        back = SECOND + timedelta(days=2)
        self.stay(self.a1, self.zone_a, back)
        self.record(self.a1, back.date(), 3)
        self.temperature(self.zone_a, back.date(), 3)
        a, b = self.slices(self.a1, self.org_a, ROLE.ADMIN)
        self.assertEqual(
            [(a["sequence"], a["is_local"]), (b["sequence"], b["is_local"])],
            [(1, True), (2, False)],
        )
        self.assertEqual([r["polyp_count"] for r in a["records"]], [1])
        self.assertEqual([r["polyp_count"] for r in b["records"]], [2])
        self.assertEqual(
            [r["date"] for r in a["daily_temperatures"]], [old.date().isoformat()]
        )
        self.handoff(returned, self.c1, THIRD)
        slices = self.slices(self.c1, self.org_c)
        self.assertEqual(
            [s["institution_name"] for s in slices],
            [self.org_a.name, self.org_b.name, self.org_a.name],
        )
        self.assertEqual(
            [r["polyp_count"] for s in slices for r in s["records"]], [1, 2, 3]
        )
        self.assertEqual(
            [r["date"] for r in slices[-1]["daily_temperatures"]],
            [back.date().isoformat()],
        )

    def test_same_day_return_does_not_assign_ambiguous_day_data_twice(self):
        before = FIRST + timedelta(hours=9)
        back = before + timedelta(hours=2)
        second = self.handoff(
            enroll_origin_box(organization=self.org_a, box=self.a1), self.b1, before
        )
        third = self.handoff(second, self.a1, back)
        self.stay(self.a1, self.zone_a, before - timedelta(days=2), ends_at=before)
        self.stay(self.a1, self.zone_a, back)
        self.record(self.a1, before.date(), 4)
        self.temperature(self.zone_a, before.date())
        self.assertEqual(self.slices(self.a1, self.org_a, ROLE.ADMIN)[0]["records"], [])
        self.handoff(third, self.c1, SECOND)
        for slice_ in self.slices(self.c1, self.org_c):
            self.assertEqual(slice_["records"], [])
            self.assertEqual(slice_["daily_temperatures"], [])

    def test_identifiers_and_other_memberships_do_not_grant_access(self):
        self.first()
        self.assertEqual(self.get(self.b1, self.org_c).status_code, 404)
        self.assertEqual(
            self.slices(self.c1, self.org_c), []
        )  # same permanent UUID, no episode
        OrganizationMembership.objects.create(
            organization=self.org_a, user=self.viewer, role=ROLE.VIEWER
        )
        self.people[self.org_a.pk, ROLE.VIEWER] = self.viewer
        self.assertEqual(self.get(self.b1, self.org_a).status_code, 404)
        client = APIClient()
        self.assertIn(client.get(history_url(self.b1)).status_code, (401, 403))
        client.force_authenticate(self.viewer)
        self.assertEqual(client.get(history_url(self.b1)).status_code, 403)
        self.assertEqual(
            client.get(
                history_url(self.b1), HTTP_X_ORGANIZATION_ID=str(self.org_c.pk)
            ).status_code,
            403,
        )

    def test_broken_or_unlinked_chain_discloses_nothing(self):
        second = self.first()
        self.record(self.a1, FIRST.date() - timedelta(days=8), 2)
        self.assertEqual(len(self.slices(self.b1)), 1)
        rows = QuerySet(model=BoxOwnershipEpisode).filter(pk=second.pk)
        rows.update(sequence=3)
        self.assertEqual(self.slices(self.b1), [])
        rows.update(sequence=2, started_at=FIRST + timedelta(days=1))
        self.assertEqual(self.slices(self.b1), [])
        rows.update(started_at=FIRST)
        QuerySet(model=GlobalBoxIdentity).filter(pk=second.identity_id).update(
            box_identity=None
        )
        self.assertEqual(self.slices(self.b1), [])

    def test_other_readers_keep_scope_and_zone_masking(self):
        self.first()
        day = FIRST.date() - timedelta(days=3)
        self.record(self.a1, day, 42)
        self.record(self.b1, FIRST.date(), 6)
        self.stay(self.a1, self.zone_a, FIRST - timedelta(days=4))
        self.stay(self.b1, self.zone_a, FIRST, ends_at=FIRST + timedelta(days=2))
        self.temperature(self.zone_a, day)
        self.temperature(self.zone_a, FIRST.date(), 17)
        BoxMovement.objects.create(
            box=self.b1,
            moved_at=FIRST,
            from_thermal_zone=self.zone_a,
            to_thermal_zone=self.zone_b,
        )
        self.assertEqual(
            self.slices(self.b1)[0]["locations"][0]["location"]["name"],
            self.zone_a.name,
        )
        for endpoint, params in (
            ("api_box_detail", {}),
            ("api_box_history", {}),
            (
                "api_box_temperatures",
                {"start": day.isoformat(), "end": FIRST.date().isoformat()},
            ),
            (
                "api_export_box_trend",
                {"date_from": day.isoformat(), "date_to": FIRST.date().isoformat()},
            ),
        ):
            with self.subTest(endpoint=endpoint):
                response = self.get(self.b1, endpoint=endpoint, **params)
                self.assertEqual(response.status_code, 200, response.data)
                self.assertNotIn(self.zone_a.name, response.content.decode())
                self.assertNotIn("donation-history", response.content.decode())
        detail = self.get(self.b1, endpoint="api_box_detail").json()
        self.assertIsNone(detail["movements"][0]["from_thermal_zone"])
        self.assertEqual(
            [row["polyp_count"] for row in detail["biological_measurements"]], [6]
        )
        self.assertEqual(detail["locations"], [])
        exported = self.client.get(
            reverse("api_export_measurements_csv"),
            {"date_from": day.isoformat(), "date_to": FIRST.date().isoformat()},
            HTTP_X_ORGANIZATION_ID=str(self.org_b.pk),
        )
        self.assertEqual(exported.status_code, 200, exported.content)
        rows = list(csv.reader(exported.content.decode("utf-8-sig").splitlines()))
        self.assertEqual([row[5] for row in rows[1:] if row[5]], ["6"])

    def test_query_budget_does_not_grow_with_slices_or_records(self):
        second = self.first()
        start = FIRST - timedelta(days=14)
        self.stay(self.a1, self.zone_a, start)
        self.temperature(self.zone_a, start.date())
        self.record(self.a1, start.date())
        with self.assertNumQueries(8):
            self.assertEqual(len(self.slices(self.b1)), 1)
        self.handoff(second, self.c1, SECOND)
        self.stay(self.b1, self.zone_b, FIRST)
        for index in range(2):
            for box, zone, at in (
                (self.a1, self.zone_a, start),
                (self.b1, self.zone_b, FIRST),
            ):
                day = (at + timedelta(days=4 + 7 * index)).date()
                if box.pk != self.a1.pk or index > 0:
                    self.record(box, day)
                self.temperature(zone, day)
                BoxMovement.objects.create(
                    box=box,
                    moved_at=datetime.combine(day, datetime.min.time(), tzinfo=UTC),
                    to_thermal_zone=zone,
                )
        with self.assertNumQueries(8):
            projections = self.slices(self.c1, self.org_c)
        self.assertEqual(len(projections), 2)
        self.assertEqual([len(s["records"]) for s in projections], [2, 2])


@override_settings(SECURE_SSL_REDIRECT=False)
class DonationProposalHistoryTests(DonationStepsBase):
    def setUp(self):
        super().setUp()
        self.receiver_box = Box.objects.create(
            organization=self.org_b,
            strain=self.strain,
            global_code="DONATION-B.001",
            box_number="001",
            global_identity_id=self.box.global_identity_id,
        )
        self.receiver = self.client_for(self.admin_b, self.org_b)
        self.sender = self.client_for(self.admin_a, self.org_a)

    def assert_no_history(self):
        response = self.receiver.get(history_url(self.receiver_box))
        self.assertEqual((response.status_code, response.json()), (200, {"slices": []}))
        self.assertEqual(self.receiver.get(history_url(self.box)).status_code, 404)

    def handed_over(self):
        created = self.propose()
        self.assertEqual(created.status_code, 201, created.data)
        self.assert_no_history()
        pid = created.data["proposal_id"]
        accepted = self.receiver.post(
            accept_url(pid), {"expected_revision": 1}, format="json"
        )
        self.assertEqual(accepted.status_code, 200, accepted.data)
        self.assert_no_history()
        day = self.today - timedelta(days=3)
        handed = self.sender.post(
            handover_url(pid),
            {"expected_revision": 2, "handover_date": day.isoformat()},
            format="json",
        )
        self.assertEqual(handed.status_code, 200, handed.data)
        self.assert_no_history()
        return BoxDonationProposal.objects.get(proposal_id=pid)

    def test_open_proposal_is_not_receipt_even_if_attached_to_episode(self):
        proposal = self.handed_over()
        self.append_arrival(proposal)
        self.assert_no_history()

    def test_cancelled_proposal_does_not_grant_access(self):
        self.terminal_proposal(cancel_url, "cancelled")

    def test_not_received_proposal_does_not_grant_access(self):
        self.terminal_proposal(not_received_url, "not_received")

    def terminal_proposal(self, endpoint, state):
        proposal = self.handed_over()
        result = self.sender.post(
            endpoint(proposal.proposal_id),
            {"expected_revision": 3, "thermal_zone_id": self.zone_a1.pk},
            format="json",
        )
        self.assertEqual(
            (result.status_code, result.data.get("state")), (200, state), result.data
        )
        proposal.refresh_from_db()
        self.append_arrival(proposal)
        self.assert_no_history()

    def append_arrival(self, proposal):
        return append_ownership_episode(
            identity=proposal.identity,
            organization=self.org_b,
            local_box=self.receiver_box,
            handoff_at=datetime.combine(
                self.today - timedelta(days=1), datetime.min.time(), tzinfo=UTC
            ),
            arrival_proposal=proposal,
        )

    def test_received_state_projection_bounds_history_at_declared_handover(self):
        proposal = self.handed_over()
        self.append_arrival(proposal)
        between = proposal.handed_over_on + timedelta(days=1)

        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=between, polyp_count=91
        )
        DailyTemperature.objects.create(
            thermal_zone=self.zone_a1, date=between, average_temperature_c=19
        )
        original_load = BoxDonationProposal.from_db

        def load_received(db, fields, values):
            loaded = original_load(db, fields, values)
            # PR 7 owns the received-state schema. Simulate only its value at
            # the reader boundary; the linked episode and handover are real.
            loaded.state = "received"
            return loaded

        with patch.object(BoxDonationProposal, "from_db", side_effect=load_received):
            response = self.receiver.get(history_url(self.receiver_box))
        self.assertEqual(response.status_code, 200, response.data)
        slice_ = response.json()["slices"][0]
        self.assertEqual(slice_["handed_over_on"], proposal.handed_over_on.isoformat())
        self.assertEqual(
            [r["measured_on"] for r in slice_["records"]],
            [self.measurement_day.isoformat()],
        )
        self.assertEqual(slice_["daily_temperatures"], [])
