"""Creation defaults and the write-once institution time zone."""

import json
from collections import defaultdict

from django.contrib import admin
from django.contrib.admin.models import ADDITION, LogEntry
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import IntegrityError, connection, transaction
from django.forms import modelform_factory
from django.test import TestCase, TransactionTestCase, override_settings
from django.urls import path, reverse

from apps.cultures.management.commands.import_bdd_csv import Command as ImportCommand
from apps.cultures.management.commands.seed_demo_data import Command as DemoCommand
from config.migration_test_utils import MigrationExecutor, historical_targets

from .models import Organization

urlpatterns = [path("admin/", admin.site.urls)]


class InstitutionTimeZoneTests(TestCase):
    def test_creation_defaults_and_can_store_an_explicit_iana_zone(self):
        default = Organization.objects.create(name="Default institution")
        other = Organization.objects.create(
            name="Other institution", time_zone="Asia/Tokyo"
        )
        other.refresh_from_db()
        self.assertEqual(default.time_zone, "Europe/Paris")
        self.assertEqual(other.time_zone, "Asia/Tokyo")

    def test_invalid_zones_are_rejected_with_a_stable_code(self):
        for value in (
            "",
            None,
            "Mars/Olympus",
            "+09:00",
            "../UTC",
            "localtime",
            "right/UTC",
        ):
            with self.subTest(value=value):
                with self.assertRaises(ValidationError) as error:
                    Organization.objects.create(
                        name="Invalid institution", time_zone=value
                    )
                self.assertEqual(error.exception.code, "invalid_time_zone")
        with self.assertRaises(ValidationError) as error:
            Organization.objects.bulk_create(
                [Organization(name="Invalid", time_zone="Invalid")]
            )
        self.assertEqual(error.exception.code, "invalid_time_zone")
        self.assertFalse(Organization.objects.exists())

    def test_model_and_queryset_cannot_change_existing_time_zone(self):
        organization = Organization.objects.create(
            name="Institution", time_zone="Asia/Tokyo"
        )
        organization.time_zone = "Europe/Paris"
        for write in (
            organization.save,
            lambda: organization.save(update_fields=["time_zone"]),
            lambda: Organization.objects.filter(pk=organization.pk).update(
                time_zone="Europe/Paris"
            ),
            lambda: Organization.objects.bulk_update([organization], ["time_zone"]),
            lambda: Organization.objects.bulk_create(
                [Organization(name=organization.name)],
                update_conflicts=True,
                update_fields=["time_zone"],
                unique_fields=["name"],
            ),
        ):
            with self.subTest(write=write), self.assertRaises(ValidationError) as error:
                write()
            self.assertEqual(error.exception.code, "time_zone_locked")
        with self.assertRaises(IntegrityError), transaction.atomic():
            Organization(pk=organization.pk, name="Replacement").save()
        organization.refresh_from_db()
        self.assertEqual(organization.time_zone, "Asia/Tokyo")

    def test_generic_model_form_cannot_change_the_zone(self):
        organization = Organization.objects.create(
            name="Institution", time_zone="Asia/Tokyo"
        )
        form_class = modelform_factory(Organization, fields=["name"])
        form = form_class(
            {"name": "Renamed", "time_zone": "Europe/Paris"}, instance=organization
        )
        self.assertTrue(form.is_valid(), form.errors)
        form.save()
        organization.refresh_from_db()
        self.assertEqual(
            (organization.name, organization.time_zone), ("Renamed", "Asia/Tokyo")
        )
        self.assertNotIn(
            "time_zone", modelform_factory(Organization, fields="__all__").base_fields
        )

    @override_settings(ROOT_URLCONF=__name__)
    def test_admin_defaults_on_add_and_ignores_a_forged_change(self):
        self.client.force_login(
            get_user_model().objects.create_superuser(
                username="platform",
                email="platform@example.test",
            )
        )
        data = {
            "name": "Admin institution",
            "is_active": "on",
            "temperature_watch_threshold_c": "0.5",
            "temperature_out_threshold_c": "1.5",
            "time_zone": "Asia/Tokyo",
        }
        response = self.client.post(
            reverse("admin:organizations_organization_add"), data
        )
        self.assertEqual(response.status_code, 302)
        organization = Organization.objects.get(name=data["name"])
        self.assertEqual(organization.time_zone, "Europe/Paris")
        entry = LogEntry.objects.get(
            action_flag=ADDITION, object_id=str(organization.pk)
        )
        self.assertEqual(
            json.loads(entry.change_message)[0]["added"]["time_zone"], "Europe/Paris"
        )

        url = reverse("admin:organizations_organization_change", args=[organization.pk])
        response = self.client.get(url)
        self.assertNotIn("time_zone", response.context["adminform"].form.fields)
        self.assertContains(response, "Europe/Paris")
        response = self.client.post(url, {**data, "name": "Admin renamed"})
        self.assertEqual(response.status_code, 302)
        organization.refresh_from_db()
        self.assertEqual(
            (organization.name, organization.time_zone),
            ("Admin renamed", "Europe/Paris"),
        )

    def test_import_and_demo_creation_use_default_and_reuse_keeps_stored_zone(self):
        existing = Organization.objects.create(
            name="Existing demo", slug="partner-aquarium-demo", time_zone="Asia/Tokyo"
        )
        default_demo, reused_demo = DemoCommand()._create_organizations()
        self.assertEqual(default_demo.time_zone, "Europe/Paris")
        self.assertEqual(
            (reused_demo.pk, reused_demo.time_zone), (existing.pk, "Asia/Tokyo")
        )
        command = ImportCommand()
        command.counts = defaultdict(int)
        self.assertEqual(
            command._get_organization("Imported").time_zone, "Europe/Paris"
        )
        self.assertEqual(
            command._get_organization(reused_demo.name).time_zone, "Asia/Tokyo"
        )


class InstitutionTimeZoneMigrationTests(TransactionTestCase):
    def test_forward_backfills_and_allows_old_code_to_insert_then_reverses(self):
        before = ("organizations", "0003_organization_temperature_thresholds")
        executor = MigrationExecutor(connection)
        latest = executor.loader.graph.leaf_nodes()
        before_targets = historical_targets(
            executor.loader, {"organizations"}, [before]
        )
        try:
            executor.migrate(before_targets)
            old = executor.loader.project_state(before_targets).apps.get_model(
                "organizations", "Organization"
            )
            existing = old.objects.create(name="Legacy institution")

            MigrationExecutor(connection).migrate(latest)
            inserted = old.objects.create(name="Created by the previous release")
            for previous in (existing, inserted):
                org = Organization.objects.get(pk=previous.pk)
                self.assertEqual(
                    (org.name, org.time_zone), (previous.name, "Europe/Paris")
                )
            with self.assertRaises(IntegrityError), transaction.atomic():
                with connection.cursor() as cursor:
                    cursor.execute(
                        "UPDATE organizations_organization SET time_zone = NULL WHERE id = %s",
                        [existing.pk],
                    )

            MigrationExecutor(connection).migrate(before_targets)
            with connection.cursor() as cursor:
                columns = connection.introspection.get_table_description(
                    cursor, Organization._meta.db_table
                )
            self.assertNotIn("time_zone", {column.name for column in columns})
            self.assertEqual(old.objects.get(pk=existing.pk).name, existing.name)
        finally:
            MigrationExecutor(connection).migrate(latest)
