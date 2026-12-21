import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import close_old_connections, connection, connections
from django.test import TransactionTestCase
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements import services as measurement_services
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .api_views import BoxMeasurementListCreateAPIView
from .models import Box, ThermalZone


@skipUnless(
    connection.vendor == "postgresql",
    "Biological measurement concurrency requires PostgreSQL row locks.",
)
class BiologicalMeasurementConcurrencyTests(TransactionTestCase):
    reset_sequences = True
    measured_on = date(2026, 9, 1)

    def setUp(self):
        user_model = get_user_model()
        self.first_user = user_model.objects.create_user(
            username="measurement-user-one",
            email="measurement-user-one@example.org",
        )
        self.second_user = user_model.objects.create_user(
            username="measurement-user-two",
            email="measurement-user-two@example.org",
        )
        self.organization = Organization.objects.create(
            name="Measurement concurrency QA"
        )
        for user in (self.first_user, self.second_user):
            OrganizationMembership.objects.create(
                user=user,
                organization=self.organization,
                role=OrganizationMembership.Role.LAB_TECHNICIAN,
            )
        species = Species.objects.create(
            scientific_name="Aurelia measurement concurrency",
            genus_species_code="AQC",
        )
        strain = Strain.objects.create(species=species, code="AQC-QA-1")
        zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Zone QA",
        )
        self.box = Box.objects.create(
            organization=self.organization,
            global_code="AQC-QA-1.001",
            box_number="001",
            strain=strain,
            thermal_zone=zone,
            entered_on=date(2026, 1, 1),
        )
        localdate_patch = patch(
            "apps.measurements.services.timezone.localdate",
            return_value=date(2026, 9, 7),
        )
        localdate_patch.start()
        self.addCleanup(localdate_patch.stop)

    def _post_measurement(
        self,
        user,
        *,
        polyp_count,
        ephyrae_count,
        measured_on=None,
        box_lock_attempted=None,
    ):
        close_old_connections()
        try:
            request = APIRequestFactory().post(
                "/qa/measurements/",
                {
                    "measured_on": (measured_on or self.measured_on).isoformat(),
                    "polyp_count": polyp_count,
                    "ephyrae_count": ephyrae_count,
                },
                format="json",
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
            force_authenticate(request, user=user)
            if box_lock_attempted is None:
                response = BoxMeasurementListCreateAPIView.as_view()(
                    request,
                    box_id=self.box.pk,
                )
            else:

                def observe_box_lock(execute, sql, params, many, context):
                    if "FOR UPDATE" in sql and "cultures_box" in sql:
                        box_lock_attempted.set()
                    return execute(sql, params, many, context)

                with connection.execute_wrapper(observe_box_lock):
                    response = BoxMeasurementListCreateAPIView.as_view()(
                        request,
                        box_id=self.box.pk,
                    )
            response.render()
            return response
        finally:
            connections.close_all()

    def _run_ordered_concurrent_posts(
        self,
        *,
        first_values,
        second_values,
        first_measured_on=None,
        second_measured_on=None,
    ):
        first_inside_transaction = threading.Event()
        second_box_lock_attempted = threading.Event()
        release_first = threading.Event()
        original_audit = measurement_services._record_measurement_audit

        def blocking_audit(*, user, **kwargs):
            result = original_audit(user=user, **kwargs)
            if user.pk == self.first_user.pk:
                first_inside_transaction.set()
                if not release_first.wait(timeout=10):
                    raise TimeoutError(
                        "Timed out while coordinating concurrent measurements."
                    )
            return result

        with (
            patch.object(
                measurement_services,
                "_record_measurement_audit",
                blocking_audit,
            ),
            ThreadPoolExecutor(max_workers=2) as executor,
        ):
            first_future = executor.submit(
                self._post_measurement,
                self.first_user,
                polyp_count=first_values[0],
                ephyrae_count=first_values[1],
                measured_on=first_measured_on,
            )
            if not first_inside_transaction.wait(timeout=10):
                raise TimeoutError("First measurement did not reach its transaction.")
            second_future = executor.submit(
                self._post_measurement,
                self.second_user,
                polyp_count=second_values[0],
                ephyrae_count=second_values[1],
                measured_on=second_measured_on,
                box_lock_attempted=second_box_lock_attempted,
            )
            if not second_box_lock_attempted.wait(timeout=10):
                raise TimeoutError("Second measurement did not attempt the box lock.")
            release_first.set()
            first_response = first_future.result(timeout=15)
            second_response = second_future.result(timeout=15)

        return first_response, second_response

    def _assert_create_then_conflict(
        self, first_response, second_response, expected_values
    ):
        self.assertEqual(first_response.status_code, 201)
        self.assertEqual(second_response.status_code, 409)
        self.assertEqual(second_response.data["code"], "measurement_week_conflict")
        self.assertEqual(
            first_response.data["id"], second_response.data["measurement_id"]
        )
        self.assertEqual(
            BiologicalMeasurement.objects.filter(
                box=self.box,
                measured_on=self.measured_on,
            ).count(),
            1,
        )
        measurement = BiologicalMeasurement.objects.get(
            box=self.box,
            measured_on=self.measured_on,
        )
        self.assertEqual(measurement.polyp_count, expected_values[0])
        self.assertEqual(measurement.ephyrae_count, expected_values[1])
        self.assertEqual(measurement.user, self.first_user)

        audits = list(
            AuditLog.objects.filter(
                object_type="box",
                metadata__measurement_id=measurement.id,
            ).order_by("created_at", "id")
        )
        self.assertEqual(len(audits), 1)
        creation = audits[0]
        self.assertEqual(creation.action, AuditLog.Action.ENTRY)
        self.assertEqual(creation.user, self.first_user)
        self.assertEqual(creation.metadata["valeurs"]["polypes"], expected_values[0])
        self.assertEqual(creation.metadata["valeurs"]["ephyrules"], expected_values[1])

    def test_direct_service_corrections_serialize_partial_values_and_audit_snapshots(
        self,
    ):
        measurement = measurement_services.create_biological_measurement(
            box_id=self.box.pk,
            organization_ids=[self.organization.pk],
            user=self.first_user,
            data={
                "measured_on": self.measured_on,
                "polyp_count": 10,
                "ephyrae_count": 2,
            },
        )
        original_sequence = measurement.polyp_state_sequence
        entered = threading.Event()
        attempted = threading.Event()
        release = threading.Event()
        original_audit = measurement_services._record_measurement_audit

        def blocking_audit(*, user, **kwargs):
            result = original_audit(user=user, **kwargs)
            if user.pk == self.first_user.pk:
                entered.set()
                if not release.wait(timeout=10):
                    raise TimeoutError("First correction was not released.")
            return result

        def correct(user, values, *, second=False):
            close_old_connections()

            def observe(execute, sql, params, many, context):
                if second and "FOR UPDATE" in sql and "cultures_box" in sql:
                    attempted.set()
                return execute(sql, params, many, context)

            try:
                with connection.execute_wrapper(observe):
                    return measurement_services.correct_biological_measurement(
                        box_id=self.box.pk,
                        measurement_id=measurement.pk,
                        organization_ids=[self.organization.pk],
                        user=user,
                        data=values,
                    ).pk
            finally:
                connections.close_all()

        with (
            patch.object(
                measurement_services, "_record_measurement_audit", blocking_audit
            ),
            ThreadPoolExecutor(max_workers=2) as pool,
        ):
            first = pool.submit(correct, self.first_user, {"polyp_count": 0})
            try:
                self.assertTrue(entered.wait(timeout=10))
                second = pool.submit(
                    correct, self.second_user, {"ephyrae_count": 0}, second=True
                )
                self.assertTrue(attempted.wait(timeout=10))
                self.assertFalse(
                    second.done(), "The second correction must wait for the Box lock."
                )
            finally:
                release.set()
            self.assertEqual(first.result(timeout=15), measurement.pk)
            self.assertEqual(second.result(timeout=15), measurement.pk)

        measurement.refresh_from_db()
        self.box.refresh_from_db()
        self.assertEqual((measurement.polyp_count, measurement.ephyrae_count), (0, 0))
        self.assertEqual(measurement.user, self.second_user)
        self.assertEqual(measurement.polyp_state_sequence, original_sequence)
        self.assertEqual(self.box.polyp_state_revision, original_sequence + 2)
        updates = list(
            AuditLog.objects.filter(action=AuditLog.Action.UPDATE).order_by("pk")
        )
        self.assertEqual(len(updates), 2)
        self.assertEqual(updates[0].metadata["after"], updates[1].metadata["before"])
        self.assertEqual(
            updates[1].metadata["modifications"],
            {"ephyrules": {"avant": 2, "apres": 0}},
        )

    def test_concurrent_first_entries_are_serialized_as_create_then_conflict(self):
        first_response, second_response = self._run_ordered_concurrent_posts(
            first_values=(10, 2),
            second_values=(20, 4),
        )

        self._assert_create_then_conflict(first_response, second_response, (10, 2))

    def test_concurrent_different_dates_in_one_week_create_one_row(self):
        first_response, second_response = self._run_ordered_concurrent_posts(
            first_values=(10, 2),
            second_values=(20, 4),
            first_measured_on=date(2026, 9, 1),
            second_measured_on=date(2026, 9, 2),
        )

        self.assertEqual(first_response.status_code, 201)
        self.assertEqual(second_response.status_code, 409)
        self.assertEqual(second_response.data["code"], "measurement_week_conflict")
        self.assertEqual(BiologicalMeasurement.objects.filter(box=self.box).count(), 1)
        measurement = BiologicalMeasurement.objects.get(box=self.box)
        self.assertEqual(measurement.measured_on, date(2026, 9, 1))
        self.assertEqual(measurement.polyp_count, 10)
        self.assertEqual(
            AuditLog.objects.filter(metadata__measurement_id=measurement.id).count(),
            1,
        )

    def test_concurrent_same_date_conflict_does_not_apply_second_zero_values(self):
        first_response, second_response = self._run_ordered_concurrent_posts(
            first_values=(20, 4),
            second_values=(0, 0),
        )

        self._assert_create_then_conflict(first_response, second_response, (20, 4))
