"""Concurrent model writes against the disposable PostgreSQL test database."""

from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest import skipUnless

from django.db import IntegrityError, OperationalError, connection, transaction
from django.test import TransactionTestCase

from .models import Organization


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL row locking.")
class InstitutionTimeZoneConcurrencyTests(TransactionTestCase):
    def save_with_concurrent_write(
        self, organization, concurrent_write, **save_options
    ):
        zone_read = Event()
        resume = Event()

        def save():
            def pause_after_lookup(execute, sql, params, many, context):
                result = execute(sql, params, many, context)
                if not zone_read.is_set() and sql.lstrip().upper().startswith("SELECT"):
                    zone_read.set()
                    if not resume.wait(10):
                        raise TimeoutError("Institution save was not released.")
                return result

            try:
                connection.ensure_connection()
                with connection.execute_wrapper(pause_after_lookup):
                    organization.save(**save_options)
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=1) as pool:
            writer = pool.submit(save)
            try:
                self.assertTrue(
                    zone_read.wait(10), "Institution save did not read the zone."
                )
                concurrent_write()
            finally:
                resume.set()
            writer.result(timeout=10)

    def test_existing_row_is_locked_from_comparison_until_save(self):
        organization = Organization.objects.create(
            name="Institution", time_zone="Asia/Tokyo"
        )
        organization.name = "Renamed institution"

        def try_lock():
            with self.assertRaises(OperationalError) as error, transaction.atomic():
                Organization.objects.select_for_update(nowait=True).get(
                    pk=organization.pk
                )
            self.assertEqual(error.exception.__cause__.sqlstate, "55P03")

        self.save_with_concurrent_write(organization, try_lock)
        organization.refresh_from_db()
        self.assertEqual(
            (organization.name, organization.time_zone),
            ("Renamed institution", "Asia/Tokyo"),
        )

    def test_missing_row_cannot_turn_stale_save_into_update_of_concurrent_insert(self):
        for index, (options, expected_error) in enumerate(
            (
                ({}, IntegrityError),
                ({"force_update": True}, Organization.DoesNotExist),
                ({"update_fields": ["time_zone"]}, Organization.DoesNotExist),
            )
        ):
            with self.subTest(options=options):
                stale = Organization.objects.create(name="Deleted institution")
                Organization.objects.filter(pk=stale.pk).delete()
                new_name = f"New institution {index}"

                def insert():
                    Organization.objects.create(
                        pk=stale.pk, name=new_name, time_zone="Asia/Tokyo"
                    )

                with self.assertRaises(expected_error) as error:
                    self.save_with_concurrent_write(stale, insert, **options)
                if expected_error is IntegrityError:
                    self.assertEqual(error.exception.__cause__.sqlstate, "23505")
                stored = Organization.objects.get(pk=stale.pk)
                self.assertEqual(
                    (stored.name, stored.time_zone), (new_name, "Asia/Tokyo")
                )
