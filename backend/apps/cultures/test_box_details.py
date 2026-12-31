"""Admin edit of a Box's notes, volume and entry date."""

from datetime import date, datetime, timedelta, timezone as dt_timezone
from decimal import Decimal
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.audit.services import serialize_business_details
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, ThermalZone

Role = OrganizationMembership.Role
EVENT = "box_details_updated"


class BoxDetailsTestBase(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.org = Organization.objects.create(name="Details laboratory")
        self.other_org = Organization.objects.create(name="Other details laboratory")
        self.admin = users.create_user(
            username="details_admin",
            email="details_admin@example.org",
            first_name="Ada",
            last_name="Admin",
        )
        self.technician = users.create_user(
            username="details_tech", email="details_tech@example.org"
        )
        self.viewer = users.create_user(
            username="details_viewer", email="details_viewer@example.org"
        )
        self.other_admin = users.create_user(
            username="details_other", email="details_other@example.org"
        )
        self.inactive_admin = users.create_user(
            username="details_former", email="details_former@example.org"
        )
        for user, org, role, active in (
            (self.admin, self.org, Role.ADMIN, True),
            (self.technician, self.org, Role.LAB_TECHNICIAN, True),
            (self.viewer, self.org, Role.VIEWER, True),
            (self.other_admin, self.other_org, Role.ADMIN, True),
            (self.inactive_admin, self.org, Role.ADMIN, False),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=org, role=role, is_active=active
            )
        self.zone = ThermalZone.objects.create(organization=self.org, name="Zone D")
        species = Species.objects.create(
            scientific_name="Aurelia details", genus_species_code="ADT"
        )
        self.strain = Strain.objects.create(
            species=species, organization=self.org, code="ADT-QA-1"
        )
        self.box = self.make_box(
            "ADT-QA-1.001",
            notes="Initial notes",
            volume_liters=Decimal("2.50"),
            entered_on=date(2026, 3, 2),
        )

    def make_box(self, code, **fields):
        fields.setdefault("thermal_zone", self.zone)
        return Box.objects.create(
            organization=self.org,
            strain=self.strain,
            global_code=code,
            box_number=code.rsplit(".", 1)[1],
            **fields,
        )

    def measure(self, measured_on, *, box=None):
        return BiologicalMeasurement.objects.create(
            box=box or self.box,
            measured_on=measured_on,
            polyp_count=0,
            ephyrae_count=0,
        )

    def patch(self, user, body, *, box=None, org=None):
        self.client.force_login(user)
        return self.client.patch(
            reverse("api_box_details", args=[(box or self.box).pk]),
            data=body,
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str((org or self.org).pk),
        )

    def audits(self):
        return AuditLog.objects.filter(metadata__event=EVENT)


class BoxDetailsPermissionTests(BoxDetailsTestBase):
    body = {"notes": "Changed", "expected": {"notes": "Initial notes"}}

    def assert_unchanged(self):
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Initial notes")
        self.assertFalse(self.audits().exists())

    def test_admin_edits_and_gets_the_box_detail(self):
        response = self.patch(self.admin, self.body)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["notes"], "Changed")
        self.assertIs(response.json()["can_edit_details"], True)
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Changed")

    def test_technician_viewer_and_inactive_admin_are_refused(self):
        for user, status in (
            (self.technician, 403),
            (self.viewer, 403),
            # A deactivated membership grants no access to the institution.
            (self.inactive_admin, 403),
        ):
            with self.subTest(user=user.username):
                self.assertEqual(self.patch(user, self.body).status_code, status)
        self.assert_unchanged()

    def test_anonymous_is_refused(self):
        response = self.client.patch(
            reverse("api_box_details", args=[self.box.pk]),
            data=self.body,
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertIn(response.status_code, (401, 403))
        self.assert_unchanged()

    def test_other_institution_box_is_not_found(self):
        # Admin of another institution, acting in that institution.
        response = self.patch(self.other_admin, self.body, org=self.other_org)
        self.assertEqual(response.status_code, 404)
        # And the other institution's header is refused for a non-member.
        response = self.patch(self.admin, self.body, org=self.other_org)
        self.assertEqual(response.status_code, 403)
        self.assert_unchanged()

    def test_merged_box_is_not_found(self):
        survivor = self.make_box("ADT-QA-1.002")
        merged = self.make_box("ADT-QA-1.003", notes="Old")
        Box.objects.filter(pk=merged.pk).update(
            merged_into=survivor, status=Box.Status.INACTIVE, thermal_zone=None
        )
        response = self.patch(
            self.admin, {"notes": "x", "expected": {"notes": "Old"}}, box=merged
        )
        self.assertEqual(response.status_code, 404)
        self.assertFalse(self.audits().exists())

    def test_inactive_and_pending_boxes_can_be_edited(self):
        # Like the planned weekday, the edit does not depend on the status.
        for code, box_status in (
            ("ADT-QA-1.004", Box.Status.INACTIVE),
            ("ADT-QA-1.005", Box.Status.PENDING_REVIEW),
        ):
            with self.subTest(status=box_status):
                box = self.make_box(code, status=box_status, thermal_zone=None)
                response = self.patch(
                    self.admin,
                    {"notes": "Edited", "expected": {"notes": ""}},
                    box=box,
                )
                self.assertEqual(response.status_code, 200, response.content)


class BoxDetailsCapabilityTests(BoxDetailsTestBase):
    def detail(self, user, org=None):
        self.client.force_login(user)
        response = self.client.get(
            reverse("api_box_detail", args=[self.box.pk]),
            HTTP_X_ORGANIZATION_ID=str((org or self.org).pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def test_only_active_admins_of_the_institution_can_edit(self):
        self.assertIs(self.detail(self.admin)["can_edit_details"], True)
        self.assertIs(self.detail(self.technician)["can_edit_details"], False)
        self.assertIs(self.detail(self.viewer)["can_edit_details"], False)

    def test_superuser_follows_the_other_admin_box_actions(self):
        # user_can_administer_organization admits a superuser without membership.
        superuser = get_user_model().objects.create_superuser(
            username="details_root", email="details_root@example.org"
        )
        self.assertIs(self.detail(superuser)["can_edit_details"], True)
        self.client.force_login(superuser)
        response = self.client.patch(
            reverse("api_box_details", args=[self.box.pk]),
            data={"notes": "Root", "expected": {"notes": "Initial notes"}},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)

    def assert_detail_queries(self, count):
        # Log in and warm the session outside the budget: only the detail
        # request is counted, as in the overview history budget.
        self.detail(self.admin)  # Also initializes preferences.
        url = reverse("api_box_detail", args=[self.box.pk])
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}
        with self.assertNumQueries(count):
            response = self.client.get(url, **headers)
        self.assertEqual(response.status_code, 200, response.content)

    # Without the two capabilities the detail costs 28 queries on an active box
    # and 27 on an inactive one. For an admin, can_edit_entered_on adds one
    # read of the box's transplant allocation.

    def test_capability_shares_the_role_read_on_an_active_box(self):
        # can_create_measurement already reads the active membership role, and
        # can_edit_details reuses it.
        self.assert_detail_queries(29)

    def test_capability_costs_one_role_read_on_an_inactive_box(self):
        # can_create_measurement returns before reading the role of an inactive
        # box, so can_edit_details adds that one membership read.
        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.INACTIVE, thermal_zone=None
        )
        self.assert_detail_queries(29)

    def test_non_admins_do_not_read_the_transplant_allocation(self):
        self.client.force_login(self.technician)
        url = reverse("api_box_detail", args=[self.box.pk])
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}
        self.client.get(url, **headers)
        with self.assertNumQueries(28):
            response = self.client.get(url, **headers)
        self.assertIs(response.json()["can_edit_entered_on"], False)

    def test_past_movement_insertion_follows_the_insertion_admin_rule(self):
        # The box page offers a past movement only where the POST accepts it.
        self.assertIs(self.detail(self.admin)["can_insert_movement"], True)
        self.assertIs(self.detail(self.technician)["can_insert_movement"], False)
        self.assertIs(self.detail(self.viewer)["can_insert_movement"], False)
        superuser = get_user_model().objects.create_superuser(
            username="insert_root", email="insert_root@example.org"
        )
        self.assertIs(self.detail(superuser)["can_insert_movement"], True)
        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.INACTIVE, thermal_zone=None
        )
        # An inactive box keeps it: the server may insert into its last period.
        self.assertIs(self.detail(self.admin)["can_insert_movement"], True)
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.TRANSFERRED)
        self.assertIs(self.detail(self.admin)["can_insert_movement"], False)

    def test_detail_exposes_empty_and_zero_volume_distinctly(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=None)
        self.assertIsNone(self.detail(self.admin)["volume_liters"])
        Box.objects.filter(pk=self.box.pk).update(volume_liters=Decimal("0"))
        self.assertEqual(self.detail(self.admin)["volume_liters"], "0.00")


class BoxDetailsValidationTests(BoxDetailsTestBase):
    def assert_refused(self, body, status=400):
        response = self.patch(self.admin, body)
        self.assertEqual(response.status_code, status, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Initial notes")
        self.assertEqual(self.box.volume_liters, Decimal("2.50"))
        self.assertEqual(self.box.entered_on, date(2026, 3, 2))
        self.assertFalse(self.audits().exists())
        return response.json()

    def test_unknown_fields_are_refused(self):
        for body in (
            {
                "status": "inactive",
                "notes": "x",
                "expected": {"notes": "Initial notes"},
            },
            {"notes": "x", "expected": {"notes": "Initial notes", "strain": 1}},
            {"planned_weekday": 3, "expected": {}},
        ):
            with self.subTest(body=body):
                self.assert_refused(body)

    def test_each_edited_field_needs_exactly_its_expected_value(self):
        payload = self.assert_refused({"notes": "x", "expected": {}})
        self.assertIn("notes", payload["expected"])
        payload = self.assert_refused(
            {
                "notes": "x",
                "expected": {"notes": "Initial notes", "volume_liters": None},
            }
        )
        self.assertIn("volume_liters", payload["expected"])
        self.assert_refused({"notes": "x"})
        self.assert_refused({"expected": {}})
        self.assert_refused({})
        self.assert_refused([])

    def test_invalid_values_are_refused(self):
        for field, value, previous in (
            ("volume_liters", "1000", "2.50"),
            ("volume_liters", "1.234", "2.50"),
            ("volume_liters", "abc", "2.50"),
            ("volume_liters", True, "2.50"),
            ("entered_on", None, "2026-03-02"),
            ("entered_on", "not a date", "2026-03-02"),
            ("notes", None, "Initial notes"),
        ):
            with self.subTest(field=field, value=value):
                self.assert_refused({field: value, "expected": {field: previous}})

    def test_future_entry_date_is_refused_with_its_stable_code(self):
        tomorrow = timezone.localdate() + timedelta(days=1)
        payload = self.assert_refused(
            {
                "entered_on": tomorrow.isoformat(),
                "expected": {"entered_on": "2026-03-02"},
            }
        )
        self.assertEqual(payload["code"], "box_entered_on_in_future")
        self.assertIn("entered_on", payload)

    def test_entry_date_today_is_accepted(self):
        today = timezone.localdate()
        response = self.patch(
            self.admin,
            {"entered_on": today.isoformat(), "expected": {"entered_on": "2026-03-02"}},
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.entered_on, today)

    def test_today_uses_the_paris_laboratory_date(self):
        # 23:30 UTC on 1 April is already 2 April in Paris (UTC+2).
        late_utc = datetime(2026, 4, 1, 23, 30, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=late_utc):
            accepted = self.patch(
                self.admin,
                {"entered_on": "2026-04-02", "expected": {"entered_on": "2026-03-02"}},
            )
            self.assertEqual(accepted.status_code, 200, accepted.content)
            refused = self.patch(
                self.admin,
                {"entered_on": "2026-04-03", "expected": {"entered_on": "2026-04-02"}},
            )
            self.assertEqual(refused.status_code, 400, refused.content)
            self.assertEqual(refused.json()["code"], "box_entered_on_in_future")

    def test_entry_date_after_the_first_measurement_is_refused(self):
        self.measure(date(2026, 3, 9))
        self.measure(date(2026, 3, 20))
        payload = self.assert_refused(
            {"entered_on": "2026-03-10", "expected": {"entered_on": "2026-03-02"}}
        )
        self.assertEqual(payload["code"], "box_entered_on_after_first_measurement")
        self.assertEqual(payload["first_measurement_on"], "2026-03-09")

    def test_duplicate_measurements_also_bound_the_entry_date(self):
        canonical = self.measure(date(2026, 3, 11))
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 3, 9),
            polyp_count=1,
            ephyrae_count=0,
            duplicate_of=canonical,
        )
        payload = self.assert_refused(
            {"entered_on": "2026-03-10", "expected": {"entered_on": "2026-03-02"}}
        )
        self.assertEqual(payload["first_measurement_on"], "2026-03-09")

    def test_entry_date_on_or_before_the_first_measurement_is_accepted(self):
        self.measure(date(2026, 3, 9))
        for value, previous in (
            ("2026-03-09", "2026-03-02"),
            ("2026-01-05", "2026-03-09"),
        ):
            with self.subTest(value=value):
                response = self.patch(
                    self.admin,
                    {"entered_on": value, "expected": {"entered_on": previous}},
                )
                self.assertEqual(response.status_code, 200, response.content)

    def test_unknown_entry_date_can_be_recorded(self):
        box = self.make_box("ADT-QA-1.006")
        response = self.patch(
            self.admin,
            {"entered_on": "2026-02-01", "expected": {"entered_on": None}},
            box=box,
        )
        self.assertEqual(response.status_code, 200, response.content)
        audit = self.audits().get()
        self.assertEqual(
            audit.metadata["modifications"],
            {"date_entree": {"avant": None, "apres": "2026-02-01"}},
        )

    def test_unchanged_entry_date_is_not_checked_against_legacy_records(self):
        # A legacy inconsistency does not block editing another field.
        self.measure(date(2026, 2, 1))
        response = self.patch(
            self.admin,
            {
                "notes": "Only notes",
                "entered_on": "2026-03-02",
                "expected": {"notes": "Initial notes", "entered_on": "2026-03-02"},
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        audit = self.audits().get()
        self.assertEqual(set(audit.metadata["modifications"]), {"note"})


class BoxDetailsVolumeTests(BoxDetailsTestBase):
    def set_volume(self, value, previous):
        return self.patch(
            self.admin,
            {"volume_liters": value, "expected": {"volume_liters": previous}},
        )

    def test_empty_volume_is_unknown_and_never_zero(self):
        for empty in (None, ""):
            with self.subTest(empty=empty):
                Box.objects.filter(pk=self.box.pk).update(volume_liters=Decimal("2.50"))
                AuditLog.objects.filter(metadata__event=EVENT).delete()
                response = self.set_volume(empty, "2.50")
                self.assertEqual(response.status_code, 200, response.content)
                self.assertIsNone(response.json()["volume_liters"])
                self.box.refresh_from_db()
                self.assertIsNone(self.box.volume_liters)
                self.assertEqual(
                    self.audits().get().metadata["modifications"],
                    {"volume_litres": {"avant": "2.50", "apres": None}},
                )

    def test_zero_is_a_real_volume_distinct_from_empty(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=None)
        response = self.set_volume("0", None)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["volume_liters"], "0.00")
        self.box.refresh_from_db()
        self.assertEqual(self.box.volume_liters, Decimal("0.00"))
        first = self.audits().get()
        self.assertEqual(
            first.metadata["modifications"],
            {"volume_litres": {"avant": None, "apres": "0.00"}},
        )
        # And back to unknown: 0 -> empty is a real change too.
        response = self.set_volume(None, "0.00")
        self.assertEqual(response.status_code, 200, response.content)
        last = self.audits().exclude(pk=first.pk).get()
        self.assertEqual(
            last.metadata["modifications"],
            {"volume_litres": {"avant": "0.00", "apres": None}},
        )

    def test_negative_zero_is_stored_and_expected_as_zero(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=Decimal("0"))
        response = self.set_volume("-0", "-0.00")
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(self.audits().exists())

    def test_equal_decimals_are_not_a_conflict(self):
        response = self.set_volume("3", "2.5")
        self.assertEqual(response.status_code, 200, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.volume_liters, Decimal("3.00"))


class BoxDetailsWriteTests(BoxDetailsTestBase):
    def test_partial_update_writes_one_audit_with_before_and_after(self):
        older = self.make_box("ADT-QA-1.007")
        # An earlier audited edit of another box must stay untouched.
        earlier = self.patch(
            self.admin, {"notes": "Older", "expected": {"notes": ""}}, box=older
        )
        self.assertEqual(earlier.status_code, 200, earlier.content)
        measurement = self.measure(date(2026, 3, 9))
        before_audits = list(AuditLog.objects.order_by("pk").values())
        before_measurement = (
            BiologicalMeasurement.objects.filter(pk=measurement.pk).values().get()
        )
        response = self.patch(
            self.admin,
            {
                "notes": "  New notes  ",
                "volume_liters": "0.75",
                "entered_on": "2026-03-01",
                "expected": {
                    "notes": "Initial notes",
                    "volume_liters": "2.50",
                    "entered_on": "2026-03-02",
                },
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "New notes")
        self.assertEqual(self.box.volume_liters, Decimal("0.75"))
        self.assertEqual(self.box.entered_on, date(2026, 3, 1))
        audit = self.audits().get(metadata__box_id=self.box.pk)
        self.assertEqual(audit.organization_id, self.org.pk)
        self.assertEqual(audit.user_id, self.admin.pk)
        self.assertEqual(audit.action, AuditLog.Action.UPDATE)
        self.assertEqual(audit.object_type, "box")
        self.assertEqual(audit.object_id, self.box.global_code)
        self.assertEqual(audit.metadata["box_id"], self.box.pk)
        self.assertEqual(
            audit.metadata["modifications"],
            {
                "date_entree": {"avant": "2026-03-02", "apres": "2026-03-01"},
                "volume_litres": {"avant": "2.50", "apres": "0.75"},
                "note": {"avant": "Initial notes", "apres": "New notes"},
            },
        )
        self.assertEqual(
            audit.metadata["catalogue_action"],
            {
                "code": EVENT,
                "fact_schema_version": 1,
                "facts": {"boxCode": self.box.global_code},
            },
        )
        # Past audits and measurements are never modified.
        self.assertEqual(
            list(AuditLog.objects.exclude(pk=audit.pk).order_by("pk").values()),
            before_audits,
        )
        self.assertEqual(
            BiologicalMeasurement.objects.filter(pk=measurement.pk).values().get(),
            before_measurement,
        )
        older.refresh_from_db()
        self.assertEqual(older.notes, "Older")

    def test_only_changed_fields_are_audited(self):
        response = self.patch(
            self.admin,
            {
                "notes": "Initial notes",
                "volume_liters": "4.00",
                "expected": {"notes": "Initial notes", "volume_liters": "2.50"},
            },
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            self.audits().get().metadata["modifications"],
            {"volume_litres": {"avant": "2.50", "apres": "4.00"}},
        )

    def test_no_change_writes_nothing(self):
        with patch.object(Box, "save", autospec=True) as save:
            response = self.patch(
                self.admin,
                {
                    "notes": "Initial notes",
                    "volume_liters": "2.5",
                    "entered_on": "2026-03-02",
                    "expected": {
                        "notes": "Initial notes",
                        "volume_liters": "2.50",
                        "entered_on": "2026-03-02",
                    },
                },
            )
        self.assertEqual(response.status_code, 200, response.content)
        save.assert_not_called()
        self.assertFalse(self.audits().exists())

    def test_notes_can_be_cleared(self):
        response = self.patch(
            self.admin, {"notes": "   ", "expected": {"notes": "Initial notes"}}
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "")
        self.assertEqual(
            self.audits().get().metadata["modifications"],
            {"note": {"avant": "Initial notes", "apres": ""}},
        )

    def test_stale_expected_value_is_a_conflict_with_current_values(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=Decimal("0"))
        response = self.patch(
            self.admin,
            {
                "notes": "Mine",
                "volume_liters": "1.00",
                "expected": {"notes": "Initial notes", "volume_liters": None},
            },
        )
        self.assertEqual(response.status_code, 409, response.content)
        payload = response.json()
        self.assertEqual(payload["code"], "box_details_changed")
        self.assertEqual(payload["fields"], ["volume_liters"])
        self.assertEqual(
            payload["current"],
            {
                "notes": "Initial notes",
                "volume_liters": "0.00",
                "entered_on": "2026-03-02",
            },
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Initial notes")
        self.assertFalse(self.audits().exists())

    def test_notes_expectation_is_exact(self):
        Box.objects.filter(pk=self.box.pk).update(notes="Initial notes ")
        response = self.patch(
            self.admin, {"notes": "x", "expected": {"notes": "Initial notes"}}
        )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["current"]["notes"], "Initial notes ")

    def test_audit_failure_rolls_back_the_change(self):
        with patch(
            "apps.cultures.box_details.AuditLog.objects.create",
            side_effect=RuntimeError("audit failed"),
        ):
            with self.assertRaises(RuntimeError):
                self.patch(
                    self.admin,
                    {"notes": "Lost", "expected": {"notes": "Initial notes"}},
                )
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Initial notes")
        self.assertFalse(self.audits().exists())

    def test_admin_demoted_before_the_lock_writes_nothing(self):
        from . import box_details

        original = box_details._locked_box

        def demote_then_lock(box, **kwargs):
            OrganizationMembership.objects.filter(user=self.admin).update(
                role=Role.VIEWER
            )
            return original(box, **kwargs)

        with patch.object(box_details, "_locked_box", side_effect=demote_then_lock):
            response = self.patch(
                self.admin, {"notes": "Late", "expected": {"notes": "Initial notes"}}
            )
        self.assertEqual(response.status_code, 403, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Initial notes")
        self.assertFalse(self.audits().exists())


class BoxDetailsJournalTests(BoxDetailsTestBase):
    def edit(self, body):
        response = self.patch(self.admin, body)
        self.assertEqual(response.status_code, 200, response.content)

    def journal(self, name):
        self.client.force_login(self.admin)
        response = self.client.get(
            reverse(name) + "?period=all&type=" + EVENT,
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()["results"]

    def test_both_journals_render_the_action_and_before_after(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=None)
        self.edit(
            {
                "notes": "Second notes",
                "volume_liters": "0",
                "entered_on": "2026-03-01",
                "expected": {
                    "notes": "Initial notes",
                    "volume_liters": None,
                    "entered_on": "2026-03-02",
                },
            }
        )
        for name in ("api_account_audit_journal", "api_profile_journal"):
            with self.subTest(journal=name):
                rows = self.journal(name)
                self.assertEqual(len(rows), 1)
                row = rows[0]
                self.assertEqual(row["action_code"], EVENT)
                self.assertEqual(row["group"], "boxes")
                self.assertEqual(
                    row["sentence_key"], "auditActionBoxDetailsUpdatedText"
                )
                self.assertFalse(row["sentence_facts_missing"])
                self.assertEqual(row["box"]["code"], self.box.global_code)
                self.assertEqual(
                    row["details"],
                    {
                        "date_entree": {"before": "2026-03-02", "after": "2026-03-01"},
                        # Empty and 0 stay distinct.
                        "volume_litres": {"before": None, "after": "0.00"},
                        "note": {"before": "Initial notes", "after": "Second notes"},
                    },
                )

    def test_cleared_notes_render_as_empty_and_unsafe_notes_are_omitted(self):
        self.edit({"notes": "", "expected": {"notes": "Initial notes"}})
        self.edit({"notes": "See https://example.org", "expected": {"notes": ""}})
        rows = self.journal("api_account_audit_journal")
        details = sorted((row["details"] for row in rows), key=len)
        self.assertEqual(
            details, [{}, {"note": {"before": "Initial notes", "after": None}}]
        )

    def test_box_history_business_details_show_the_modifications(self):
        self.edit({"volume_liters": "0", "expected": {"volume_liters": "2.50"}})
        details = serialize_business_details(self.audits().get())
        self.assertIn("volume_litres", str(details))
        self.assertIn("0.00", str(details))


class BoxDetailsModificationsTabTests(BoxDetailsTestBase):
    """The box Modifications tab lists every details edit, field by field."""

    def edit(self, body):
        response = self.patch(self.admin, body)
        self.assertEqual(response.status_code, 200, response.content)

    def modifications(self, user=None):
        self.client.force_login(user or self.admin)
        response = self.client.get(
            reverse("api_box_modifications", args=[self.box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def assert_single_change(self, key, before, after):
        data = self.modifications()
        self.assertEqual(data["total_count"], 1)
        row = data["results"][0]
        self.assertEqual(row["action_code"], EVENT)
        self.assertEqual(row["details"], {key: {"before": before, "after": after}})

    def test_notes_edit_is_listed(self):
        self.edit({"notes": "Second notes", "expected": {"notes": "Initial notes"}})
        self.assert_single_change("note", "Initial notes", "Second notes")

    def test_entry_date_edit_is_listed(self):
        self.edit(
            {"entered_on": "2026-03-01", "expected": {"entered_on": "2026-03-02"}}
        )
        self.assert_single_change("date_entree", "2026-03-02", "2026-03-01")

    def test_volume_edit_from_empty_to_zero_is_listed(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=None)
        self.edit({"volume_liters": "0", "expected": {"volume_liters": None}})
        self.assert_single_change("volume_litres", None, "0.00")

    def test_volume_edit_from_zero_to_empty_is_listed(self):
        Box.objects.filter(pk=self.box.pk).update(volume_liters=Decimal("0"))
        self.edit({"volume_liters": None, "expected": {"volume_liters": "0"}})
        self.assert_single_change("volume_litres", "0.00", None)

    def test_technicians_read_the_admin_edit(self):
        self.edit({"notes": "Second notes", "expected": {"notes": "Initial notes"}})
        self.assertEqual(self.modifications(self.technician)["total_count"], 1)

    def test_journal_corrections_shortcut_still_excludes_the_edit(self):
        self.edit({"notes": "Second notes", "expected": {"notes": "Initial notes"}})
        self.client.force_login(self.admin)
        for shortcut, count in (("all", 1), ("corrections_only", 0)):
            with self.subTest(shortcut=shortcut):
                response = self.client.get(
                    reverse("api_account_audit_journal"),
                    {"period": "all", "type": EVENT, "shortcut": shortcut},
                    HTTP_X_ORGANIZATION_ID=str(self.org.pk),
                )
                self.assertEqual(response.status_code, 200, response.content)
                self.assertEqual(len(response.json()["results"]), count)


class BoxDetailsRuleParityTests(BoxDetailsTestBase):
    """The capability and the write apply the same rule for every actor."""

    def test_capability_matches_the_write_for_each_actor(self):
        superuser = get_user_model().objects.create_superuser(
            username="details_parity_root", email="details_parity_root@example.org"
        )
        for user in (self.admin, self.technician, self.viewer, superuser):
            with self.subTest(user=user.username):
                self.client.force_login(user)
                capability = self.client.get(
                    reverse("api_box_detail", args=[self.box.pk]),
                    HTTP_X_ORGANIZATION_ID=str(self.org.pk),
                ).json()["can_edit_details"]
                self.box.refresh_from_db()
                response = self.patch(
                    user,
                    {
                        "notes": f"By {user.username}",
                        "expected": {"notes": self.box.notes},
                    },
                )
                self.assertEqual(response.status_code == 200, capability)
                self.assertIn(response.status_code, (200, 403))


class BoxDetailsNegativeVolumeTests(BoxDetailsTestBase):
    def test_negative_volume_is_refused_with_its_stable_code(self):
        response = self.patch(
            self.admin,
            {"volume_liters": "-0.25", "expected": {"volume_liters": "2.50"}},
        )
        self.assertEqual(response.status_code, 400, response.content)
        self.assertEqual(response.json()["code"], "box_volume_negative")
        self.assertIn("volume_liters", response.json())
        self.box.refresh_from_db()
        self.assertEqual(self.box.volume_liters, Decimal("2.50"))
        self.assertFalse(self.audits().exists())

    def test_stored_negative_volume_is_kept_and_can_be_corrected(self):
        # Existing rows are not rewritten: a stored negative value is a valid
        # expectation, other fields stay editable and the volume can be fixed.
        Box.objects.filter(pk=self.box.pk).update(volume_liters=Decimal("-1.00"))
        response = self.patch(
            self.admin, {"notes": "Other field", "expected": {"notes": "Initial notes"}}
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.box.refresh_from_db()
        self.assertEqual(self.box.volume_liters, Decimal("-1.00"))
        response = self.patch(
            self.admin,
            {"volume_liters": "1.00", "expected": {"volume_liters": "-1.00"}},
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            self.audits().latest("pk").metadata["modifications"],
            {"volume_litres": {"avant": "-1.00", "apres": "1.00"}},
        )


class BoxDetailsRecordedFactBoundTests(BoxDetailsTestBase):
    """The entry date cannot be after a movement or a subculture made from the box."""

    def setUp(self):
        super().setUp()
        from .models import BoxLocation

        self.other_zone = ThermalZone.objects.create(
            organization=self.org, name="Zone E"
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 3, 2, tzinfo=timezone.get_default_timezone()),
        )

    def set_entered_on(self, value):
        self.box.refresh_from_db()
        return self.patch(
            self.admin,
            {
                "entered_on": value,
                "expected": {"entered_on": self.box.entered_on.isoformat()},
            },
        )

    def move(self, moved_at, zone=None):
        from .services import move_box_to_thermal_zone

        return move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=zone or self.other_zone,
            moved_at=moved_at,
            user=self.admin,
            notes="Synthetic move",
        )

    def assert_refused(self, response, code, key, blocking):
        self.assertEqual(response.status_code, 400, response.content)
        payload = response.json()
        self.assertEqual(payload["code"], code)
        self.assertEqual(payload[key], blocking)
        self.assertIn("entered_on", payload)
        self.assertFalse(self.audits().exists())

    def test_entry_date_after_a_movement_is_refused_with_its_date(self):
        # 23:30 UTC on 9 March is already 10 March in Paris.
        self.move(datetime(2026, 3, 9, 23, 30, tzinfo=dt_timezone.utc))
        self.assert_refused(
            self.set_entered_on("2026-03-11"),
            "box_entered_on_after_movement",
            "first_movement_on",
            "2026-03-10",
        )
        response = self.set_entered_on("2026-03-10")
        self.assertEqual(response.status_code, 200, response.content)

    def test_earliest_movement_is_the_bound(self):
        self.move(datetime(2026, 3, 12, 12, tzinfo=dt_timezone.utc))
        self.move(datetime(2026, 3, 20, 12, tzinfo=dt_timezone.utc), zone=self.zone)
        self.assert_refused(
            self.set_entered_on("2026-03-13"),
            "box_entered_on_after_movement",
            "first_movement_on",
            "2026-03-12",
        )

    def test_initial_location_period_alone_is_not_a_bound(self):
        # The period opened on 2 March is not a movement.
        response = self.set_entered_on("2026-03-20")
        self.assertEqual(response.status_code, 200, response.content)

    def test_entry_date_after_a_subculture_made_from_the_box_is_refused(self):
        from .models import SubcultureEvent

        SubcultureEvent.objects.create(
            parent_box=self.box, event_date=date(2026, 3, 14)
        )
        self.assert_refused(
            self.set_entered_on("2026-03-15"),
            "box_entered_on_after_subculture",
            "first_subculture_on",
            "2026-03-14",
        )
        response = self.set_entered_on("2026-03-14")
        self.assertEqual(response.status_code, 200, response.content)

    def test_bounds_are_reported_measurement_then_movement_then_subculture(self):
        from .models import SubcultureEvent

        SubcultureEvent.objects.create(parent_box=self.box, event_date=date(2026, 3, 5))
        self.move(datetime(2026, 3, 6, 12, tzinfo=dt_timezone.utc))
        self.measure(date(2026, 3, 7))
        self.assert_refused(
            self.set_entered_on("2026-03-08"),
            "box_entered_on_after_first_measurement",
            "first_measurement_on",
            "2026-03-07",
        )

    def test_unchanged_entry_date_is_not_checked_against_recorded_facts(self):
        from .models import SubcultureEvent

        Box.objects.filter(pk=self.box.pk).update(entered_on=date(2026, 3, 30))
        SubcultureEvent.objects.create(parent_box=self.box, event_date=date(2026, 3, 5))
        response = self.patch(
            self.admin,
            {
                "notes": "Notes only",
                "entered_on": "2026-03-30",
                "expected": {"notes": "Initial notes", "entered_on": "2026-03-30"},
            },
        )
        self.assertEqual(response.status_code, 200, response.content)

    def reconstruct(self, iso_year, iso_week):
        from .models import BoxLocation, HistoricalBoxMovement

        origin = BoxLocation.objects.get(box=self.box)
        destination = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.other_zone,
            starts_at=datetime(2026, 4, 1, tzinfo=timezone.get_default_timezone()),
        )
        return HistoricalBoxMovement.objects.create(
            box=self.box,
            iso_year=iso_year,
            iso_week=iso_week,
            from_thermal_zone=self.zone,
            to_thermal_zone=self.other_zone,
            origin_location=origin,
            destination_location=destination,
            candidate_key=f"synthetic-{iso_year}-{iso_week}",
            plan_fingerprint="synthetic",
        )

    def test_entry_date_after_the_reconstructed_week_is_refused(self):
        # ISO week 2026-W11 runs from Monday 9 to Sunday 15 March.
        self.reconstruct(2026, 11)
        self.assert_refused(
            self.set_entered_on("2026-03-16"),
            "box_entered_on_after_historical_movement",
            "first_historical_movement_week_end",
            "2026-03-15",
        )
        response = self.set_entered_on("2026-03-15")
        self.assertEqual(response.status_code, 200, response.content)

    def test_an_initial_location_movement_is_a_bound(self):
        from .models import BoxMovement
        from .services import move_box_to_thermal_zone

        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.other_zone,
            moved_at=datetime(2026, 3, 12, 12, tzinfo=dt_timezone.utc),
            user=self.admin,
            notes="Synthetic first location",
            kind=BoxMovement.Kind.INITIAL_LOCATION,
        )
        self.assert_refused(
            self.set_entered_on("2026-03-13"),
            "box_entered_on_after_movement",
            "first_movement_on",
            "2026-03-12",
        )


class BoxDetailsTransplantChildTests(BoxDetailsTestBase):
    """A box created by a transplant keeps the transplant date as entry date."""

    def setUp(self):
        super().setUp()
        from .polyp_state import resolve_current_polyp_state
        from .services import create_subculture

        # A known parent count of 0 polyps allows a transplant of 0 polyps.
        self.measure(date(2026, 3, 10))
        self.box.refresh_from_db()
        _event, (self.child,) = create_subculture(
            parent_box=self.box,
            organization=self.org,
            user=self.admin,
            expected_current_state_revision=resolve_current_polyp_state(self.box)[
                "revision"
            ],
            children=[{"thermal_zone": self.zone, "allocated_polyps": 0}],
        )
        self.child.refresh_from_db()
        self.today = timezone.localdate()

    def patch_child(self, body, user=None):
        return self.patch(user or self.admin, body, box=self.child)

    def detail(self, box, user=None):
        self.client.force_login(user or self.admin)
        response = self.client.get(
            reverse("api_box_detail", args=[box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        return data["can_edit_details"], data["can_edit_entered_on"]

    def test_entry_date_edit_is_refused_with_the_transplant_date(self):
        self.assertEqual(self.child.entered_on, self.today)
        response = self.patch_child(
            {
                "entered_on": (self.today - timedelta(days=1)).isoformat(),
                "expected": {"entered_on": self.today.isoformat()},
            }
        )
        self.assertEqual(response.status_code, 400, response.content)
        payload = response.json()
        self.assertEqual(payload["code"], "box_entered_on_set_by_transplant")
        self.assertEqual(payload["transplant_on"], self.today.isoformat())
        self.assertIn("entered_on", payload)
        self.child.refresh_from_db()
        self.assertEqual(self.child.entered_on, self.today)
        self.assertFalse(self.audits().exists())

    def test_a_mixed_edit_is_refused_as_a_whole(self):
        response = self.patch_child(
            {
                "notes": "Child notes",
                "entered_on": (self.today - timedelta(days=1)).isoformat(),
                "expected": {
                    "notes": self.child.notes,
                    "entered_on": self.today.isoformat(),
                },
            }
        )
        self.assertEqual(response.status_code, 400, response.content)
        self.child.refresh_from_db()
        self.assertNotEqual(self.child.notes, "Child notes")
        self.assertFalse(self.audits().exists())

    def test_notes_and_volume_stay_editable(self):
        response = self.patch_child(
            {
                "notes": "Child notes",
                "volume_liters": "0",
                # Resubmitting the unchanged entry date is not an edit of it.
                "entered_on": self.today.isoformat(),
                "expected": {
                    "notes": self.child.notes,
                    "volume_liters": _wire(self.child.volume_liters),
                    "entered_on": self.today.isoformat(),
                },
            }
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.child.refresh_from_db()
        self.assertEqual(self.child.volume_liters, Decimal("0"))
        self.assertEqual(self.audits().count(), 1)

    def test_detail_exposes_whether_the_entry_date_is_editable(self):
        self.assertEqual(self.detail(self.child), (True, False))
        self.assertEqual(self.detail(self.box), (True, True))
        self.assertEqual(self.detail(self.child, self.technician), (False, False))


def _wire(volume):
    return None if volume is None else f"{volume:.2f}"


class BoxDetailsDjangoAdminTests(BoxDetailsTestBase):
    """Existing box details change only through the audited edit."""

    fields = ("notes", "volume_liters", "entered_on")

    def setUp(self):
        super().setUp()
        from django.contrib.admin.sites import AdminSite
        from django.test import RequestFactory

        from .admin import BoxAdmin

        self.superuser = get_user_model().objects.create_superuser(
            username="details_staff", email="details_staff@example.org"
        )
        self.request = RequestFactory().get("/")
        self.request.user = self.superuser
        self.box_admin = BoxAdmin(Box, AdminSite())

    def edit(self, changes, expected):
        response = self.patch(self.admin, {**changes, "expected": expected})
        self.assertEqual(response.status_code, 200, response.content)

    def test_fields_are_read_only_on_the_change_form_only(self):
        readonly = self.box_admin.get_readonly_fields(self.request, self.box)
        change_form = self.box_admin.get_form(self.request, self.box)
        add_form = self.box_admin.get_form(self.request, None)
        for field in self.fields:
            with self.subTest(field=field):
                self.assertIn(field, readonly)
                self.assertNotIn(field, change_form.base_fields)
                # A new box still records them, as automatic creation does.
                self.assertIn(field, add_form.base_fields)

    def test_stale_change_form_save_keeps_the_newer_audited_details(self):
        stale = Box.objects.get(pk=self.box.pk)  # Loaded by the Django admin.
        self.edit(
            {"notes": "Audited", "volume_liters": "0", "entered_on": "2026-03-01"},
            {
                "notes": "Initial notes",
                "volume_liters": "2.50",
                "entered_on": "2026-03-02",
            },
        )
        stale.local_code = "Edited in the Django admin"
        self.box_admin.save_model(self.request, stale, form=None, change=True)
        self.box.refresh_from_db()
        self.assertEqual(
            (self.box.notes, self.box.volume_liters, self.box.entered_on),
            ("Audited", Decimal("0.00"), date(2026, 3, 1)),
        )
        self.assertEqual(self.box.local_code, "Edited in the Django admin")
        self.assertEqual(self.audits().count(), 1)

    def test_full_save_of_a_stale_instance_never_reverts_the_details(self):
        stale = Box.objects.get(pk=self.box.pk)
        self.edit({"volume_liters": None}, {"volume_liters": "2.50"})
        stale.save()
        self.box.refresh_from_db()
        self.assertIsNone(self.box.volume_liters)

    def test_explicit_update_fields_still_write_the_details(self):
        # Technical writers that name the fields keep working.
        self.box.notes = "Explicit"
        self.box.save(update_fields=["notes"])
        self.box.refresh_from_db()
        self.assertEqual(self.box.notes, "Explicit")
