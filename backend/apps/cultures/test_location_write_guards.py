"""Write paths that must not leave an invalid location history.

An inactive box keeps no current location, so its status changes only through
the lifecycle services, never the generic admin form; a zero-length location
period is never valid, so a movement at the current period start is refused.
"""

from datetime import timedelta

from django.contrib.admin.sites import AdminSite
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import RequestFactory, TestCase

from .admin import BoxAdmin
from .models import Box, BoxLocation
from .services import move_box_to_thermal_zone
from .test_box_movement_weekly import MovementFixtureMixin, paris

LIFECYCLE_FIELDS = (
    "status",
    "stop_reason",
    "stop_reason_missing_from_history",
    "deactivated_on",
)


class BoxAdminLifecycleTests(MovementFixtureMixin, TestCase):
    def test_box_admin_cannot_change_the_lifecycle_status(self):
        superuser = get_user_model().objects.create_superuser(
            username="guard_root", email="guard_root@example.org", password="secret"
        )
        request = RequestFactory().get("/")
        request.user = superuser
        box_admin = BoxAdmin(Box, AdminSite())
        box = self.create_box()
        for obj in (None, box):
            with self.subTest(form="change" if obj else "add"):
                readonly = box_admin.get_readonly_fields(request, obj)
                form_fields = box_admin.get_form(request, obj).base_fields
                for field_name in LIFECYCLE_FIELDS:
                    self.assertIn(field_name, readonly)
                    self.assertNotIn(field_name, form_fields)

    def test_box_admin_add_form_sets_neither_status_nor_zone_pointer(self):
        # Adding a box through the admin would save only the pointer, with no
        # location period and no movement audit.
        superuser = get_user_model().objects.create_superuser(
            username="guard_add_root", email="guard_add_root@example.org"
        )
        request = RequestFactory().get("/")
        request.user = superuser
        box_admin = BoxAdmin(Box, AdminSite())
        for field_name in ("status", "thermal_zone"):
            self.assertIn(field_name, box_admin.get_readonly_fields(request, None))
        form_class = box_admin.get_form(request, None)
        self.assertNotIn("thermal_zone", form_class.base_fields)
        self.assertNotIn("status", form_class.base_fields)
        form = form_class(
            data={
                "organization": self.organization.pk,
                "strain": self.strain.pk,
                "global_code": "AWK-LAB-1.050",
                "box_number": "050",
                "status": Box.Status.INACTIVE,
                "thermal_zone": self.zone_a.pk,
            }
        )
        self.assertTrue(form.is_valid(), form.errors)
        box = form.save()
        self.assertIsNone(box.thermal_zone_id)
        self.assertEqual(box.status, Box.Status.ACTIVE)
        self.assertFalse(BoxLocation.objects.filter(box=box).exists())


class MovementPeriodLengthTests(MovementFixtureMixin, TestCase):
    def test_move_at_the_current_period_start_is_refused(self):
        start = paris(2026, 3, 3, 9, 0)
        box = self.create_box(located_since=start)
        before = self.snapshot(box)
        with self.assertRaisesMessage(
            ValidationError,
            "The movement date must be after the current location start.",
        ):
            move_box_to_thermal_zone(
                box=box,
                thermal_zone=self.zone_b,
                moved_at=start,
                user=self.admin,
                notes="",
            )
        self.assertEqual(self.snapshot(box), before)

    def test_move_after_the_current_period_start_is_accepted(self):
        start = paris(2026, 3, 3, 9, 0)
        box = self.create_box(located_since=start)
        move_box_to_thermal_zone(
            box=box,
            thermal_zone=self.zone_b,
            moved_at=start + timedelta(seconds=1),
            user=self.admin,
            notes="",
        )
        closed = BoxLocation.objects.get(box=box, thermal_zone=self.zone_a)
        self.assertGreater(closed.ends_at, closed.starts_at)
