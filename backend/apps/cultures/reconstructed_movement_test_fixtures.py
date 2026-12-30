import json
from datetime import date, datetime
from io import StringIO

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.db import transaction

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.historical_temperature_source import SOURCES
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    ThermalZone,
)

COMMAND = "import_reconstructed_movements"
SOURCE_FILE = "Suivi_2026_actualisé_v2.xlsx"


def paris(day):
    return datetime(2026, 2, day, 0, tzinfo=MOVEMENT_WEEK_TIME_ZONE)


class ImportFixtures:
    def setUp(self):
        super().setUp()
        self.org, _ = Organization.objects.update_or_create(
            pk=1, defaults={"name": "Synthetic lab"}
        )
        self.other = Organization.objects.create(pk=902, name="Synthetic other lab")
        self.admin = get_user_model().objects.create_user(
            username="synthetic_admin", email="synthetic_admin@example.invalid"
        )
        OrganizationMembership.objects.create(
            organization=self.org, user=self.admin, role="admin"
        )
        self.species = Species.objects.create(
            scientific_name="Import fixture", genus_species_code="IMF"
        )
        self.strain = self.make_strain(self.org)
        self.zone15 = self.mapping_zone(15)
        self.zone10 = self.mapping_zone(10)
        self.box = self.make_box(1)

    def make_strain(self, organization, number=1):
        return Strain.objects.create(
            species=self.species,
            organization=organization,
            code=f"IMF-LAB-{number}",
            number=number,
            origin_code="LAB",
        )

    def make_box(self, number, *, strain=None):
        strain = strain or self.strain
        return Box.objects.create(
            organization=strain.organization,
            strain=strain,
            global_code=f"{strain.code}.{number:03}",
            box_number=f"{number:03}",
            status=Box.Status.INACTIVE,
        )

    def mapping_zone(self, temperature, *, number=None):
        zone = ThermalZone.objects.create(
            organization=self.org,
            name=f"Synthetic {temperature} ({number or 0})",
            target_temperature_c=temperature,
        )
        BoxLocation.objects.create(
            box=self.make_box(number or 100 + temperature),
            thermal_zone=zone,
            starts_at=paris(1),
        )
        return zone

    @transaction.atomic
    def observe(self, box, week, temperature, *, evidence=True, **source_overrides):
        measurement = BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date.fromisocalendar(2026, week, 1),
            polyp_count=0,
            ephyrae_count=0,
        )
        reading = HistoricalTemperatureReading.objects.create(
            biological_measurement=measurement,
            iso_year=2026,
            iso_week=week,
            temperature_c=temperature,
        )
        if evidence:
            evidence_fields = {
                "source_file": SOURCE_FILE,
                "source_sha256": SOURCES[SOURCE_FILE][1],
                "sheet": "Synthetic",
                "temperature_cell": f"C{week + 2}",
                "source_value": temperature,
                "source_box": box.global_code,
                "polyp_cell": f"F{week + 2}",
                "polyp_value": "0",
                "ephyrae_cell": f"F{week + 3}",
                "ephyrae_value": "0",
                "week_cell": "F2",
                "week_value": str(week),
                "source_iso_year": 2026,
                "source_iso_week": week,
            }
            source = HistoricalTemperatureEvidence(
                reading=reading, **(evidence_fields | source_overrides)
            )
            if source_overrides:
                # Malformed synthetic SQLite fixtures must bypass model-level admission checks.
                HistoricalTemperatureEvidence._base_manager.bulk_create([source])
            else:
                source.save()
        return reading

    def observe_pair(self, box, destination="1e1", **origin_options):
        return self.observe(box, 7, "15.00", **origin_options), self.observe(
            box, 8, destination
        )

    def period_pair(self, box):
        origin = BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone15,
            starts_at=paris(1),
            ends_at=paris(16),
        )
        destination = BoxLocation.objects.create(
            box=box, thermal_zone=self.zone10, starts_at=paris(16)
        )
        return origin.pk, destination.pk

    def movement(self, box, *, day=10, origin=None):
        return BoxMovement.objects.create(
            box=box,
            from_thermal_zone=origin or self.zone15,
            to_thermal_zone=self.zone10,
            moved_at=paris(day),
        )

    def command(self, *, institution=None, **options):
        out = StringIO()
        call_command(
            COMMAND, institution=institution or self.org.pk, stdout=out, **options
        )
        return json.loads(out.getvalue())

    def apply(self, plan):
        return self.command(
            apply=True, actor=self.admin.pk, fingerprint=plan["fingerprint"]
        )

    def import_audits(self):
        return AuditLog.objects.filter(
            object_type=AuditLog.RECONSTRUCTED_MOVEMENT_IMPORT
        )
