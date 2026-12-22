"""Institution temperature thresholds: storage, validation, scope and audit."""

from decimal import Decimal

from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from django.test import TestCase, TransactionTestCase
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.journal_projection import ensure_journal_projections
from apps.audit.models import AuditJournalProjection, AuditLog
from apps.audit.services import impactful_audit_logs, serialize_business_details
from config.migration_test_utils import MigrationExecutor, historical_targets

from .models import Organization
from .temperature_thresholds import (
    TemperatureThresholdsInvalid,
    validate_temperature_thresholds,
)

D = Decimal
URL = reverse("api_institution_settings")
WATCH = "temperature_watch_threshold_c"
OUT = "temperature_out_threshold_c"


class TemperatureThresholdModelTests(TestCase):
    def test_new_institutions_get_the_defaults(self):
        organization = Organization.objects.create(name="Institution")
        organization.refresh_from_db()
        self.assertEqual(organization.temperature_watch_threshold_c, D("0.5"))
        self.assertEqual(organization.temperature_out_threshold_c, D("1.5"))

    def test_database_rejects_non_positive_or_unordered_thresholds(self):
        organization = Organization.objects.create(name="Institution")
        invalid = [
            {WATCH: D("0"), OUT: D("1.5")},
            {WATCH: D("-0.5"), OUT: D("1.5")},
            {WATCH: D("1.5"), OUT: D("1.5")},
            {WATCH: D("2.0"), OUT: D("1.5")},
        ]
        for values in invalid:
            with self.subTest(values=values):
                with self.assertRaises(IntegrityError), transaction.atomic():
                    Organization.objects.filter(pk=organization.pk).update(**values)


class TemperatureThresholdValidationTests(TestCase):
    def assertErrors(self, data, expected):
        with self.assertRaises(TemperatureThresholdsInvalid) as raised:
            validate_temperature_thresholds(data)
        self.assertEqual(raised.exception.errors, expected)

    def test_accepts_numbers_and_strings_with_one_decimal(self):
        cases = [
            ({WATCH: "0.5", OUT: "1.5"}, (D("0.5"), D("1.5"))),
            ({WATCH: 0.5, OUT: 2}, (D("0.5"), D("2.0"))),
            ({WATCH: " 0.10 ", OUT: "99.9"}, (D("0.1"), D("99.9"))),
        ]
        for data, (watch, out) in cases:
            with self.subTest(data=data):
                values = validate_temperature_thresholds(data)
                self.assertEqual(values, {WATCH: watch, OUT: out})
                self.assertEqual(values[WATCH].as_tuple().exponent, -1)

    def test_field_errors_have_stable_codes(self):
        cases = [
            ({}, {WATCH: "required", OUT: "required"}),
            ({WATCH: None, OUT: ""}, {WATCH: "required", OUT: "required"}),
            ({WATCH: "abc", OUT: True}, {WATCH: "invalid", OUT: "invalid"}),
            ({WATCH: "NaN", OUT: "Infinity"}, {WATCH: "invalid", OUT: "invalid"}),
            ({WATCH: [1], OUT: {"a": 1}}, {WATCH: "invalid", OUT: "invalid"}),
            ({WATCH: "0", OUT: "-1"}, {WATCH: "not_positive", OUT: "not_positive"}),
            ({WATCH: "0.0", OUT: 0}, {WATCH: "not_positive", OUT: "not_positive"}),
            ({WATCH: "0.55", OUT: "1.25"}, {WATCH: "too_precise", OUT: "too_precise"}),
            ({WATCH: "0.5", OUT: "100"}, {OUT: "too_large"}),
            ({WATCH: "0.5", OUT: "1e30"}, {OUT: "too_large"}),
        ]
        for data, expected in cases:
            with self.subTest(data=data):
                self.assertErrors(data, expected)

    def test_watch_threshold_must_be_strictly_below_out_threshold(self):
        self.assertErrors({WATCH: "1.5", OUT: "1.5"}, {OUT: "not_above_watch"})
        self.assertErrors({WATCH: "2", OUT: "1.5"}, {OUT: "not_above_watch"})
        # Ordering is only judged once both values are individually valid.
        self.assertErrors({WATCH: "abc", OUT: "0.1"}, {WATCH: "invalid"})

    def test_non_object_payload_is_rejected(self):
        self.assertErrors(["0.5", "1.5"], {WATCH: "required", OUT: "required"})


class InstitutionSettingsAPITests(TestCase):
    def setUp(self):
        self.organization = Organization.objects.create(name="Institution")
        self.other = Organization.objects.create(
            name="Other institution",
            time_zone="Asia/Tokyo",
            temperature_watch_threshold_c=D("0.7"),
            temperature_out_threshold_c=D("2.5"),
        )
        user_model = get_user_model()
        self.admin = self._member("admin", OrganizationMembership.Role.ADMIN)
        self.technician = self._member(
            "technician", OrganizationMembership.Role.LAB_TECHNICIAN
        )
        self.viewer = self._member("viewer", OrganizationMembership.Role.VIEWER)
        self.other_admin = user_model.objects.create_user(
            username="other-admin",
            email="other-admin@example.test",
            first_name="Other",
            last_name="Admin",
        )
        OrganizationMembership.objects.create(
            user=self.other_admin,
            organization=self.other,
            role=OrganizationMembership.Role.ADMIN,
        )
        self.client = APIClient()

    def _member(self, username, role, organization=None):
        user = get_user_model().objects.create_user(
            username=username,
            email=f"{username}@example.test",
            first_name=username.title(),
            last_name="Member",
        )
        OrganizationMembership.objects.create(
            user=user, organization=organization or self.organization, role=role
        )
        return user

    def _request(self, method, user, organization=None, data=None):
        self.client.force_authenticate(user)
        organization = organization or self.organization
        return getattr(self.client, method)(
            URL, data, format="json", HTTP_X_ORGANIZATION_ID=str(organization.pk)
        )

    def test_every_member_reads_the_active_institution_thresholds(self):
        for user, can_edit in (
            (self.admin, True),
            (self.technician, False),
            (self.viewer, False),
        ):
            with self.subTest(user=user.username):
                response = self._request("get", user)
                self.assertEqual(response.status_code, 200, response.data)
                self.assertEqual(
                    response.data,
                    {
                        WATCH: "0.5",
                        OUT: "1.5",
                        "can_edit": can_edit,
                        "time_zone": "Europe/Paris",
                    },
                )
                self.assertIn("no-store", response["Cache-Control"])

    def test_other_institution_is_refused_for_read_and_write(self):
        for method in ("get", "put"):
            with self.subTest(method=method):
                response = self._request(
                    method, self.admin, self.other, {WATCH: "0.1", OUT: "0.2"}
                )
                self.assertEqual(response.status_code, 403)
        self.other.refresh_from_db()
        self.assertEqual(self.other.temperature_watch_threshold_c, D("0.7"))
        self.assertFalse(AuditLog.objects.exists())

    def test_switching_institution_returns_the_selected_time_zone(self):
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.other,
            role=OrganizationMembership.Role.VIEWER,
        )
        response = self._request("get", self.admin, self.other)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["time_zone"], "Asia/Tokyo")
        self.assertFalse(response.data["can_edit"])

    def test_put_refuses_time_zone_even_for_a_responsable(self):
        OrganizationMembership.objects.filter(user=self.admin).update(
            is_responsable=True
        )
        response = self._request(
            "put",
            self.admin,
            data={WATCH: "0.8", OUT: "2.0", "time_zone": "Asia/Tokyo"},
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.data, {"code": "time_zone_locked"})
        self.organization.refresh_from_db()
        self.assertEqual(self.organization.time_zone, "Europe/Paris")
        self.assertEqual(self.organization.temperature_watch_threshold_c, D("0.5"))
        self.assertFalse(AuditLog.objects.exists())

    def test_explicit_institution_context_is_required(self):
        self.client.force_authenticate(self.admin)
        self.assertEqual(self.client.get(URL).status_code, 403)
        response = self.client.put(URL, {WATCH: "0.1", OUT: "0.2"}, format="json")
        self.assertEqual(response.status_code, 403)

    def test_anonymous_access_is_refused(self):
        response = self.client.get(
            URL, HTTP_X_ORGANIZATION_ID=str(self.organization.pk)
        )
        self.assertIn(response.status_code, (401, 403))

    def test_only_admins_write(self):
        for user in (self.technician, self.viewer):
            with self.subTest(user=user.username):
                response = self._request("put", user, data={WATCH: "0.8", OUT: "2.0"})
                self.assertEqual(response.status_code, 403)
        self.organization.refresh_from_db()
        self.assertEqual(self.organization.temperature_watch_threshold_c, D("0.5"))
        self.assertFalse(AuditLog.objects.exists())

    def test_inactive_membership_cannot_read_or_write(self):
        OrganizationMembership.objects.filter(user=self.admin).update(is_active=False)
        for method in ("get", "put"):
            with self.subTest(method=method):
                response = self._request(
                    method, self.admin, data={WATCH: "0.8", OUT: "2.0"}
                )
                self.assertEqual(response.status_code, 403)

    def test_payload_cannot_target_another_institution(self):
        response = self._request(
            "put",
            self.admin,
            data={
                WATCH: "0.8",
                OUT: "2.0",
                "organization": self.other.pk,
                "organization_id": self.other.pk,
            },
        )
        self.assertEqual(response.status_code, 200, response.data)
        self.organization.refresh_from_db()
        self.other.refresh_from_db()
        self.assertEqual(self.organization.temperature_watch_threshold_c, D("0.8"))
        self.assertEqual(self.other.temperature_watch_threshold_c, D("0.7"))

    def test_admin_update_saves_and_audits_old_and_new_values(self):
        response = self._request("put", self.admin, data={WATCH: "0.8", OUT: 2})
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(
            response.data,
            {WATCH: "0.8", OUT: "2.0", "can_edit": True, "time_zone": "Europe/Paris"},
        )
        self.organization.refresh_from_db()
        self.assertEqual(
            (
                self.organization.temperature_watch_threshold_c,
                self.organization.temperature_out_threshold_c,
            ),
            (D("0.8"), D("2.0")),
        )
        log = AuditLog.objects.get()
        self.assertEqual(
            (
                log.organization_id,
                log.user_id,
                log.action,
                log.object_type,
                log.object_id,
                log.description,
            ),
            (
                self.organization.pk,
                self.admin.pk,
                "update",
                "temperature_thresholds",
                "",
                "Institution temperature thresholds updated",
            ),
        )
        self.assertEqual(
            log.metadata,
            {
                "event": "institution_temperature_thresholds_updated",
                "valeurs": {WATCH: "0.8", OUT: "2.0"},
                "modifications": {
                    WATCH: {"avant": "0.5", "apres": "0.8"},
                    OUT: {"avant": "1.5", "apres": "2.0"},
                },
            },
        )

    def test_only_changed_thresholds_are_listed_as_modifications(self):
        self._request("put", self.admin, data={WATCH: "0.5", OUT: "3.0"})
        self.assertEqual(
            AuditLog.objects.get().metadata["modifications"],
            {OUT: {"avant": "1.5", "apres": "3.0"}},
        )

    def test_unchanged_submission_writes_nothing(self):
        response = self._request("put", self.admin, data={WATCH: "0.50", OUT: "1.5"})
        self.assertEqual(response.status_code, 200, response.data)
        self.assertFalse(AuditLog.objects.exists())

    def test_invalid_submission_returns_codes_and_writes_nothing(self):
        response = self._request("put", self.admin, data={WATCH: "1.5", OUT: "0.5"})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(
            response.data,
            {
                "code": "invalid_temperature_thresholds",
                "errors": {OUT: "not_above_watch"},
            },
        )
        self.organization.refresh_from_db()
        self.assertEqual(self.organization.temperature_out_threshold_c, D("1.5"))
        self.assertFalse(AuditLog.objects.exists())

    def test_patch_and_delete_are_not_allowed(self):
        self.client.force_authenticate(self.admin)
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}
        self.assertEqual(
            self.client.patch(
                URL, {WATCH: "0.8"}, format="json", **headers
            ).status_code,
            405,
        )
        self.assertEqual(self.client.delete(URL, **headers).status_code, 405)

    def test_audit_row_is_classified_for_both_journals(self):
        self._request("put", self.admin, data={WATCH: "0.8", OUT: "2.0"})
        log = impactful_audit_logs(organization_id=self.organization.pk).get()
        self.assertEqual(log.business_family, "environment")
        self.assertEqual(
            serialize_business_details(log),
            {
                "type": "environment",
                "values": {WATCH: "0.8", OUT: "2.0"},
                "changes": {
                    WATCH: {"before": "0.5", "after": "0.8"},
                    OUT: {"before": "1.5", "after": "2.0"},
                },
            },
        )
        ensure_journal_projections(organization_id=self.organization.pk)
        projection = AuditJournalProjection.objects.get(audit=log)
        self.assertEqual(
            (
                projection.action_code,
                projection.group_code,
                projection.facts,
                projection.admin_visible,
                projection.personal_visible,
                projection.is_correction,
            ),
            (
                "institution_temperature_thresholds_updated",
                "environment",
                {},
                True,
                True,
                False,
            ),
        )
        self.assertEqual(
            projection.detail_facts,
            {
                WATCH: {"before": "0.5", "after": "0.8"},
                OUT: {"before": "1.5", "after": "2.0"},
            },
        )


class TemperatureThresholdMigrationTests(TransactionTestCase):
    def test_existing_institutions_receive_the_defaults_and_reverse_drops_them(self):
        before = ("organizations", "0002_organization_portable_id")
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        before_targets = historical_targets(
            executor.loader, {"organizations"}, [before]
        )
        try:
            executor.migrate(before_targets)
            old_apps = executor.loader.project_state(before_targets).apps
            OldOrganization = old_apps.get_model("organizations", "Organization")
            existing = OldOrganization.objects.create(name="Existing institution")
            self.assertNotIn(
                WATCH,
                {field.name for field in OldOrganization._meta.get_fields()},
            )

            executor = MigrationExecutor(connection)
            executor.migrate(latest)
            organization = Organization.objects.get(pk=existing.pk)
            self.assertEqual(organization.name, "Existing institution")
            self.assertEqual(organization.temperature_watch_threshold_c, D("0.5"))
            self.assertEqual(organization.temperature_out_threshold_c, D("1.5"))

            # Code deployed before the migration does not know the columns.
            created_by_old_code = OldOrganization.objects.create(
                name="Created by the previous release"
            )
            organization = Organization.objects.get(pk=created_by_old_code.pk)
            self.assertEqual(organization.temperature_watch_threshold_c, D("0.5"))
            self.assertEqual(organization.temperature_out_threshold_c, D("1.5"))

            executor = MigrationExecutor(connection)
            executor.migrate(before_targets)
            with connection.cursor() as cursor:
                columns = {
                    column.name
                    for column in connection.introspection.get_table_description(
                        cursor, Organization._meta.db_table
                    )
                }
            self.assertNotIn(WATCH, columns)
            self.assertNotIn(OUT, columns)
        finally:
            MigrationExecutor(connection).migrate(latest)
