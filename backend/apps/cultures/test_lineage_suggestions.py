from datetime import date, datetime, timedelta, timezone as dt_timezone

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .lineage_suggestions import (
    LEVEL_NO_CANDIDATE,
    LEVEL_NO_EARLIER_BOX,
    LEVEL_PROBABLE,
    LEVEL_TO_CHECK,
    REASON_CHILD_FIRST_COUNT_ABOVE_MOTHER,
    REASON_CONTINUING_CANDIDATES,
    REASON_MOTHER_LAST_COUNT_ZERO,
    REASON_MULTIPLE_STOPPED_CANDIDATES,
    REASON_NO_STOPPED_CANDIDATE,
    REASON_SHARED_CANDIDATE,
    SUGGESTION_WINDOW_WEEKS_AFTER,
    SUGGESTION_WINDOW_WEEKS_BEFORE,
)
from .models import Box, BoxLineage, BoxLocation, ThermalZone


class LineageSuggestionsApiTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.admin = user_model.objects.create_user(
            username="lineage_admin",
            email="lineage_admin@example.org",
            password="secret",
        )
        self.technician = user_model.objects.create_user(
            username="lineage_tech",
            email="lineage_tech@example.org",
            password="secret",
        )
        self.viewer = user_model.objects.create_user(
            username="lineage_viewer",
            email="lineage_viewer@example.org",
            password="secret",
        )
        self.superuser = user_model.objects.create_superuser(
            username="lineage_super",
            email="lineage_super@example.org",
            password="secret",
        )
        self.organization = Organization.objects.create(name="Alpha Aquarium")
        self.other_organization = Organization.objects.create(name="Beta Aquarium")

        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.technician,
            organization=self.organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        OrganizationMembership.objects.create(
            user=self.viewer,
            organization=self.organization,
            role=OrganizationMembership.Role.VIEWER,
        )

        self.species = Species.objects.create(
            scientific_name="Aurelia lineage",
            genus_species_code="ALI",
        )
        self.other_species = Species.objects.create(
            scientific_name="Chrysaora lineage",
            genus_species_code="CLI",
        )
        self.strain = Strain.objects.create(
            species=self.species,
            code="ALI-LAB-3",
            number=3,
            origin_code="LAB",
        )
        self.other_strain = Strain.objects.create(
            species=self.species,
            code="ALI-LAB-4",
            number=4,
            origin_code="LAB",
        )
        self.other_species_strain = Strain.objects.create(
            species=self.other_species,
            code="CLI-LAB-1",
            number=1,
            origin_code="LAB",
        )
        self.zone_a = ThermalZone.objects.create(
            organization=self.organization,
            name="Room 15C",
            target_temperature_c=15,
        )
        self.zone_b = ThermalZone.objects.create(
            organization=self.organization,
            name="Room 20C",
            target_temperature_c=20,
        )
        self.foreign_zone = ThermalZone.objects.create(
            organization=self.other_organization,
            name="Secret Foreign Zone",
            target_temperature_c=12,
        )
        self.url = reverse("api_admin_lineage_suggestions")

    def create_box(
        self,
        code_suffix,
        *,
        strain=None,
        status=Box.Status.INACTIVE,
        zone=None,
        organization=None,
        merged_into=None,
    ):
        strain = strain or self.strain
        organization = organization or self.organization
        global_code = f"{strain.code}.{code_suffix}"
        if organization != self.organization:
            global_code = f"ORG2-{global_code}"
        box = Box.objects.create(
            organization=organization,
            global_code=global_code,
            box_number=str(code_suffix),
            strain=strain,
            status=status,
            thermal_zone=zone,
        )
        if merged_into is not None:
            Box.objects.filter(pk=box.pk).update(merged_into=merged_into)
            box.refresh_from_db()
        return box

    def add_record(
        self,
        box,
        measured_on,
        *,
        polyp_count=20,
        origin=BiologicalMeasurement.Origin.LEGACY_UNCLASSIFIED,
        temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
        duplicate_of=None,
    ):
        observer_status = BiologicalMeasurement.ObserverStatus.LEGACY_UNESTABLISHED
        original_observer = None
        if origin in (
            BiologicalMeasurement.Origin.DIRECT_ENTRY,
            BiologicalMeasurement.Origin.BOX_CREATION,
        ):
            observer_status = BiologicalMeasurement.ObserverStatus.KNOWN
            original_observer = self.admin
        return BiologicalMeasurement.objects.create(
            box=box,
            measured_on=measured_on,
            polyp_count=polyp_count,
            origin=origin,
            observer_status=observer_status,
            original_observer=original_observer,
            temporal_precision=temporal_precision,
            duplicate_of=duplicate_of,
        )

    def add_location(self, box, zone, *, starts_at, ends_at=None):
        return BoxLocation.objects.create(
            box=box,
            thermal_zone=zone,
            starts_at=starts_at,
            ends_at=ends_at,
        )

    def get_suggestions(self, params=None, *, user=None, org=None):
        actor = user or self.admin
        self.client.force_login(actor)
        target_org = org or self.organization
        return self.client.get(
            self.url,
            params or {},
            HTTP_X_ORGANIZATION_ID=str(target_org.id),
        )

    def _by_box_id(self, payload):
        return {item["box"]["id"]: item for item in payload["results"]}

    def test_sequential_subcultures_higher_number_gives_lower_number(self):
        """3.002 -> 3.003, then 3.001 -> 3.004: dates decide, never box numbers."""
        # Both 3.001 and 3.002 start in week 1.
        # 3.002 stops in week 5 -> 3.003 starts in week 6 (while 3.001 continues!).
        # Wait: when 3.001 continues through week 10, 3.003 sees 3.002 stopped AND 3.001 continuing.
        # Then 3.001 stops in week 10 -> 3.004 starts in week 11 (3.003 stopped in week 8 or continues).
        # Let's test both sequential non-overlapping AND overlapping cases:
        # First, clean sequential where 3.002 stops W5 -> 3.003 W6..W8,
        # and 3.001 starts W1..W12 -> 3.004 W13..W15.
        box_001 = self.create_box("001", status=Box.Status.INACTIVE)
        box_002 = self.create_box("002", status=Box.Status.INACTIVE)
        box_003 = self.create_box("003", status=Box.Status.INACTIVE)
        box_004 = self.create_box("004", status=Box.Status.ACTIVE, zone=self.zone_b)

        self.add_location(
            box_002,
            self.zone_a,
            starts_at=datetime(2024, 1, 1, tzinfo=dt_timezone.utc),
            ends_at=datetime(2024, 2, 1, tzinfo=dt_timezone.utc),
        )
        self.add_location(
            box_001,
            self.zone_a,
            starts_at=datetime(2024, 1, 1, tzinfo=dt_timezone.utc),
            ends_at=datetime(2024, 3, 25, tzinfo=dt_timezone.utc),
        )

        # W01 = 2024-01-01
        w1 = date(2024, 1, 1)
        # 3.002: W01..W05 (stops W05 with 30 polyps)
        self.add_record(box_002, w1, polyp_count=10)
        self.add_record(box_002, w1 + timedelta(weeks=4), polyp_count=30)
        # 3.003: W06..W08 (starts W06 with 20 polyps, stops W08)
        self.add_record(box_003, w1 + timedelta(weeks=5), polyp_count=20)
        self.add_record(box_003, w1 + timedelta(weeks=7), polyp_count=25)
        # 3.001: W01..W13 (continues past 3.003, stops W13 with 40 polyps)
        self.add_record(box_001, w1, polyp_count=15)
        self.add_record(box_001, w1 + timedelta(weeks=12), polyp_count=40)
        # 3.004: W14..W16 (starts W14 with 35 polyps; 3.003 stopped 6 weeks earlier -> out of window)
        self.add_record(box_004, w1 + timedelta(weeks=13), polyp_count=35)
        self.add_record(box_004, w1 + timedelta(weeks=15), polyp_count=50)

        response = self.get_suggestions()
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Cache-Control"], "no-store")
        data = response.json()
        by_id = self._by_box_id(data)

        # 3.001 and 3.002 started with the strain -> no_earlier_box.
        self.assertEqual(by_id[box_001.id]["level"], LEVEL_NO_EARLIER_BOX)
        self.assertEqual(by_id[box_001.id]["candidates"], [])
        self.assertEqual(by_id[box_002.id]["level"], LEVEL_NO_EARLIER_BOX)
        self.assertEqual(by_id[box_002.id]["candidates"], [])

        # 3.003 has 3.002 as stopped candidate (gap=1) AND 3.001 as continuing candidate.
        s_003 = by_id[box_003.id]
        self.assertEqual(s_003["level"], LEVEL_TO_CHECK)
        self.assertEqual(s_003["reasons"], [REASON_CONTINUING_CANDIDATES])
        self.assertEqual(
            [c["box"]["id"] for c in s_003["candidates"]], [box_002.id, box_001.id]
        )
        self.assertFalse(s_003["candidates"][0]["is_continuing"])
        self.assertEqual(s_003["candidates"][0]["week_gap"], 1)
        self.assertEqual(
            s_003["candidates"][0]["box"]["last_location"],
            {"id": self.zone_a.id, "name": "Room 15C"},
        )
        self.assertTrue(s_003["candidates"][1]["is_continuing"])

        # 3.004 has ONLY 3.001 stopped in window (gap=1), no other continuing box -> probable!
        # Wait: 3.001 was also a continuing candidate for 3.003, so 3.001 is shared between 3.003 and 3.004.
        # Verify that shared_candidate is flagged explicitly.
        s_004 = by_id[box_004.id]
        self.assertEqual(s_004["level"], LEVEL_TO_CHECK)
        self.assertEqual(s_004["reasons"], [REASON_SHARED_CANDIDATE])
        self.assertEqual([c["box"]["id"] for c in s_004["candidates"]], [box_001.id])
        self.assertFalse(s_004["candidates"][0]["is_continuing"])
        self.assertEqual(s_004["candidates"][0]["week_gap"], 1)

        # Now test the pure non-overlapping case where higher number 3.002 -> 3.003 is probable,
        # and then 3.001 (starting later than 3.003) -> 3.004 is also probable.
        Box.objects.all().delete()
        b2 = self.create_box("002", status=Box.Status.INACTIVE)
        b3 = self.create_box("003", status=Box.Status.INACTIVE)
        b1 = self.create_box("001", status=Box.Status.INACTIVE)
        b4 = self.create_box("004", status=Box.Status.ACTIVE, zone=self.zone_a)

        self.add_record(b2, w1, polyp_count=30)
        self.add_record(b3, w1 + timedelta(weeks=1), polyp_count=20)
        # Gap of 6 weeks so b3 is not a candidate for b1, and b1 starts W08 -> b4 starts W09
        self.add_record(b1, w1 + timedelta(weeks=7), polyp_count=40)
        self.add_record(b4, w1 + timedelta(weeks=8), polyp_count=25)

        data2 = self.get_suggestions().json()
        by_id2 = self._by_box_id(data2)
        self.assertEqual(by_id2[b2.id]["level"], LEVEL_NO_EARLIER_BOX)
        self.assertEqual(by_id2[b3.id]["level"], LEVEL_PROBABLE)
        self.assertEqual(by_id2[b3.id]["candidates"][0]["box"]["id"], b2.id)
        self.assertEqual(by_id2[b1.id]["level"], LEVEL_NO_CANDIDATE)
        self.assertEqual(by_id2[b4.id]["level"], LEVEL_PROBABLE)
        self.assertEqual(by_id2[b4.id]["candidates"][0]["box"]["id"], b1.id)

    def test_same_week_stops_and_same_week_child_start(self):
        w1 = date(2024, 2, 5)
        m1 = self.create_box("001", status=Box.Status.INACTIVE)
        m2 = self.create_box("002", status=Box.Status.INACTIVE)
        child = self.create_box("003", status=Box.Status.ACTIVE)

        self.add_record(m1, w1, polyp_count=20)
        self.add_record(m1, w1 + timedelta(weeks=3), polyp_count=25)
        self.add_record(m2, w1, polyp_count=15)
        self.add_record(m2, w1 + timedelta(weeks=3), polyp_count=30)
        # Child starts in the exact same ISO week both mothers stopped (week_gap == 0).
        self.add_record(child, w1 + timedelta(weeks=3, days=2), polyp_count=10)

        data = self.get_suggestions().json()
        item = self._by_box_id(data)[child.id]
        self.assertEqual(item["level"], LEVEL_TO_CHECK)
        self.assertEqual(item["reasons"], [REASON_MULTIPLE_STOPPED_CANDIDATES])
        self.assertEqual(len(item["candidates"]), 2)
        self.assertTrue(
            all(
                c["week_gap"] == 0 and not c["is_continuing"]
                for c in item["candidates"]
            )
        )

    def test_one_mother_with_several_children(self):
        w1 = date(2024, 3, 4)
        mother = self.create_box("001", status=Box.Status.INACTIVE)
        child_a = self.create_box("002", status=Box.Status.ACTIVE)
        child_b = self.create_box("003", status=Box.Status.ACTIVE)

        self.add_record(mother, w1, polyp_count=50)
        self.add_record(child_a, w1 + timedelta(weeks=1), polyp_count=20)
        self.add_record(child_b, w1 + timedelta(weeks=1), polyp_count=15)

        data = self.get_suggestions().json()
        by_id = self._by_box_id(data)
        for child in (child_a, child_b):
            self.assertEqual(by_id[child.id]["level"], LEVEL_TO_CHECK)
            self.assertEqual(by_id[child.id]["reasons"], [REASON_SHARED_CANDIDATE])
            self.assertEqual(
                [c["box"]["id"] for c in by_id[child.id]["candidates"]], [mother.id]
            )

    def test_continuing_mother_by_later_records_and_by_active_status(self):
        w1 = date(2024, 4, 1)
        # Case 1: inactive mother that continued 3 weeks past child start -> continuing.
        mother_long = self.create_box("001", status=Box.Status.INACTIVE)
        child_1 = self.create_box("002", status=Box.Status.INACTIVE)
        self.add_record(mother_long, w1, polyp_count=40)
        self.add_record(mother_long, w1 + timedelta(weeks=5), polyp_count=40)
        self.add_record(child_1, w1 + timedelta(weeks=2), polyp_count=10)

        data = self.get_suggestions().json()
        item1 = self._by_box_id(data)[child_1.id]
        self.assertEqual(item1["level"], LEVEL_TO_CHECK)
        self.assertEqual(
            item1["reasons"],
            [REASON_NO_STOPPED_CANDIDATE, REASON_CONTINUING_CANDIDATES],
        )
        self.assertTrue(item1["candidates"][0]["is_continuing"])
        self.assertEqual(item1["candidates"][0]["week_gap"], -3)

        # Case 2: active mother whose last record is 1 week before child -> has not stopped.
        mother_active = self.create_box(
            "003", strain=self.other_strain, status=Box.Status.ACTIVE
        )
        child_2 = self.create_box(
            "004", strain=self.other_strain, status=Box.Status.ACTIVE
        )
        self.add_record(mother_active, w1, polyp_count=40)
        self.add_record(child_2, w1 + timedelta(weeks=1), polyp_count=10)

        data2 = self.get_suggestions({"strain": self.other_strain.id}).json()
        item2 = self._by_box_id(data2)[child_2.id]
        self.assertEqual(item2["level"], LEVEL_TO_CHECK)
        self.assertEqual(
            item2["reasons"],
            [REASON_NO_STOPPED_CANDIDATE, REASON_CONTINUING_CANDIDATES],
        )
        self.assertTrue(item2["candidates"][0]["is_continuing"])
        self.assertEqual(item2["candidates"][0]["week_gap"], 1)

    def test_dead_mother_zero_count_is_real_reason_to_check(self):
        w1 = date(2024, 5, 6)
        mother = self.create_box("001", status=Box.Status.INACTIVE)
        child = self.create_box("002", status=Box.Status.ACTIVE)

        self.add_record(mother, w1, polyp_count=0)
        self.add_record(child, w1 + timedelta(weeks=1), polyp_count=0)

        data = self.get_suggestions().json()
        item = self._by_box_id(data)[child.id]
        self.assertEqual(item["level"], LEVEL_TO_CHECK)
        self.assertEqual(item["reasons"], [REASON_MOTHER_LAST_COUNT_ZERO])
        self.assertEqual(item["candidates"][0]["box"]["last_record"]["polyp_count"], 0)
        self.assertEqual(item["box"]["first_record"]["polyp_count"], 0)

    def test_larger_child_and_equal_count_boundary(self):
        w1 = date(2024, 6, 3)
        mother = self.create_box("001", status=Box.Status.INACTIVE)
        larger_child = self.create_box("002", status=Box.Status.ACTIVE)
        self.add_record(mother, w1, polyp_count=15)
        self.add_record(larger_child, w1 + timedelta(weeks=1), polyp_count=16)

        data = self.get_suggestions().json()
        item = self._by_box_id(data)[larger_child.id]
        self.assertEqual(item["level"], LEVEL_TO_CHECK)
        self.assertEqual(item["reasons"], [REASON_CHILD_FIRST_COUNT_ABOVE_MOTHER])

        # Equal count (15 == 15) is allowed and yields probable.
        mother2 = self.create_box(
            "001", strain=self.other_strain, status=Box.Status.INACTIVE
        )
        equal_child = self.create_box(
            "002", strain=self.other_strain, status=Box.Status.ACTIVE
        )
        self.add_record(mother2, w1, polyp_count=15)
        self.add_record(equal_child, w1 + timedelta(weeks=1), polyp_count=15)

        data2 = self.get_suggestions({"strain": self.other_strain.id}).json()
        item2 = self._by_box_id(data2)[equal_child.id]
        self.assertEqual(item2["level"], LEVEL_PROBABLE)
        self.assertEqual(item2["reasons"], [])

    def test_gap_limits_before_and_after(self):
        w1 = date(2024, 1, 1)

        def check_gap(gap_weeks, *, suffix_base):
            strain = Strain.objects.create(
                species=self.species,
                code=f"ALI-GAP-{suffix_base}",
                number=100 + suffix_base,
                origin_code="GAP",
            )
            mother = self.create_box("001", strain=strain, status=Box.Status.INACTIVE)
            child = self.create_box("002", strain=strain, status=Box.Status.INACTIVE)
            # Mother starts W01; child starts W10; mother's last record is at W10 - gap_weeks.
            child_week = w1 + timedelta(weeks=9)
            mother_last_week = child_week - timedelta(weeks=gap_weeks)
            self.add_record(mother, w1, polyp_count=30)
            if mother_last_week != w1:
                self.add_record(mother, mother_last_week, polyp_count=30)
            self.add_record(child, child_week, polyp_count=20)
            data = self.get_suggestions({"strain": strain.id}).json()
            return self._by_box_id(data)[child.id]

        # +4 weeks before -> inside window -> probable
        item_4 = check_gap(SUGGESTION_WINDOW_WEEKS_BEFORE, suffix_base=1)
        self.assertEqual(item_4["level"], LEVEL_PROBABLE)
        self.assertEqual(item_4["candidates"][0]["week_gap"], 4)

        # +5 weeks before -> outside window -> no_candidate
        item_5 = check_gap(SUGGESTION_WINDOW_WEEKS_BEFORE + 1, suffix_base=2)
        self.assertEqual(item_5["level"], LEVEL_NO_CANDIDATE)
        self.assertEqual(item_5["candidates"], [])

        # -1 week (1 week after child start) -> inside window -> probable
        item_m1 = check_gap(-SUGGESTION_WINDOW_WEEKS_AFTER, suffix_base=3)
        self.assertEqual(item_m1["level"], LEVEL_PROBABLE)
        self.assertEqual(item_m1["candidates"][0]["week_gap"], -1)
        self.assertFalse(item_m1["candidates"][0]["is_continuing"])

        # -2 weeks (2 weeks after child start) -> continuing -> to_check
        item_m2 = check_gap(-(SUGGESTION_WINDOW_WEEKS_AFTER + 1), suffix_base=4)
        self.assertEqual(item_m2["level"], LEVEL_TO_CHECK)
        self.assertTrue(item_m2["candidates"][0]["is_continuing"])
        self.assertEqual(item_m2["candidates"][0]["week_gap"], -2)

    def test_year_end_with_iso_week_53(self):
        # 2020 has 53 ISO weeks: 2020-W53 starts on 2020-12-28; 2021-W01 starts on 2021-01-04.
        mother = self.create_box("001", status=Box.Status.INACTIVE)
        child = self.create_box("002", status=Box.Status.ACTIVE)

        self.add_record(mother, date(2020, 12, 30), polyp_count=25)  # 2020-W53
        self.add_record(child, date(2021, 1, 6), polyp_count=15)  # 2021-W01

        data = self.get_suggestions().json()
        item = self._by_box_id(data)[child.id]
        self.assertEqual(item["level"], LEVEL_PROBABLE)
        cand = item["candidates"][0]
        self.assertEqual(cand["week_gap"], 1)
        self.assertEqual(cand["box"]["last_record"]["iso_year"], 2020)
        self.assertEqual(cand["box"]["last_record"]["iso_week"], 53)
        self.assertEqual(item["box"]["first_record"]["iso_year"], 2021)
        self.assertEqual(item["box"]["first_record"]["iso_week"], 1)

    def test_other_strain_and_other_institution_isolation(self):
        w1 = date(2024, 7, 1)
        # Mother in another strain of same species.
        other_strain_mother = self.create_box(
            "001", strain=self.other_strain, status=Box.Status.INACTIVE
        )
        self.add_record(other_strain_mother, w1, polyp_count=30)

        # Mother in another institution of the SAME strain, with a foreign zone.
        foreign_mother = self.create_box(
            "001",
            strain=self.strain,
            organization=self.other_organization,
            status=Box.Status.INACTIVE,
            zone=self.foreign_zone,
        )
        self.add_location(
            foreign_mother,
            self.foreign_zone,
            starts_at=datetime(2024, 7, 1, tzinfo=dt_timezone.utc),
        )
        self.add_record(foreign_mother, w1, polyp_count=30)

        # Child in our organization & strain starts 1 week later.
        # Attach a foreign BoxLocation to verify foreign locations are never named.
        child = self.create_box("002", strain=self.strain, status=Box.Status.ACTIVE)
        self.add_location(
            child,
            self.foreign_zone,
            starts_at=datetime(2024, 7, 8, tzinfo=dt_timezone.utc),
        )
        self.add_record(child, w1 + timedelta(weeks=1), polyp_count=20)

        response = self.get_suggestions()
        self.assertEqual(response.status_code, 200)
        raw_body = response.content.decode("utf-8")
        self.assertNotIn("Beta Aquarium", raw_body)
        self.assertNotIn("Secret Foreign Zone", raw_body)

        data = response.json()
        by_id = self._by_box_id(data)
        self.assertNotIn(foreign_mother.id, by_id)
        # Child is the earliest box in self.strain in Alpha Aquarium -> no_earlier_box.
        self.assertEqual(by_id[child.id]["level"], LEVEL_NO_EARLIER_BOX)
        self.assertIsNone(by_id[child.id]["box"]["last_location"])
        self.assertIsNone(by_id[child.id]["box"]["current_location"])

    def test_existing_lineage_link_excluded_and_cycle_never_suggested(self):
        w1 = date(2024, 8, 5)
        grandmother = self.create_box("001", status=Box.Status.INACTIVE)
        linked_child = self.create_box("002", status=Box.Status.INACTIVE)
        unlinked_grandchild = self.create_box("003", status=Box.Status.ACTIVE)

        self.add_record(grandmother, w1, polyp_count=40)
        self.add_record(linked_child, w1 + timedelta(weeks=1), polyp_count=30)
        self.add_record(linked_child, w1 + timedelta(weeks=5), polyp_count=25)
        self.add_record(unlinked_grandchild, w1 + timedelta(weeks=6), polyp_count=15)

        BoxLineage.objects.create(parent_box=grandmother, child_box=linked_child)

        # Also test cycle prevention: box_a -> box_b recorded in BoxLineage,
        # even if box_b has an earlier record date than box_a, box_b must never be suggested for box_a.
        box_a = self.create_box(
            "010", strain=self.other_strain, status=Box.Status.ACTIVE
        )
        box_b = self.create_box(
            "011", strain=self.other_strain, status=Box.Status.INACTIVE
        )
        self.add_record(box_b, w1, polyp_count=20)
        self.add_record(box_a, w1 + timedelta(weeks=1), polyp_count=10)
        BoxLineage.objects.create(parent_box=box_a, child_box=box_b)

        data = self.get_suggestions().json()
        by_id = self._by_box_id(data)

        # linked_child already has a parent -> excluded from results and totals.
        self.assertNotIn(linked_child.id, by_id)
        # linked_child still acts as a candidate mother for unlinked_grandchild.
        self.assertEqual(by_id[unlinked_grandchild.id]["level"], LEVEL_PROBABLE)
        self.assertEqual(
            by_id[unlinked_grandchild.id]["candidates"][0]["box"]["id"],
            linked_child.id,
        )
        # box_a must NOT get box_b as a candidate (would create a cycle box_a -> box_b -> box_a).
        self.assertEqual(by_id[box_a.id]["level"], LEVEL_NO_CANDIDATE)
        self.assertEqual(by_id[box_a.id]["candidates"], [])

    def test_merged_box_and_duplicate_measurements_excluded(self):
        w1 = date(2024, 9, 2)
        survivor = self.create_box("001", status=Box.Status.INACTIVE)
        merged = self.create_box("002", status=Box.Status.INACTIVE)
        child = self.create_box("003", status=Box.Status.ACTIVE)

        canonical_rec = self.add_record(survivor, w1, polyp_count=30)
        # Non-canonical duplicate in the same week with count 0 must be ignored.
        self.add_record(
            survivor,
            w1 + timedelta(days=2),
            polyp_count=0,
            duplicate_of=canonical_rec,
        )
        # Merged box has records in window, then is merged into survivor -> must be excluded.
        self.add_record(merged, w1, polyp_count=30)
        Box.objects.filter(pk=merged.pk).update(merged_into=survivor)
        self.add_record(child, w1 + timedelta(weeks=1), polyp_count=20)

        data = self.get_suggestions().json()
        by_id = self._by_box_id(data)
        self.assertNotIn(merged.id, by_id)
        self.assertEqual(by_id[child.id]["level"], LEVEL_PROBABLE)
        self.assertEqual(
            [c["box"]["id"] for c in by_id[child.id]["candidates"]], [survivor.id]
        )
        self.assertEqual(
            by_id[child.id]["candidates"][0]["box"]["last_record"]["polyp_count"], 30
        )

    def test_initial_counts_transferred_boxes_and_week_only_precision(self):
        w1 = date(2024, 10, 7)
        # Transferred mother with week-only precision legacy record.
        mother = self.create_box("001", status=Box.Status.TRANSFERRED)
        self.add_record(
            mother,
            w1,
            polyp_count=30,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.LEGACY_UNVERIFIED,
        )

        # Child has a bonus initial count (20) and a regular weekly record (35) in the same week.
        # Bonus record must be ordered first (count 20 <= 30 -> probable), regular record last (35).
        child = self.create_box("002", status=Box.Status.TRANSFERRED)
        self.add_record(
            child,
            w1 + timedelta(weeks=1),
            polyp_count=20,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
        )
        self.add_record(
            child,
            w1 + timedelta(weeks=1, days=2),
            polyp_count=35,
            origin=BiologicalMeasurement.Origin.DIRECT_ENTRY,
        )

        data = self.get_suggestions().json()
        item = self._by_box_id(data)[child.id]
        self.assertEqual(item["level"], LEVEL_PROBABLE)
        self.assertEqual(
            item["box"]["first_record"]["origin"],
            BiologicalMeasurement.Origin.BOX_CREATION,
        )
        self.assertEqual(item["box"]["first_record"]["polyp_count"], 20)
        self.assertEqual(
            item["box"]["last_record"]["origin"],
            BiologicalMeasurement.Origin.DIRECT_ENTRY,
        )
        self.assertEqual(item["box"]["last_record"]["polyp_count"], 35)
        self.assertEqual(
            item["candidates"][0]["box"]["last_record"]["temporal_precision"],
            BiologicalMeasurement.TemporalPrecision.LEGACY_UNVERIFIED,
        )

    def test_roles_and_permissions(self):
        # Unauthenticated
        response = self.client.get(self.url)
        self.assertEqual(response.status_code, 403)

        # Viewer
        self.assertEqual(self.get_suggestions(user=self.viewer).status_code, 403)

        # Lab technician
        self.assertEqual(self.get_suggestions(user=self.technician).status_code, 403)

        # Admin in another org they don't belong to
        self.assertEqual(
            self.get_suggestions(
                user=self.admin, org=self.other_organization
            ).status_code,
            403,
        )

        # Admin in own org
        self.assertEqual(self.get_suggestions(user=self.admin).status_code, 200)

        # Superuser in active org
        self.assertEqual(
            self.get_suggestions(
                user=self.superuser, org=self.organization
            ).status_code,
            200,
        )

    def test_filters_totals_pagination_and_validation(self):
        w1 = date(2024, 11, 4)
        # Strain 1 (species 1): mother -> probable child
        m1 = self.create_box("001", strain=self.strain, status=Box.Status.INACTIVE)
        c1 = self.create_box("002", strain=self.strain, status=Box.Status.ACTIVE)
        self.add_record(m1, w1, polyp_count=20)
        self.add_record(c1, w1 + timedelta(weeks=1), polyp_count=10)

        # Strain 2 (species 2): mother -> no_candidate child (gap 6 weeks)
        m2 = self.create_box(
            "001", strain=self.other_species_strain, status=Box.Status.INACTIVE
        )
        c2 = self.create_box(
            "002", strain=self.other_species_strain, status=Box.Status.ACTIVE
        )
        self.add_record(m2, w1, polyp_count=20)
        self.add_record(c2, w1 + timedelta(weeks=6), polyp_count=10)

        full = self.get_suggestions().json()
        self.assertEqual(
            full["totals"],
            {
                "all": 4,
                "probable": 1,
                "to_check": 0,
                "no_candidate": 1,
                "no_earlier_box": 2,
            },
        )
        self.assertEqual(
            full["window"],
            {
                "weeks_before": SUGGESTION_WINDOW_WEEKS_BEFORE,
                "weeks_after": SUGGESTION_WINDOW_WEEKS_AFTER,
            },
        )

        # Filter by level keeps full totals across levels.
        only_probable = self.get_suggestions({"level": LEVEL_PROBABLE}).json()
        self.assertEqual(only_probable["count"], 1)
        self.assertEqual([r["box"]["id"] for r in only_probable["results"]], [c1.id])
        self.assertEqual(only_probable["totals"]["all"], 4)

        # Filter by species
        sp2 = self.get_suggestions({"species": self.other_species.id}).json()
        self.assertEqual(sp2["count"], 2)
        self.assertEqual(sp2["totals"]["no_candidate"], 1)
        self.assertEqual(sp2["totals"]["no_earlier_box"], 1)

        # Pagination
        page1 = self.get_suggestions({"limit": 2, "offset": 0}).json()
        page2 = self.get_suggestions({"limit": 2, "offset": 2}).json()
        self.assertEqual(page1["count"], 4)
        self.assertEqual(len(page1["results"]), 2)
        self.assertEqual(len(page2["results"]), 2)
        ids_1 = {r["box"]["id"] for r in page1["results"]}
        ids_2 = {r["box"]["id"] for r in page2["results"]}
        self.assertEqual(len(ids_1 | ids_2), 4)

        # Invalid query parameters
        self.assertEqual(self.get_suggestions({"level": "bogus"}).status_code, 400)
        self.assertEqual(self.get_suggestions({"species": "abc"}).status_code, 400)
        self.assertEqual(self.get_suggestions({"strain": "0"}).status_code, 400)

    def test_fixed_query_count_on_many_boxes(self):
        w1 = date(2024, 1, 1)
        # Small dataset: 4 boxes
        m1 = self.create_box("001", status=Box.Status.INACTIVE)
        c1 = self.create_box("002", status=Box.Status.ACTIVE, zone=self.zone_a)
        self.add_record(m1, w1, polyp_count=30)
        self.add_record(c1, w1 + timedelta(weeks=1), polyp_count=20)
        self.add_location(
            m1,
            self.zone_a,
            starts_at=datetime(2024, 1, 1, tzinfo=dt_timezone.utc),
        )

        self.client.force_login(self.admin)
        # Warm up session middleware once before counting steady-state queries.
        warmup = self.client.get(
            self.url,
            HTTP_X_ORGANIZATION_ID=str(self.organization.id),
        )
        self.assertEqual(warmup.status_code, 200)

        with CaptureQueriesContext(connection) as small_ctx:
            small_resp = self.client.get(
                self.url,
                HTTP_X_ORGANIZATION_ID=str(self.organization.id),
            )
        self.assertEqual(small_resp.status_code, 200)
        small_queries = len(small_ctx)

        # Large dataset: add 36 more boxes across 6 strains with multiple records & locations.
        for s_idx in range(6):
            strain = Strain.objects.create(
                species=self.species,
                code=f"ALI-PERF-{s_idx}",
                number=200 + s_idx,
                origin_code="PRF",
            )
            for b_idx in range(6):
                box = self.create_box(
                    f"{b_idx + 1:03d}",
                    strain=strain,
                    status=Box.Status.INACTIVE if b_idx % 2 == 0 else Box.Status.ACTIVE,
                    zone=self.zone_b if b_idx % 2 == 1 else None,
                )
                self.add_record(box, w1 + timedelta(weeks=b_idx * 2), polyp_count=30)
                self.add_record(
                    box, w1 + timedelta(weeks=b_idx * 2 + 1), polyp_count=25
                )
                self.add_location(
                    box,
                    self.zone_a,
                    starts_at=datetime(2024, 1, 1, tzinfo=dt_timezone.utc),
                )

        with self.assertNumQueries(small_queries):
            large_resp = self.client.get(
                self.url,
                HTTP_X_ORGANIZATION_ID=str(self.organization.id),
            )
        self.assertEqual(large_resp.status_code, 200)
        self.assertEqual(large_resp.json()["count"], 38)
