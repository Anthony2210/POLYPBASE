from unittest import skipUnless

from django.db import IntegrityError, connection, transaction
from django.test import TransactionTestCase

from apps.organizations.models import Organization

from .models import LocationBlock, ThermalZone


@skipUnless(
    connection.vendor == "postgresql", "Requires PostgreSQL integrity triggers."
)
class LocationBlockInstitutionGuardTests(TransactionTestCase):
    def test_both_integrity_triggers_are_installed(self):
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT tgname FROM pg_trigger "
                "WHERE NOT tgisinternal AND tgname IN (%s, %s)",
                [
                    "enforce_thermal_zone_block_organization",
                    "enforce_location_block_organization",
                ],
            )
            self.assertEqual(
                {row[0] for row in cursor.fetchall()},
                {
                    "enforce_thermal_zone_block_organization",
                    "enforce_location_block_organization",
                },
            )

    def test_database_rejects_cross_institution_zone_block_links(self):
        first = Organization.objects.create(
            name="First trigger lab", slug="first-trigger-lab"
        )
        second = Organization.objects.create(
            name="Second trigger lab", slug="second-trigger-lab"
        )
        foreign_block = LocationBlock.objects.create(
            organization=second, name="Foreign"
        )

        with self.assertRaises(IntegrityError), transaction.atomic():
            ThermalZone.objects.create(
                organization=first, name="Invalid insert", block=foreign_block
            )

        zone = ThermalZone.objects.create(organization=first, name="Valid location")
        with self.assertRaises(IntegrityError), transaction.atomic():
            ThermalZone.objects.filter(pk=zone.pk).update(block=foreign_block)

    def test_database_rejects_moving_a_block_away_from_linked_locations(self):
        first = Organization.objects.create(name="Block home", slug="block-home")
        second = Organization.objects.create(name="Other home", slug="other-home")
        block = LocationBlock.objects.create(organization=first, name="Assigned")
        ThermalZone.objects.create(organization=first, name="Linked", block=block)

        with self.assertRaises(IntegrityError), transaction.atomic():
            LocationBlock.objects.filter(pk=block.pk).update(organization=second)
