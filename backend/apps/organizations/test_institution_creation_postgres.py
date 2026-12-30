"""Concurrent institution creation tests against PostgreSQL."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from unittest import skipUnless

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TransactionTestCase

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog

from .institution_creation import InstitutionCreationInvalid, create_institution
from .models import Organization


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL.")
class InstitutionCreationPostgresConcurrencyTests(TransactionTestCase):
    def setUp(self):
        self.actor = get_user_model().objects.create_superuser(
            username="pg-institution-actor",
            email="pg-institution-actor@example.invalid",
            first_name="Pia",
            last_name="Operator",
        )

    def test_two_concurrent_creations_with_same_name_commit_once(self):
        # Synchronize both threads right before the INSERT so both pass the
        # pre-check and race on PostgreSQL's unique constraint.
        before_insert = Barrier(2, timeout=10)

        def worker():
            waited = False

            def pause_before_insert(execute, sql, params, many, context):
                nonlocal waited
                if not waited and sql.lstrip().upper().startswith("INSERT"):
                    waited = True
                    before_insert.wait()
                return execute(sql, params, many, context)

            try:
                connection.ensure_connection()
                with connection.execute_wrapper(pause_before_insert):
                    return create_institution(
                        name="Concurrent Marine Lab",
                        city="Brest",
                        country="FR",
                        time_zone="Europe/Paris",
                        actor=self.actor,
                    )
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(worker), pool.submit(worker)]
            successes = []
            failures = []
            for future in futures:
                try:
                    successes.append(future.result(timeout=15))
                except InstitutionCreationInvalid as error:
                    failures.append(error)

        self.assertEqual(len(successes), 1)
        self.assertEqual(len(failures), 1)
        self.assertEqual(failures[0].errors, {"name": "duplicate"})
        self.assertEqual(
            Organization.objects.filter(name="Concurrent Marine Lab").count(), 1
        )
        organization = Organization.objects.get(name="Concurrent Marine Lab")
        self.assertEqual(AuditLog.objects.filter(organization=organization).count(), 1)
        self.assertFalse(
            OrganizationMembership.objects.filter(organization=organization).exists()
        )

    def test_two_concurrent_creations_with_distinct_names_both_commit(self):
        before_insert = Barrier(2, timeout=10)

        def worker(name, city, country, time_zone):
            waited = False

            def pause_before_insert(execute, sql, params, many, context):
                nonlocal waited
                if not waited and sql.lstrip().upper().startswith("INSERT"):
                    waited = True
                    before_insert.wait()
                return execute(sql, params, many, context)

            try:
                connection.ensure_connection()
                with connection.execute_wrapper(pause_before_insert):
                    return create_institution(
                        name=name,
                        city=city,
                        country=country,
                        time_zone=time_zone,
                        actor=self.actor,
                    )
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            first_future = pool.submit(
                worker, "Concurrent Lab A", "Tokyo", "JP", "Asia/Tokyo"
            )
            second_future = pool.submit(
                worker, "Concurrent Lab B", "Boston", "US", "America/New_York"
            )
            first = first_future.result(timeout=15)
            second = second_future.result(timeout=15)

        self.assertNotEqual(first.pk, second.pk)
        self.assertNotEqual(first.portable_id, second.portable_id)
        self.assertEqual(AuditLog.objects.filter(organization=first).count(), 1)
        self.assertEqual(AuditLog.objects.filter(organization=second).count(), 1)
