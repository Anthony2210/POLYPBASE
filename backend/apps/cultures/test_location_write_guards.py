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
