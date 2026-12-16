from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from time import monotonic, sleep
from unittest import skipUnless

from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, connections, transaction
from django.test import TransactionTestCase
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.organizations.models import Organization

from .api_views import LocationBlockLocationsAPIView, ThermalZoneDetailAPIView
from .models import LocationBlock, ThermalZone


@skipUnless(
    connection.vendor == "postgresql", "Requires PostgreSQL integrity triggers."
)
class LocationBlockInstitutionGuardTests(TransactionTestCase):
    def test_bulk_membership_and_single_location_edit_do_not_deadlock(self):
        org = Organization.objects.create(name="Locking lab", slug="locking-lab")
        block = LocationBlock.objects.create(organization=org, name="Cabinet")
        zone = ThermalZone.objects.create(organization=org, block=block, name="Zone")
        admin = get_user_model().objects.create_user(
            username="lock-test-admin", email="lock-test-admin@example.test"
        )
        OrganizationMembership.objects.create(
            organization=org, user=admin, role=OrganizationMembership.Role.ADMIN
        )
        header = {"HTTP_X_ORGANIZATION_ID": str(org.pk)}
        edit_pid = Queue()

        def edit_zone():
            try:
                connection.ensure_connection()
                edit_pid.put(connection.connection.info.backend_pid)
                request = APIRequestFactory().patch(
                    "/", {"capacity": 0}, format="json", **header
                )
                force_authenticate(request, user=admin)
                return ThermalZoneDetailAPIView.as_view()(request, pk=zone.pk)
            finally:
                connections.close_all()

        def wait_until_edit_blocks(execute, sql, params, many, context):
            result = execute(sql, params, many, context)
            if 'FROM "cultures_locationblock"' in sql and "FOR UPDATE" in sql:
                edits.append(pool.submit(edit_zone))
                pid = edit_pid.get(timeout=5)
                # Pause the bulk request after it locks the block, before it locks zones.
                deadline = monotonic() + 5
                with connection.cursor() as cursor:
                    while monotonic() < deadline:
                        cursor.execute(
                            "SELECT pg_backend_pid() = ANY(pg_blocking_pids(%s))", [pid]
                        )
                        if cursor.fetchone()[0]:
                            return result
                        sleep(0.02)
                self.fail("The edit did not wait for the bulk request.")
            return result

        request = APIRequestFactory().put(
            "/", {"location_ids": []}, format="json", **header
        )
        force_authenticate(request, user=admin)
        edits = []
        with ThreadPoolExecutor(max_workers=1) as pool:
            with connection.execute_wrapper(wait_until_edit_blocks):
                bulk = LocationBlockLocationsAPIView.as_view()(request, pk=block.pk)
            edit = edits[0].result(timeout=10)
        self.assertEqual((bulk.status_code, edit.status_code), (200, 200))
        zone.refresh_from_db()
        self.assertIsNone(zone.block_id)
        self.assertEqual(zone.capacity, 0)
        self.assertEqual(AuditLog.objects.filter(organization=org).count(), 2)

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
