"""Institution ownership and location checks for the normalized historical CSV import."""

from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory

from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase

from apps.cultures.models import Box, BoxLocation
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain


class HistoricalImportTestBase(TestCase):
    def setUp(self):
        self.target = Organization.objects.create(name="Import target")
        self.other = Organization.objects.create(name="Import other")
        self.species = Species.objects.create(
            scientific_name="Historical import species", genus_species_code="HIS"
        )

    def import_csv(
        self,
        directory,
        *,
        strain_rows,
        box_rows="",
        zone_rows="",
        range_rows="",
        reset=False,
        dry_run=False,
    ):
        tables = {
            "espece.csv": (
                "id_espece,nom_scientifique,code_espece\n"
                "1,Historical import species,HIS\n"
            ),
            "souche.csv": (
                "id_souche,id_espece,code_souche,numero_souche_local,code_provenance\n"
                + strain_rows
            ),
            "zone_thermique.csv": "id_zone,nom_zone,temperature_cible\n" + zone_rows,
            "boite.csv": "id_boite,id_souche,code_local,numero_boite_local\n"
            + box_rows,
            "range.csv": "id_boite,annee,semaine,id_zone\n" + range_rows,
            "saisir_releve.csv": (
                "id_boite,annee,semaine,nombre_polypes,nombre_ephyrules\n"
            ),
        }
        for filename, contents in tables.items():
            (Path(directory) / filename).write_text(contents, encoding="utf-8")
        output = StringIO()
        call_command(
            "import_bdd_csv",
            path=directory,
            organization=self.target.name,
            reset_boxes=reset,
            dry_run=dry_run,
            stdout=output,
        )
        return output.getvalue()


class HistoricalLocationImportTests(HistoricalImportTestBase):
    """Weekly range rows never become a zero-length location period."""

    def test_two_zones_in_one_imported_week_write_no_period_for_that_box(self):
        with TemporaryDirectory() as directory:
            output = self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,LAB\n",
                box_rows=("1,1,ambiguous,001\n2,1,clean,002\n3,1,zero-length,003\n"),
                zone_rows="1,Zone one,\n2,Zone two,\n",
                range_rows=(
                    "1,2025,9,1\n1,2025,10,1\n1,2025,10,2\n1,2025,11,2\n"
                    "2,2025,9,1\n2,2025,10,2\n"
                    # Zone two then zone one in week 10: before the fix, the
                    # zone two stay got ends_at == starts_at.
                    "3,2025,9,1\n3,2025,10,2\n3,2025,10,1\n3,2025,11,1\n"
                ),
            )
        clean = Box.objects.get(global_code="HIS-LAB-1.002")
        # The order of two zones within one week is unknown: no timestamp is
        # invented, so the location history of these boxes is refused whole.
        for code in ("HIS-LAB-1.001", "HIS-LAB-1.003"):
            refused = Box.objects.get(global_code=code)
            self.assertFalse(BoxLocation.objects.filter(box=refused).exists())
            self.assertIsNone(refused.thermal_zone_id)
            self.assertEqual(refused.status, Box.Status.PENDING_REVIEW)
        self.assertIn("locations_refused_same_week_zones: 2", output)
        self.assertIn("box 1 has several zones in week 2025-W10", output)
        self.assertIn("box 3 has several zones in week 2025-W10", output)
        self.assertNotIn("ambiguous", output)
        # Other boxes are unaffected and every written period is positive.
        self.assertEqual(BoxLocation.objects.filter(box=clean).count(), 2)
        self.assertEqual(clean.thermal_zone.name, "Zone two")
        for location in BoxLocation.objects.filter(ends_at__isnull=False):
            self.assertGreater(location.ends_at, location.starts_at)


class HistoricalStrainOwnershipImportTests(HistoricalImportTestBase):
    def test_new_strain_is_owned_and_target_owned_strain_can_be_updated(self):
        with TemporaryDirectory() as directory:
            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,OLD\n",
                box_rows="1,1,first,001\n",
            )
            strain = Strain.objects.get(species=self.species, code="HIS-LAB-1")
            box = Box.objects.get(global_code="HIS-LAB-1.001")
            self.assertEqual(strain.organization, self.target)
            self.assertEqual(box.strain, strain)

            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,2,NEW\n",
                box_rows="1,1,first,001\n",
            )
            strain.refresh_from_db()
            self.assertEqual((strain.number, strain.origin_code), (2, "NEW"))
            self.assertEqual(Strain.objects.filter(species=self.species).count(), 1)
            self.assertEqual(Box.objects.filter(organization=self.target).count(), 1)

    def test_foreign_strain_with_same_code_is_untouched_and_target_gets_its_own(self):
        foreign = Strain.objects.create(
            species=self.species,
            code="HIS-LAB-2",
            organization=self.other,
            number=2,
            origin_code="KEEP",
        )
        with TemporaryDirectory() as directory:
            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,NEW\n2,1,HIS-LAB-2,9,CHANGE\n",
            )
        foreign.refresh_from_db()
        self.assertEqual(
            (foreign.organization, foreign.number, foreign.origin_code),
            (self.other, 2, "KEEP"),
        )
        target_strain = Strain.objects.get(
            species=self.species, code="HIS-LAB-2", organization=self.target
        )
        self.assertEqual(
            (target_strain.number, target_strain.origin_code), (9, "CHANGE")
        )
        self.assertEqual(Strain.objects.count(), 3)

    def test_unlinked_legacy_strain_is_not_reused(self):
        legacy = Strain.objects.create(
            species=self.species, code="HIS-LAB-1", number=1, origin_code="OLD"
        )
        with TemporaryDirectory() as directory:
            with self.assertRaisesRegex(CommandError, "no preexisting box"):
                self.import_csv(directory, strain_rows="1,1,HIS-LAB-1,1,OLD\n")
        legacy.refresh_from_db()
        self.assertIsNone(legacy.organization_id)

    def test_shared_legacy_strain_is_reused_without_mutation_after_reset(self):
        legacy = Strain.objects.create(
            species=self.species, code="HIS-LAB-1", number=1, origin_code="OLD"
        )
        target_box = Box.objects.create(
            organization=self.target,
            global_code="HIS-LAB-1.001",
            box_number="001",
            strain=legacy,
            status=Box.Status.INACTIVE,
        )
        other_box = Box.objects.create(
            organization=self.other,
            global_code="HIS-LAB-1.002",
            box_number="002",
            strain=legacy,
        )
        with TemporaryDirectory() as directory:
            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,OLD\n",
                box_rows="1,1,recreated,001\n",
                reset=True,
            )
        legacy.refresh_from_db()
        other_box.refresh_from_db()
        recreated = Box.objects.get(global_code="HIS-LAB-1.001")
        self.assertNotEqual(recreated.pk, target_box.pk)
        self.assertEqual(recreated.strain, legacy)
        self.assertEqual(other_box.strain, legacy)
        self.assertIsNone(legacy.organization_id)
        self.assertEqual((legacy.number, legacy.origin_code), (1, "OLD"))

    def test_active_target_box_allows_matching_legacy_reuse_without_reset(self):
        legacy = Strain.objects.create(
            species=self.species, code="HIS-LAB-1", number=1, origin_code="OLD"
        )
        box = Box.objects.create(
            organization=self.target,
            global_code="HIS-LAB-1.001",
            box_number="001",
            strain=legacy,
            status=Box.Status.ACTIVE,
        )
        with TemporaryDirectory() as directory:
            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,OLD\n",
                box_rows="1,1,existing,001\n",
            )
        legacy.refresh_from_db()
        box.refresh_from_db()
        self.assertIsNone(legacy.organization_id)
        self.assertEqual(box.strain, legacy)
        self.assertEqual(box.status, Box.Status.ACTIVE)

    def test_conflicting_legacy_fields_roll_back_reset_and_leave_shared_strain(self):
        legacy = Strain.objects.create(
            species=self.species, code="HIS-LAB-1", number=1, origin_code="OLD"
        )
        target_box = Box.objects.create(
            organization=self.target,
            global_code="HIS-LAB-1.001",
            box_number="001",
            strain=legacy,
            status=Box.Status.ACTIVE,
        )
        other_box = Box.objects.create(
            organization=self.other,
            global_code="HIS-LAB-1.002",
            box_number="002",
            strain=legacy,
        )
        with TemporaryDirectory() as directory:
            with self.assertRaisesRegex(CommandError, "conflicts with imported fields"):
                self.import_csv(
                    directory, strain_rows="1,1,HIS-LAB-1,2,NEW\n", reset=True
                )
        legacy.refresh_from_db()
        self.assertEqual(
            (legacy.organization_id, legacy.number, legacy.origin_code),
            (None, 1, "OLD"),
        )
        self.assertTrue(Box.objects.filter(pk=target_box.pk).exists())
        self.assertTrue(Box.objects.filter(pk=other_box.pk).exists())

    def test_dry_run_reset_preserves_original_box_and_shared_strain(self):
        legacy = Strain.objects.create(
            species=self.species, code="HIS-LAB-1", number=1, origin_code="OLD"
        )
        box = Box.objects.create(
            organization=self.target,
            global_code="HIS-LAB-1.001",
            box_number="001",
            strain=legacy,
            status=Box.Status.INACTIVE,
        )
        with TemporaryDirectory() as directory:
            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,OLD\n",
                box_rows="1,1,temporary,001\n",
                reset=True,
                dry_run=True,
            )
        box.refresh_from_db()
        legacy.refresh_from_db()
        self.assertEqual(box.status, Box.Status.INACTIVE)
        self.assertIsNone(legacy.organization_id)
        self.assertEqual(Box.objects.count(), 1)

    def test_dry_run_rolls_back_new_owned_strain_and_box(self):
        with TemporaryDirectory() as directory:
            self.import_csv(
                directory,
                strain_rows="1,1,HIS-LAB-1,1,NEW\n",
                box_rows="1,1,temporary,001\n",
                dry_run=True,
            )
        self.assertFalse(Strain.objects.exists())
        self.assertFalse(Box.objects.exists())
