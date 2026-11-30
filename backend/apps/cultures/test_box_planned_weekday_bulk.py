from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.test import override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog

from .models import Box
from .test_box_planned_weekday import PlannedWeekdayTestBase, Role


@override_settings(SECURE_SSL_REDIRECT=False)
class BulkPlannedWeekdayTests(PlannedWeekdayTestBase):
    def post(self, box_ids, weekday, *, user=None):
        return self.post_payload(
            {"box_ids": box_ids, "planned_weekday": weekday}, user=user
        )

    def post_payload(self, payload, *, user=None):
        self.client.force_login(user or self.admin)
        return self.client.post(
            reverse("api_box_bulk_planned_weekday"),
            data=payload,
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )

    def audits(self):
        return AuditLog.objects.filter(metadata__event="box_planned_weekday_updated")

    def test_set_and_clear_audit_only_changed_boxes(self):
        inactive = self.make_box("AWD-QA-1.002", status=Box.Status.INACTIVE)
        pending = self.make_box(
            "AWD-QA-1.003", planned_weekday=2, status=Box.Status.PENDING_REVIEW
        )
        ids = [pending.pk, self.box.pk, inactive.pk]
        response = self.post(ids, 2)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"box_ids": ids, "planned_weekday": 2})
        self.assertEqual(self.audits().count(), 2)
        self.assertEqual(
            set(self.audits().values_list("metadata__box_id", flat=True)),
            {self.box.pk, inactive.pk},
        )
        for box in (pending, self.box, inactive):
            box.refresh_from_db()
            self.assertEqual(box.planned_weekday, 2)
        self.assertEqual(self.post(ids, 2).status_code, 200)
        self.assertEqual(self.audits().count(), 2)
        self.assertEqual(self.post(ids, None).status_code, 200)
        self.assertEqual(self.audits().count(), 5)
        self.assertCountEqual(
            self.audits().values_list(
                "metadata__modifications__planned_weekday", flat=True
            ),
            [{"avant": None, "apres": 2}] * 2 + [{"avant": 2, "apres": None}] * 3,
        )
        self.assertFalse(
            Box.objects.filter(pk__in=ids, planned_weekday__isnull=False).exists()
        )

    def test_technician_and_viewer_cannot_bulk_change(self):
        for user in (self.technician, self.viewer):
            with self.subTest(user=user):
                self.assertEqual(
                    self.post([self.box.pk], 3, user=user).status_code, 403
                )
        self.assert_unchanged()

    def test_foreign_unknown_and_merged_ids_reject_entire_batch(self):
        OrganizationMembership.objects.create(
            user=self.admin, organization=self.other_org, role=Role.ADMIN
        )
        foreign = Box.objects.create(
            organization=self.other_org,
            strain=self.strain,
            global_code="AWD-QA-1.002",
            box_number="002",
        )
        merged = self.make_box("AWD-QA-1.003", status=Box.Status.INACTIVE)
        Box.objects.filter(pk=merged.pk).update(merged_into=self.box, thermal_zone=None)
        for pk in (foreign.pk, merged.pk, merged.pk + 1000):
            with self.subTest(pk=pk):
                self.assertEqual(self.post([self.box.pk, pk], 3).status_code, 404)
        self.assert_unchanged()
        foreign.refresh_from_db()
        self.assertIsNone(foreign.planned_weekday)

    def test_validate_payload_before_writing(self):
        for ids, weekday in (
            ([], 1),
            ([self.box.pk, self.box.pk], 1),
            (list(range(1, 102)), 1),
            ([0], 1),
            ([2**63], 1),
            ([self.box.pk], 8),
            ([self.box.pk], 1.0),
            ([self.box.pk], True),
            ([self.box.pk], "1"),
        ):
            with self.subTest(ids=ids, weekday=weekday):
                self.assertEqual(self.post(ids, weekday).status_code, 400)
        self.assertEqual(self.post_payload({"box_ids": [self.box.pk]}).status_code, 400)
        self.assert_unchanged()

    def test_later_failure_rolls_back_earlier_box_and_audit(self):
        second = self.make_box("AWD-QA-1.002")
        create_audit = AuditLog.objects.create

        def fail_second_audit(**kwargs):
            if kwargs["metadata"]["box_id"] == second.pk:
                self.assertTrue(
                    self.audits().filter(metadata__box_id=self.box.pk).exists()
                )
                raise ValidationError("Synthetic audit failure")
            return create_audit(**kwargs)

        with patch.object(AuditLog.objects, "create", side_effect=fail_second_audit):
            self.assertEqual(self.post([self.box.pk, second.pk], 6).status_code, 400)
        self.assert_unchanged()
        second.refresh_from_db()
        self.assertIsNone(second.planned_weekday)

    def assert_unchanged(self):
        self.box.refresh_from_db()
        self.assertIsNone(self.box.planned_weekday)
        self.assertFalse(self.audits().exists())
