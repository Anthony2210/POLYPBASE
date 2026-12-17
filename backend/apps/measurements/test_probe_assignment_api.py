from datetime import datetime, time, timedelta
from decimal import Decimal
from threading import Barrier, Thread
from unittest import skipUnless
from zoneinfo import ZoneInfo

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import close_old_connections, connection
from django.test import TestCase, TransactionTestCase
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.models import ThermalZone
from apps.measurements.models import (
    DailyTemperature,
    Probe,
    ProbeLocationAssignment,
    ProbeTemperatureBucket,
    TemperatureMeasurement,
)
from apps.organizations.models import Organization


class ProbeAssignmentAPITests(TestCase):
    @classmethod
    def setUpTestData(cls):
        User = get_user_model()
        cls.organization = Organization.objects.create(name="Assignment API lab")
        cls.other_organization = Organization.objects.create(
            name="Other assignment lab"
        )
        cls.admin = User.objects.create_user(
            username="assignment-admin", email="assignment-admin@example.org"
        )
        cls.technician = User.objects.create_user(
            username="assignment-tech", email="assignment-tech@example.org"
        )
        cls.reader = User.objects.create_user(
            username="assignment-reader", email="assignment-reader@example.org"
        )
        cls.other_admin = User.objects.create_user(
            username="assignment-other-admin",
            email="assignment-other-admin@example.org",
        )
        for user, org, role in (
            (cls.admin, cls.organization, "admin"),
            (cls.technician, cls.organization, "lab_technician"),
            (cls.reader, cls.organization, "viewer"),
            (cls.other_admin, cls.other_organization, "admin"),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=org, role=role
            )
        cls.zone = ThermalZone.objects.create(
            organization=cls.organization, name="Tank A"
        )
        cls.other_zone = ThermalZone.objects.create(
            organization=cls.organization, name="Tank B"
        )
        cls.foreign_zone = ThermalZone.objects.create(
            organization=cls.other_organization, name="Foreign tank"
        )
        cls.probe = Probe.objects.create(
            organization=cls.organization,
            thermal_zone=cls.zone,
            code="T-0412",
            location="Rack 3",
        )
        cls.foreign_probe = Probe.objects.create(
            organization=cls.other_organization,
            thermal_zone=cls.foreign_zone,
            code="T-FOREIGN",
        )

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.organization.pk)

    def test_only_admin_can_write_and_read_scope_is_institutional(self):
        assignments_url = f"/api/thermal-zones/{self.zone.pk}/probe-assignments/"
        candidates_url = f"/api/thermal-zones/{self.zone.pk}/probe-candidates/"
        for user in (self.technician, self.reader, self.other_admin):
            self.client.force_authenticate(user)
            response = self.client.post(
                assignments_url, {"probe_id": self.probe.pk}, format="json"
            )
            self.assertIn(response.status_code, (403, 404))
        self.client.force_authenticate(self.admin)
        for url in (assignments_url, candidates_url):
            self.assertEqual(self.client.get(url).status_code, 200)
        self.assertEqual(
            self.client.post(
                f"/api/thermal-zones/{self.zone.pk}/probe-assignments/",
                {"probe_id": self.foreign_probe.pk},
                format="json",
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.get(
                f"/api/thermal-zones/{self.foreign_zone.pk}/probe-assignments/"
            ).status_code,
            404,
        )

    def test_first_assignment_uses_location_evidence_fills_raw_and_buckets_and_audits(
        self,
    ):
        # Anchor the reference to a fixed local hour so the derived days never
        # depend on the wall-clock time the suite happens to run at.
        local_zone = ZoneInfo(settings.TIME_ZONE)
        start = datetime.combine(
            timezone.now().astimezone(local_zone).date() - timedelta(days=3),
            time(hour=12),
            tzinfo=local_zone,
        )
        history_start = datetime.combine(
            start.date(), datetime.min.time(), tzinfo=local_zone
        )
        DailyTemperature.objects.create(
            thermal_zone=self.zone,
            date=start.date(),
            average_temperature_c=Decimal("8.00"),
            computed_from_probes=False,
        )
        TemperatureMeasurement.objects.create(
            probe=self.probe,
            measured_at=start + timedelta(days=1, hours=2),
            temperature_c=Decimal("12.00"),
        )
        source_assignment = ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.other_zone,
            valid_from=start - timedelta(days=1),
        )
        sibling_assignment = ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=ThermalZone.objects.create(
                organization=self.organization, name="Tank C"
            ),
            valid_from=start - timedelta(days=1),
        )
        bucket_start = start + timedelta(days=2)
        for period_start, assignment in (
            (bucket_start, None),
            (bucket_start + timedelta(hours=1), source_assignment),
            (bucket_start + timedelta(hours=1), sibling_assignment),
            (history_start - timedelta(minutes=5), source_assignment),
        ):
            ProbeTemperatureBucket.objects.create(
                probe=self.probe,
                location_assignment=assignment,
                period_start=period_start,
                period_minutes=15,
                last_measured_at=period_start + timedelta(minutes=14),
                last_temperature_c=Decimal("14.00"),
                min_temperature_c=Decimal("13.00"),
                average_temperature_c=Decimal("14.00"),
                max_temperature_c=Decimal("15.00"),
                measurement_count=2,
                temperature_sum_c=Decimal("28.00"),
            )
        response = self.client.post(
            f"/api/thermal-zones/{self.zone.pk}/probe-assignments/",
            {"probe_id": self.probe.pk},
            format="json",
        )
        self.assertEqual(response.status_code, 201, response.content)
        assignment = ProbeLocationAssignment.objects.get(pk=response.data["id"])
        self.assertEqual(
            assignment.valid_from,
            datetime.combine(start.date(), datetime.min.time(), tzinfo=local_zone),
        )
        self.assertEqual(
            ProbeTemperatureBucket.objects.filter(
                probe=self.probe,
                location_assignment=assignment,
                period_start=bucket_start + timedelta(hours=1),
            ).count(),
            1,
        )
        self.assertTrue(
            ProbeTemperatureBucket.objects.filter(
                probe=self.probe,
                location_assignment=assignment,
                period_start=bucket_start + timedelta(hours=1),
            ).exists()
        )
        self.assertFalse(
            ProbeTemperatureBucket.objects.filter(
                probe=self.probe,
                location_assignment=assignment,
                period_start=history_start - timedelta(minutes=5),
            ).exists()
        )
        raw_day = DailyTemperature.objects.get(
            thermal_zone=self.zone, date=(start + timedelta(days=1)).date()
        )
        self.assertEqual(raw_day.average_temperature_c, Decimal("12.00"))
        self.assertEqual(raw_day.measurement_count, 1)
        bucket_day = DailyTemperature.objects.get(
            thermal_zone=self.zone, date=bucket_start.date()
        )
        self.assertTrue(bucket_day.computed_from_probes)
        self.assertEqual(bucket_day.measurement_count, 4)
        self.assertEqual(bucket_day.average_temperature_c, Decimal("14.00"))
        self.assertTrue(
            AuditLog.objects.filter(
                metadata__event="probe_location_assignment_created"
            ).exists()
        )

    def test_dates_are_server_owned_and_overlap_is_a_clear_error(self):
        bad = self.client.post(
            f"/api/thermal-zones/{self.zone.pk}/probe-assignments/",
            {"probe_id": self.probe.pk, "valid_from": timezone.now().isoformat()},
            format="json",
        )
        self.assertEqual(bad.status_code, 400)
        start = timezone.now() - timedelta(minutes=5)
        assignment = ProbeLocationAssignment.objects.create(
            probe=self.probe, thermal_zone=self.zone, valid_from=start
        )
        duplicate = self.client.post(
            f"/api/thermal-zones/{self.zone.pk}/probe-assignments/",
            {"probe_id": self.probe.pk},
            format="json",
        )
        self.assertEqual(duplicate.status_code, 400)
        self.assertIn("already assigned", str(duplicate.data).lower())
        ended = self.client.post(
            f"/api/probe-assignments/{assignment.pk}/end/", {}, format="json"
        )
        self.assertEqual(ended.status_code, 200, ended.content)
        self.assertTrue(
            AuditLog.objects.filter(
                metadata__event="probe_location_assignment_ended"
            ).exists()
        )

    def test_probe_facts_include_current_other_locations_and_zero_readings(self):
        now = timezone.now()
        assignment = ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.zone,
            valid_from=now - timedelta(hours=1),
        )
        ProbeLocationAssignment.objects.create(
            probe=self.probe,
            thermal_zone=self.other_zone,
            valid_from=now - timedelta(hours=1),
        )
        TemperatureMeasurement.objects.create(
            probe=self.probe, measured_at=now, temperature_c=Decimal("0")
        )
        response = self.client.get(
            f"/api/thermal-zones/{self.zone.pk}/probe-assignments/"
        )
        self.assertEqual(response.status_code, 200)
        probe = response.data["probes"][0]
        self.assertEqual(probe["code"], "T-0412")
        self.assertEqual(probe["physical_location"], "Rack 3")
        self.assertEqual(probe["assignment_id"], assignment.pk)
        self.assertEqual(probe["valid_from"], assignment.valid_from)
        self.assertIsNone(probe["valid_to"])
        self.assertEqual(
            probe["placed_in"], {"id": self.zone.pk, "name": self.zone.name}
        )
        last_reading_at = probe["last_reading_at"]
        # The API returns an offset-aware timestamp, never a naive one, so the
        # client can localize it (PostgreSQL emits the offset in JSON).
        self.assertRegex(last_reading_at, r"(?:Z|[+-]\d{2}:\d{2})$")
        self.assertIsNotNone(datetime.fromisoformat(last_reading_at).utcoffset())
        self.assertEqual(datetime.fromisoformat(last_reading_at), now)
        self.assertEqual(Decimal(probe["last_temperature_c"]), Decimal("0"))
        self.assertEqual(
            probe["locations"], [{"id": self.other_zone.pk, "name": "Tank B"}]
        )

    def test_sheet_reads_keep_a_fixed_query_count_and_respect_institution(self):
        now = timezone.now()
        detail_url = f"/api/thermal-zones/{self.zone.pk}/?include_thermal_monitoring=1"
        assignments_url = f"/api/thermal-zones/{self.zone.pk}/probe-assignments/"
        self.zone.target_temperature_c = 0
        self.zone.save(update_fields=["target_temperature_c"])
        for probe in (self.probe, self.foreign_probe):
            ProbeLocationAssignment.objects.create(
                probe=probe, thermal_zone=self.zone, valid_from=now - timedelta(hours=1)
            )
            TemperatureMeasurement.objects.create(
                probe=probe,
                measured_at=now,
                temperature_c=0 if probe == self.probe else 20,
            )
        self.client.force_authenticate(self.reader)
        with CaptureQueriesContext(connection) as detail_queries:
            detail = self.client.get(detail_url)
        with CaptureQueriesContext(connection) as assignment_queries:
            assignments = self.client.get(assignments_url)
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail["Cache-Control"], "no-store")
        self.assertEqual(
            detail.data["thermal_monitoring"],
            {
                "zone_id": self.zone.pk,
                "mean_temperature_c": 0,
                "target_temperature_c": "0.0",
                "rounded_deviation_c": "0.0",
                "deviation_level": "normal",
            },
        )
        self.assertEqual(
            [probe["id"] for probe in assignments.data["probes"]], [self.probe.pk]
        )

        for index in range(3):
            probe = Probe.objects.create(
                organization=self.organization,
                code=f"QA-{index}",
                thermal_zone=self.foreign_zone,
            )
            ProbeLocationAssignment.objects.create(
                probe=probe, thermal_zone=self.zone, valid_from=now - timedelta(hours=1)
            )
        with self.assertNumQueries(len(detail_queries)):
            self.assertEqual(self.client.get(detail_url).status_code, 200)
        with self.assertNumQueries(len(assignment_queries)):
            assignments = self.client.get(assignments_url)
        self.assertEqual(len(assignments.data["probes"]), 4)
        self.assertIsNone(assignments.data["probes"][0]["placed_in"])
        self.assertEqual(
            self.client.get(
                f"/api/thermal-zones/{self.foreign_zone.pk}/?include_thermal_monitoring=1"
            ).status_code,
            404,
        )


@skipUnless(
    connection.vendor == "postgresql", "Row-lock concurrency requires PostgreSQL"
)
class ProbeAssignmentWriteConcurrencyTests(TransactionTestCase):
    reset_sequences = True

    def test_concurrent_same_pair_add_has_one_winner_and_no_integrity_error(self):
        organization = Organization.objects.create(name="Concurrent assignment lab")
        zone = ThermalZone.objects.create(
            organization=organization, name="Concurrent tank"
        )
        User = get_user_model()
        actor = User.objects.create_user(
            username="concurrent-assignment-admin",
            email="concurrent-assignment-admin@example.org",
        )
        OrganizationMembership.objects.create(
            user=actor, organization=organization, role="admin"
        )
        probe = Probe.objects.create(
            organization=organization, thermal_zone=zone, code="T-CONCURRENT"
        )
        # A reliable creation-time fallback for the first assignment.
        DailyTemperature.objects.create(
            thermal_zone=zone,
            date=timezone.localdate() - timedelta(days=1),
            average_temperature_c=Decimal("10.00"),
            computed_from_probes=False,
        )
        barrier = Barrier(2)
        results = []

        def add():
            close_old_connections()
            try:
                from .probe_assignments import (
                    ProbeAssignmentError,
                    add_probe_assignment,
                )

                barrier.wait(timeout=10)
                add_probe_assignment(
                    organization_id=organization.pk,
                    probe_id=probe.pk,
                    zone_id=zone.pk,
                    actor=actor,
                )
                results.append("created")
            except ProbeAssignmentError:
                results.append("refused")
            finally:
                close_old_connections()

        workers = [Thread(target=add) for _ in range(2)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=20)
        self.assertFalse(any(worker.is_alive() for worker in workers))
        self.assertCountEqual(results, ["created", "refused"])
        self.assertEqual(
            ProbeLocationAssignment.objects.filter(
                probe=probe, thermal_zone=zone
            ).count(),
            1,
        )
