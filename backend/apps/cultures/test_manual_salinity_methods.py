from datetime import date

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import SalinityMeasurement
from apps.organizations.models import Organization

from .models import ThermalZone


class ManualSalinityMethodTests(TestCase):
    def test_wrong_methods_are_not_allowed_regardless_of_identifiers(self):
        local_org = Organization.objects.create(name="Synthetic salinity institution A")
        foreign_org = Organization.objects.create(
            name="Synthetic salinity institution B"
        )
        local_zone = ThermalZone.objects.create(organization=local_org, name="Local")
        foreign_zone = ThermalZone.objects.create(
            organization=foreign_org, name="Foreign"
        )
        users = get_user_model().objects
        member, admin, dual_admin = [
            users.create_user(username=name, email=f"{name}@example.org")
            for name in ("salinity-member", "salinity-admin", "salinity-dual-admin")
        ]
        superuser = users.create_superuser(
            username="salinity-root", email="salinity-root@example.org"
        )
        for user, organization, role in (
            (member, local_org, OrganizationMembership.Role.LAB_TECHNICIAN),
            (admin, local_org, OrganizationMembership.Role.ADMIN),
            (dual_admin, local_org, OrganizationMembership.Role.ADMIN),
            (dual_admin, foreign_org, OrganizationMembership.Role.ADMIN),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=organization, role=role
            )
        local, foreign = [
            SalinityMeasurement.objects.create(
                thermal_zone=zone,
                measured_on=date(2026, 9, 20),
                salinity_psu=0,
                user=member,
            )
            for zone in (local_zone, foreign_zone)
        ]
        absent_zone_id = foreign_zone.pk + 1000
        absent_measurement_id = foreign.pk + 1000
        self.client.raise_request_exception = False
        for actor in (member, admin, dual_admin, superuser):
            self.client.force_login(actor)
            for route, method, allowed, identifiers in (
                (
                    "api_thermal_zone_manual_salinity",
                    "PATCH",
                    "POST, OPTIONS",
                    [(local_zone.pk,), (foreign_zone.pk,), (absent_zone_id,)],
                ),
                (
                    "api_thermal_zone_salinity_detail",
                    "POST",
                    "PATCH, OPTIONS",
                    [
                        (local_zone.pk, local.pk),
                        (foreign_zone.pk, foreign.pk),
                        (absent_zone_id, absent_measurement_id),
                    ],
                ),
            ):
                with self.subTest(actor=actor.username, method=method):
                    responses = [
                        self.client.generic(
                            method,
                            reverse(route, args=args),
                            HTTP_X_ORGANIZATION_ID=str(local_org.pk),
                        )
                        for args in identifiers
                    ]
                    self.assertEqual(
                        [response.status_code for response in responses], [405] * 3
                    )
                    self.assertEqual(
                        [response["Allow"] for response in responses], [allowed] * 3
                    )
                    self.assertEqual(responses[0].content, responses[1].content)
                    self.assertEqual(responses[0].content, responses[2].content)
        self.assertEqual(SalinityMeasurement.objects.count(), 2)
        self.assertFalse(
            AuditLog.objects.filter(object_type="salinity_measurement").exists()
        )
