from datetime import date, timedelta
from urllib.parse import urlsplit

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, BoxLocation, ThermalZone
from .serializers import HISTORICAL_BOX_IMPORT_DATE


class AdminBoxInventoryOrderingTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.admin = get_user_model().objects.create_user(
            username="sort-admin",
            email="sort-admin@example.org",
        )
        cls.organization = Organization.objects.create(name="Inventory sort lab")
        cls.other_organization = Organization.objects.create(
            name="Other inventory sort lab"
        )
        for organization in (cls.organization, cls.other_organization):
            OrganizationMembership.objects.create(
                user=cls.admin,
                organization=organization,
                role=OrganizationMembership.Role.ADMIN,
            )
        cls.strain = cls.make_strain("Aurelia synthetic", "ASY")

    @classmethod
    def make_strain(cls, name, prefix):
        species = Species.objects.create(
            scientific_name=name, genus_species_code=prefix
        )
        return Strain.objects.create(species=species, code=f"{prefix}-SYN-1", number=1)

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        self.url = reverse("api_admin_box_inventory")
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}

    def box(self, code, **fields):
        return Box.objects.create(
            **{
                "global_code": code,
                "box_number": code.rsplit(".", 1)[-1],
                "organization": self.organization,
                "strain": self.strain,
                **fields,
            }
        )

    def get_page(self, ordering=None, **params):
        if ordering is not None:
            params["ordering"] = ordering
        response = self.client.get(self.url, params, **self.headers)
        self.assertEqual(response.status_code, 200, response.data)
        return response.data

    def assert_order(self, ordering, *boxes):
        results = self.get_page(ordering)["results"]
        self.assertEqual([row["id"] for row in results], [box.pk for box in boxes])
        return results

    def zone(self, name, temperature, **fields):
        return ThermalZone.objects.create(
            **{
                "name": name,
                "target_temperature_c": temperature,
                "organization": self.organization,
                **fields,
            }
        )

    def test_strict_ordering_parameter(self):
        for value in (
            "",
            "-",
            "--code",
            "+code",
            " code",
            "code ",
            "Code",
            "code,species",
            "global_code",
            "status",
            "latest_measurement__polyp_count",
            "unknown",
            ["code", "code"],
            ["code", "-species"],
            ["unknown", "code"],
            ["", "code"],
        ):
            with self.subTest(value=value):
                response = self.client.get(
                    self.url, {"ordering": value}, **self.headers
                )
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json(), {"ordering": "invalid_choice"})

    def test_default_is_status_then_lexical_code_but_explicit_code_is_natural(self):
        ten = self.box("ASY-SYN-2.10", status=Box.Status.PENDING_REVIEW)
        two = self.box("ASY-SYN-2.2", status=Box.Status.PENDING_REVIEW)
        padded = self.box("ASY-SYN-2.002")
        other_namespace = self.box("ASY-SYN-10.1", status=Box.Status.INACTIVE)
        long_run = self.box("ASY-SYN-2A" + "9" * 52 + ".1")
        self.assert_order(None, ten, two, padded, long_run, other_namespace)
        self.assert_order("code", two, padded, ten, long_run, other_namespace)
        self.assert_order("-code", other_namespace, long_run, ten, two, padded)

    def test_code_folds_case_and_accents_identically_on_every_backend(self):
        upper_ten = self.box("LAB-1.10")
        lower_two = self.box("lab-1.2")
        mixed_three = self.box("Lab-1.3")
        accented_upper = self.box("ÉLAB-1.1")
        accented_lower = self.box("élab-1.2")
        self.assert_order(
            "code", lower_two, mixed_three, upper_ten, accented_upper, accented_lower
        )
        self.assert_order(
            "-code", accented_lower, accented_upper, upper_ten, mixed_three, lower_two
        )

    def test_species_uses_folded_scientific_name_then_natural_code(self):
        accented_lowercase = self.make_strain("éphyra synthetic", "EPS")
        accented_uppercase = self.make_strain("Ézra synthetic", "EPT")
        plain = self.make_strain("Zeta synthetic", "ZSY")
        ten = self.box("LAB-1.10", strain=accented_lowercase)
        two = self.box("LAB-1.2", strain=accented_lowercase)
        last = self.box("LAB-1.1", strain=accented_uppercase)
        zeta = self.box("LAB-1.99", strain=plain)
        self.assert_order("species", zeta, two, ten, last)
        self.assert_order("-species", last, ten, two, zeta)

    def test_created_on_uses_displayed_historical_date_and_fallback(self):
        current = self.box("LAB-1.1")
        imported = self.box("LAB-1.2")
        fallback = self.box("LAB-1.3")
        tied = self.box("LAB-1.4")
        Box.objects.filter(pk__in=[imported.pk, fallback.pk]).update(
            created_on=HISTORICAL_BOX_IMPORT_DATE
        )
        Box.objects.filter(pk__in=[current.pk, tied.pk]).update(
            created_on=date(2025, 6, 1)
        )
        BiologicalMeasurement.objects.create(box=imported, measured_on=date(2024, 6, 1))
        BiologicalMeasurement.objects.create(box=imported, measured_on=date(2025, 7, 1))
        rows = self.assert_order("created_on", imported, current, tied, fallback)
        self.assertEqual(rows[0]["inventory_created_on"], "2024-06-01")
        self.assertEqual(
            rows[-1]["inventory_created_on"], HISTORICAL_BOX_IMPORT_DATE.isoformat()
        )
        self.assert_order("-created_on", fallback, current, tied, imported)

    def test_latest_sorts_use_the_displayed_canonical_row_with_zero_before_missing(
        self,
    ):
        missing = self.box("LAB-1.1")
        zero = self.box("LAB-1.2")
        newer = self.box("LAB-1.3")
        tied = self.box("LAB-1.4")
        record = BiologicalMeasurement.objects.create(
            box=zero,
            measured_on=date(2025, 1, 6),
            polyp_count=0,
            ephyrae_count=9,
        )
        bonus = BiologicalMeasurement.objects.create(
            box=zero,
            measured_on=date(2025, 1, 12),
            polyp_count=99,
            ephyrae_count=99,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            original_observer=self.admin,
        )
        # The newest created_at wins within the week, not the greatest measured_on.
        BiologicalMeasurement.objects.filter(pk=bonus.pk).update(
            created_at=record.created_at - timedelta(seconds=1)
        )
        BiologicalMeasurement.objects.create(
            box=zero,
            measured_on=date(2025, 1, 11),
            polyp_count=99,
            ephyrae_count=99,
            duplicate_of=record,
        )
        for box in (newer, tied):
            BiologicalMeasurement.objects.create(
                box=box, measured_on=date(2025, 1, 8), polyp_count=4, ephyrae_count=0
            )
        rows = self.assert_order("latest_measurement_on", zero, newer, tied, missing)
        self.assertEqual(rows[0]["latest_measurement"]["id"], record.pk)
        self.assertEqual(rows[0]["latest_measurement"]["polyp_count"], 0)
        self.assertIsNone(rows[-1]["latest_measurement"])
        self.assert_order("-latest_measurement_on", newer, tied, zero, missing)
        self.assert_order("latest_polyps", zero, newer, tied, missing)
        self.assert_order("-latest_polyps", newer, tied, zero, missing)
        self.assert_order("latest_ephyrae", newer, tied, zero, missing)
        self.assert_order("-latest_ephyrae", zero, newer, tied, missing)

        # When created_at also ties, the high PK bonus wins all three sorts.
        BiologicalMeasurement.objects.filter(pk=bonus.pk).update(
            created_at=record.created_at
        )
        rows = self.assert_order("latest_measurement_on", newer, tied, zero, missing)
        self.assertEqual(rows[2]["latest_measurement"]["id"], bonus.pk)
        self.assert_order("latest_polyps", newer, tied, zero, missing)

    def test_location_uses_natural_casefolded_base_then_temperature_and_full_name(self):
        absent = self.box("LAB-1.1")
        ten = self.box("LAB-1.2", thermal_zone=self.zone("ÉTAGÈRE 10 5C", 5))
        middle = self.box("LAB-1.3", thermal_zone=self.zone("Étagère 2 25C spare", 5))
        unknown = self.box("LAB-1.4", thermal_zone=self.zone("ÉTAGÈRE 2", None))
        warm = self.box("LAB-1.5", thermal_zone=self.zone("étagère 2 25 °C", 25))
        cool = self.box("LAB-1.6", thermal_zone=self.zone("ÉTAGÈRE 2 25.0°C", 0))
        other_warm = self.box("LAB-1.7", thermal_zone=self.zone("Étagère 2 25C", 25))
        same = self.box("LAB-1.8", thermal_zone=warm.thermal_zone)
        temperature_only = self.box("LAB-1.9", thermal_zone=self.zone("25 °C", 25))
        folded_long = self.box("LAB-1.10", thermal_zone=self.zone("Straße 10", 10))
        folded_short = self.box("LAB-1.11", thermal_zone=self.zone("STRASSE 2", 10))
        self.assert_order(
            "location",
            temperature_only,
            cool,
            warm,
            same,
            other_warm,
            unknown,
            middle,
            ten,
            folded_short,
            folded_long,
            absent,
        )
        self.assert_order(
            "-location",
            folded_long,
            folded_short,
            ten,
            middle,
            other_warm,
            warm,
            same,
            cool,
            unknown,
            temperature_only,
            absent,
        )

    def test_location_ignores_latin_accents_then_breaks_ties_on_them(self):
        etuve_accented = self.box("LAB-1.1", thermal_zone=self.zone("Étuve", 30))
        frigo = self.box("LAB-1.2", thermal_zone=self.zone("Frigo", 4))
        etuve = self.box("LAB-1.3", thermal_zone=self.zone("Etuve", 30))
        entree = self.box("LAB-1.4", thermal_zone=self.zone("Entrée", 20))
        # Dakuten (U+3099) is not a Latin accent: が must not fold into か.
        ga = self.box("LAB-1.5", thermal_zone=self.zone("が", 10))
        ka = self.box("LAB-1.6", thermal_zone=self.zone("か", 10))
        self.assert_order("location", entree, etuve, etuve_accented, frigo, ka, ga)
        self.assert_order("-location", ga, ka, frigo, etuve_accented, etuve, entree)

    def test_location_with_no_scoped_zones_keeps_box_pk_order(self):
        foreign_zone = self.zone("A 15C", 15, organization=self.other_organization)
        masked = self.box("LAB-1.10", thermal_zone=foreign_zone)
        missing = self.box("LAB-1.2")
        self.assert_order("location", masked, missing)
        self.assert_order("-location", masked, missing)

    def test_distinct_zones_with_equal_keys_tie_on_box_pk_across_pages(self):
        first_zone = self.zone("ÉTAGÈRE 2 25C", 25)
        second_zone = self.zone("étagère 2 25c", 25)
        first_box = self.box("LAB-1.10", thermal_zone=second_zone)
        second_box = self.box("LAB-1.2", thermal_zone=first_zone)
        third_box = self.box("LAB-1.1", thermal_zone=second_zone)

        for ordering in ("location", "-location"):
            for offset, box in enumerate((first_box, second_box, third_box)):
                with self.subTest(ordering=ordering, offset=offset):
                    result = self.get_page(ordering, limit=1, offset=offset)
                    self.assertEqual([row["id"] for row in result["results"]], [box.pk])

    def test_location_matches_status_and_masks_out_of_scope_zones(self):
        near = self.zone("A 15C", 15, is_active=False)
        far = self.zone("Z 15C", 15)
        foreign_zone = self.zone("B 15C", 15, organization=self.other_organization)
        masked = self.box("LAB-1.1", thermal_zone=foreign_zone)
        missing_pending = self.box("LAB-1.2", status=Box.Status.PENDING_REVIEW)
        active = self.box("LAB-1.3", thermal_zone=far)
        inactive = self.box("LAB-1.4", status=Box.Status.INACTIVE, thermal_zone=far)
        transferred = self.box("LAB-1.5", status=Box.Status.TRANSFERRED)
        foreign_history = self.box("LAB-1.6", status=Box.Status.INACTIVE)
        other = self.box(
            "LAB-1.99", thermal_zone=foreign_zone, organization=self.other_organization
        )
        now = timezone.now()
        for box, zone, starts_at in (
            (masked, near, now),
            (missing_pending, near, now),
            (active, near, now),
            (inactive, near, now - timedelta(days=1)),
            (inactive, foreign_zone, now),
            (transferred, near, now),
            (transferred, far, now),
            (foreign_history, foreign_zone, now),
        ):
            BoxLocation.objects.create(box=box, thermal_zone=zone, starts_at=starts_at)
        rows = self.assert_order(
            "location",
            inactive,
            active,
            transferred,
            masked,
            missing_pending,
            foreign_history,
        )
        self.assertEqual(rows[0]["last_location"]["thermal_zone"]["id"], near.pk)
        self.assertEqual(rows[2]["last_location"]["thermal_zone"]["id"], far.pk)
        self.assertIsNone(rows[3]["thermal_zone"])
        self.assertIsNone(rows[-1]["last_location"])
        self.assert_order(
            "-location",
            active,
            transferred,
            inactive,
            masked,
            missing_pending,
            foreign_history,
        )
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.other_organization.pk)}
        self.assert_order("location", other)

    def test_sorted_offset_pages_preserve_filters_and_stable_ties(self):
        zone = self.zone("Cabinet", 15)
        pending = [
            self.box(f"LAB-1.{n}", status=Box.Status.PENDING_REVIEW, thermal_zone=zone)
            for n in (10, 2, 1, 3)
        ]
        self.box("LAB-1.4", thermal_zone=zone)
        self.box("LAB-1.5", status=Box.Status.PENDING_REVIEW)
        measured = self.box(
            "LAB-1.6", status=Box.Status.PENDING_REVIEW, thermal_zone=zone
        )
        BiologicalMeasurement.objects.create(
            box=measured,
            measured_on=date(2025, 1, 6),
            polyp_count=0,
            ephyrae_count=0,
        )
        self.box(
            "LAB-1.0",
            status=Box.Status.PENDING_REVIEW,
            organization=self.other_organization,
        )
        params = {
            "status": Box.Status.PENDING_REVIEW,
            "location": zone.pk,
            "measurement_filter": "none",
            "limit": 2,
        }
        first = self.get_page("-code", **params)
        self.assertEqual(first["count"], 4)
        self.assertEqual(first["selection"]["eligible_count"], 4)
        self.assertEqual(first["summary"]["pending_review_count"], 6)
        self.assertEqual(
            [row["id"] for row in first["results"]], [pending[0].pk, pending[3].pk]
        )
        next_page = urlsplit(first["next"])
        second = self.client.get(f"{next_page.path}?{next_page.query}", **self.headers)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(
            [row["id"] for row in second.data["results"]],
            [pending[1].pk, pending[2].pk],
        )
        self.assertIsNone(second.data["next"])
        for offset in (0, 2):
            tied = self.get_page("-location", offset=offset, include_meta=0, **params)
            self.assertEqual(
                [row["id"] for row in tied["results"]],
                [box.pk for box in pending[offset : offset + 2]],
            )
