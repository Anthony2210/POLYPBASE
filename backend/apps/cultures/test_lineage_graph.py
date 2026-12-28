from datetime import date, datetime, timezone as dt_timezone

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .lineage_graph import build_lineage_graph
from .models import (
    Box,
    BoxLineage,
    BoxLocation,
    SubcultureAllocation,
    SubcultureEvent,
    ThermalZone,
)


class LineageGraphApiTests(TestCase):
    """Family timeline payload of GET /api/boxes/<id>/lineage/."""

    def setUp(self):
        self.user = get_user_model().objects.create_user(
            username="family_tech", email="family_tech@example.org", password="x"
        )
        self.organization = Organization.objects.create(
            name="Alpha Aquarium", slug="alpha-family"
        )
        self.other_organization = Organization.objects.create(
            name="Beta Aquarium", slug="beta-family"
        )
        for organization in (self.organization, self.other_organization):
            OrganizationMembership.objects.create(
                user=self.user,
                organization=organization,
                role=OrganizationMembership.Role.LAB_TECHNICIAN,
            )
        species = Species.objects.create(
            scientific_name="Aurelia familia", genus_species_code="AFA"
        )
        self.strain = Strain.objects.create(
            species=species, code="AFA-LAB-1", number=1, origin_code="LAB"
        )
        self.zone = ThermalZone.objects.create(
            organization=self.organization, name="Cold room", target_temperature_c=0
        )
        self.warm_zone = ThermalZone.objects.create(
            organization=self.organization, name="Warm room", target_temperature_c=19
        )
        self.foreign_zone = ThermalZone.objects.create(
            organization=self.other_organization,
            name="Secret foreign room",
            target_temperature_c=12,
        )
        self.sequence = 0

    def box(self, suffix, *, organization=None, zone=None, status=Box.Status.ACTIVE):
        organization = organization or self.organization
        prefix = "" if organization == self.organization else "B-"
        return Box.objects.create(
            organization=organization,
            global_code=f"{prefix}AFA-LAB-1.{suffix:03d}",
            box_number=str(suffix),
            strain=self.strain,
            status=status,
            thermal_zone=zone,
        )

    def record(self, box, measured_on, polyps, ephyrae=0, **kwargs):
        return BiologicalMeasurement.objects.create(
            box=box,
            measured_on=measured_on,
            polyp_count=polyps,
            ephyrae_count=ephyrae,
            **kwargs,
        )

    def link(self, parent, child, *, on=date(2026, 3, 2), allocated=None, **kwargs):
        event = None
        if (
            kwargs.get("relationship_type")
            != BoxLineage.RelationshipType.HISTORICAL_IMPORT
        ):
            self.sequence += 1
            quantitative = allocated is not None
            event = SubcultureEvent.objects.create(
                parent_box=parent,
                event_date=on,
                occurred_at=datetime(
                    on.year, on.month, on.day, 10, tzinfo=dt_timezone.utc
                )
                if quantitative
                else None,
                parent_state_sequence=self.sequence if quantitative else None,
                parent_polyp_count_before=allocated + 5 if quantitative else None,
                allocated_polyp_count=allocated,
                parent_polyp_count_after=5 if quantitative else None,
                parent_state_snapshot={} if quantitative else None,
            )
            if quantitative:
                SubcultureAllocation.objects.create(
                    event=event,
                    child_box=child,
                    position=1,
                    allocated_polyps=allocated,
                    child_global_code=child.global_code,
                )
        return BoxLineage.objects.create(
            parent_box=parent, child_box=child, subculture_event=event, **kwargs
        )

    def get_graph(self, box, organization=None):
        self.client.force_login(self.user)
        return self.client.get(
            reverse("api_box_lineage", args=[box.id]),
            HTTP_X_ORGANIZATION_ID=str((organization or self.organization).id),
        )

    def nodes(self, payload):
        return {node["id"]: node for node in payload["nodes"]}

    def test_records_dates_and_setpoint_keep_zero_and_gaps(self):
        mother = self.box(1, zone=self.zone)
        daughter = self.box(2, zone=self.warm_zone)
        self.record(mother, date(2026, 1, 5), 0, 0)
        # Two missing weeks stay missing: no row is invented between records.
        self.record(mother, date(2026, 1, 26), 12, 3, polyp_count_estimated=True)
        self.record(
            daughter,
            date(2026, 3, 2),
            7,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            original_observer=self.user,
        )
        self.record(daughter, date(2026, 3, 2), 9)
        self.link(mother, daughter, allocated=7)

        response = self.get_graph(daughter)

        self.assertEqual(response.status_code, 200)
        nodes = self.nodes(response.json())
        mother_node = nodes[mother.id]
        self.assertEqual(
            [
                (row["measured_on"], row["polyp_count"], row["ephyrae_count"])
                for row in mother_node["records"]
            ],
            [("2026-01-05", 0, 0), ("2026-01-26", 12, 3)],
        )
        self.assertIs(mother_node["records"][1]["polyp_count_estimated"], True)
        self.assertEqual(mother_node["first_record_on"], "2026-01-05")
        self.assertEqual(mother_node["last_record_on"], "2026-01-26")
        # A zero setpoint is a real value.
        self.assertEqual(mother_node["setpoint_temperature_c"], "0.0")
        self.assertEqual(mother_node["setpoint_thermal_zone_name"], "Cold room")
        daughter_node = nodes[daughter.id]
        self.assertEqual(
            [
                (row["polyp_count"], row["is_initial"])
                for row in daughter_node["records"]
            ],
            [(7, True), (9, False)],
        )
        self.assertEqual(daughter_node["setpoint_temperature_c"], "19.0")
        [edge] = response.json()["edges"]
        self.assertEqual(edge["allocated_polyps"], 7)

    def test_box_without_records_has_no_dates(self):
        lonely = self.box(1)

        node = self.nodes(self.get_graph(lonely).json())[lonely.id]

        self.assertEqual(node["records"], [])
        self.assertIsNone(node["first_record_on"])
        self.assertIsNone(node["last_record_on"])
        self.assertIsNone(node["setpoint_temperature_c"])

    def test_zero_allocation_is_kept_and_unknown_allocation_stays_null(self):
        mother = self.box(1)
        zero_daughter = self.box(2)
        legacy_daughter = self.box(3)
        found_daughter = self.box(4)
        self.link(mother, zero_daughter, allocated=0)
        self.link(mother, legacy_daughter)
        self.link(
            mother,
            found_daughter,
            relationship_type=BoxLineage.RelationshipType.HISTORICAL_IMPORT,
        )

        edges = {
            edge["target"]: edge for edge in self.get_graph(mother).json()["edges"]
        }

        self.assertEqual(edges[zero_daughter.id]["allocated_polyps"], 0)
        self.assertIsNone(edges[legacy_daughter.id]["allocated_polyps"])
        self.assertIsNone(edges[found_daughter.id]["allocated_polyps"])
        self.assertIsNone(edges[found_daughter.id]["event"])
        self.assertEqual(
            edges[found_daughter.id]["relationship_type"], "historical_import"
        )

    def test_inactive_box_uses_its_last_location_setpoint(self):
        stopped = self.box(1, status=Box.Status.INACTIVE)
        BoxLocation.objects.create(
            box=stopped,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 1, 1, tzinfo=dt_timezone.utc),
            ends_at=datetime(2026, 2, 1, tzinfo=dt_timezone.utc),
        )
        BoxLocation.objects.create(
            box=stopped,
            thermal_zone=self.warm_zone,
            starts_at=datetime(2026, 2, 1, tzinfo=dt_timezone.utc),
            ends_at=datetime(2026, 3, 1, tzinfo=dt_timezone.utc),
        )

        node = self.nodes(self.get_graph(stopped).json())[stopped.id]

        self.assertEqual(node["setpoint_temperature_c"], "19.0")
        self.assertEqual(node["setpoint_thermal_zone_name"], "Warm room")

    def test_foreign_current_or_last_zone_is_masked(self):
        moved_away = self.box(1, zone=self.foreign_zone)
        stopped = self.box(2, status=Box.Status.INACTIVE)
        BoxLocation.objects.create(
            box=stopped,
            thermal_zone=self.foreign_zone,
            starts_at=datetime(2026, 2, 1, tzinfo=dt_timezone.utc),
        )
        self.link(moved_away, stopped)

        response = self.get_graph(moved_away)

        self.assertNotIn("Secret foreign room", response.content.decode())
        for node in response.json()["nodes"]:
            self.assertIsNone(node["thermal_zone_name"])
            self.assertIsNone(node["setpoint_thermal_zone_name"])
            self.assertIsNone(node["setpoint_temperature_c"])

    def test_family_stays_inside_the_active_institution(self):
        mother = self.box(1)
        local_daughter = self.box(2)
        foreign_daughter = self.box(3, organization=self.other_organization)
        foreign_granddaughter = self.box(4, organization=self.other_organization)
        self.record(foreign_daughter, date(2026, 3, 9), 40)
        self.link(mother, local_daughter)
        self.link(mother, foreign_daughter)
        self.link(foreign_daughter, foreign_granddaughter)

        payload = self.get_graph(mother).json()

        self.assertEqual(set(self.nodes(payload)), {mother.id, local_daughter.id})
        self.assertEqual(
            [(edge["source"], edge["target"]) for edge in payload["edges"]],
            [(mother.id, local_daughter.id)],
        )
        # The other institution's box cannot be opened from the active one.
        self.assertEqual(self.get_graph(foreign_daughter).status_code, 404)
        foreign_payload = self.get_graph(
            foreign_daughter, organization=self.other_organization
        ).json()
        self.assertEqual(
            set(self.nodes(foreign_payload)),
            {foreign_daughter.id, foreign_granddaughter.id},
        )

    def test_sisters_and_several_generations_are_returned(self):
        grandmother = self.box(1)
        mother = self.box(2)
        aunt = self.box(3)
        sister = self.box(4)
        daughter = self.box(5)
        self.link(grandmother, mother, on=date(2026, 1, 5))
        self.link(grandmother, aunt, on=date(2026, 2, 2))
        self.link(mother, sister, on=date(2026, 3, 2))
        self.link(aunt, daughter, on=date(2026, 4, 6))

        payload = self.get_graph(sister).json()

        self.assertEqual(
            set(self.nodes(payload)),
            {grandmother.id, mother.id, aunt.id, sister.id, daughter.id},
        )
        self.assertEqual(len(payload["edges"]), 4)
        self.assertEqual(payload["root_box_id"], sister.id)

    def test_query_count_does_not_grow_with_the_family(self):
        def family(start, generations, sisters):
            root = self.box(start)
            parent = root
            number = start
            for _generation in range(generations):
                number += 1
                child = self.box(number)
                self.record(child, date(2026, 1, 5), 3)
                self.record(child, date(2026, 1, 12), 0)
                self.link(parent, child, allocated=3)
                for _sister in range(sisters):
                    number += 1
                    sister = self.box(number, zone=self.zone)
                    self.link(parent, sister)
                parent = child
            return root

        small = family(1, generations=1, sisters=0)
        large = family(100, generations=6, sisters=3)

        for root, size in ((small, 2), (large, 1 + 6 * 4)):
            root = Box.objects.select_related(
                "organization", "strain__species", "thermal_zone"
            ).get(pk=root.pk)
            # Pairs, visible links, records, locations, chart events, resumptions, allocations.
            with self.assertNumQueries(7):
                graph = build_lineage_graph(
                    root_box=root, organization_ids=[self.organization.id]
                )
            self.assertEqual(len(graph["nodes"]), size)

    def test_node_limit_keeps_the_nearest_boxes_and_flags_truncation(self):
        root = self.box(1)
        parent = root
        chain = [root]
        for number in range(2, 8):
            child = self.box(number)
            self.link(parent, child)
            chain.append(child)
            parent = child

        graph = build_lineage_graph(
            root_box=root, organization_ids=[self.organization.id], max_nodes=3
        )

        self.assertTrue(graph["truncated"])
        self.assertEqual(graph["max_nodes"], 3)
        self.assertEqual(
            {node["id"] for node in graph["nodes"]}, {box.id for box in chain[:3]}
        )
        self.assertEqual(len(graph["edges"]), 2)

        full = self.get_graph(root).json()
        self.assertFalse(full["truncated"])
        self.assertEqual(full["max_nodes"], 250)
