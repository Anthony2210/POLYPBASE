from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, get_ident, Lock
from unittest import skipUnless
from unittest.mock import patch

from django.core.exceptions import ValidationError
from django.db import close_old_connections, connection, connections
from django.test import TransactionTestCase, override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from config.disposable_postgres import DisposablePostgresFlushMixin

from .models import Box, BoxPlannedWeekdayChange, ThermalZone
from .services import set_box_planned_weekday, set_boxes_planned_weekday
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

    def test_accepts_500_boxes_in_one_audited_batch(self):
        boxes = [self.make_box(f"AWD-QA-1.{index:03d}") for index in range(2, 501)]
        ids = [self.box.pk, *(box.pk for box in boxes)]
        self.assertEqual(self.post(ids, 3).status_code, 200)
        self.assertEqual(Box.objects.filter(pk__in=ids, planned_weekday=3).count(), 500)
        self.assertEqual(self.audits().count(), 500)
        self.assertEqual(
            BoxPlannedWeekdayChange.objects.filter(box_id__in=ids).count(), 500
        )

    def test_validate_payload_before_writing(self):
        for ids, weekday in (
            ([], 1),
            ([self.box.pk, self.box.pk], 1),
            (list(range(1, 502)), 1),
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
        self.assertFalse(BoxPlannedWeekdayChange.objects.exists())


@skipUnless(
    connection.vendor == "postgresql",
    "Planned-weekday write races require PostgreSQL row locks.",
)
class BulkPlannedWeekdayConcurrencyTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    """A bulk batch and a single PATCH on the same box serialize on PostgreSQL."""

    reset_sequences = True

    def setUp(self):
        from django.contrib.auth import get_user_model

        from apps.organizations.models import Organization
        from apps.taxonomy.models import Species, Strain

        users = get_user_model().objects
        self.org = Organization.objects.create(name="Bulk race laboratory")
        self.admin_one = users.create_user(
            username="race-admin-one", email="one@example.org"
        )
        self.admin_two = users.create_user(
            username="race-admin-two", email="two@example.org"
        )
        for user in (self.admin_one, self.admin_two):
            OrganizationMembership.objects.create(
                user=user,
                organization=self.org,
                role=Role.ADMIN,
            )
        species = Species.objects.create(
            scientific_name="Aurelia race", genus_species_code="RAC"
        )
        strain = Strain.objects.create(
            organization=self.org, species=species, code="RAC-QA-1"
        )
        zone = ThermalZone.objects.create(organization=self.org, name="Race zone")
        self.boxes = [
            Box.objects.create(
                organization=self.org,
                strain=strain,
                thermal_zone=zone,
                global_code=f"RAC-QA-1.{number:03d}",
                box_number=f"{number:03d}",
            )
            for number in (1, 2, 3)
        ]

    def _run(self, callable_):
        close_old_connections()
        try:
            return callable_()
        finally:
            connections.close_all()

    def test_bulk_batch_and_single_patch_serialize_on_the_shared_box(self):
        from apps.cultures import services as cultures_services

        barrier = Barrier(2, timeout=10)
        original_lock = cultures_services.lock_local_id_registry
        synced_threads = set()
        synced_guard = Lock()

        def synchronized_lock(*args, **kwargs):
            # Both writers reach the registry lock once, before either proceeds.
            # The bulk path re-enters the lock per box; only the first call syncs.
            with synced_guard:
                first_call = get_ident() not in synced_threads
                if first_call:
                    synced_threads.add(get_ident())
            if first_call:
                barrier.wait()
            return original_lock(*args, **kwargs)

        shared = self.boxes[0]

        def bulk():
            return self._run(
                lambda: set_boxes_planned_weekday(
                    box_ids=[box.pk for box in self.boxes],
                    organization=self.org,
                    planned_weekday=3,
                    user=self.admin_one,
                )
            )

        def single():
            return self._run(
                lambda: set_box_planned_weekday(
                    box=shared,
                    organization=self.org,
                    planned_weekday=5,
                    user=self.admin_two,
                )
            )

        with patch.object(
            cultures_services, "lock_local_id_registry", synchronized_lock
        ):
            with ThreadPoolExecutor(max_workers=2) as pool:
                bulk_future = pool.submit(bulk)
                single_future = pool.submit(single)
                bulk_future.result(timeout=30)
                single_future.result(timeout=30)

        audits = list(
            AuditLog.objects.filter(metadata__event="box_planned_weekday_updated")
            .order_by("pk")
            .values_list("metadata__box_id", "metadata__modifications__planned_weekday")
        )
        # One audited change per untouched batch box, two chained changes on the
        # shared box: the registry and Box locks serialized both writers.
        self.assertEqual(len(audits), 4)
        self.assertEqual(
            [box_id for box_id, _ in audits].count(shared.pk),
            2,
        )
        for box in self.boxes[1:]:
            box.refresh_from_db()
            self.assertEqual(box.planned_weekday, 3)
        shared.refresh_from_db()
        chain = [change for box_id, change in audits if box_id == shared.pk]
        self.assertEqual(chain[0]["avant"], None)
        self.assertEqual(chain[1]["avant"], chain[0]["apres"])
        self.assertIn(chain[1]["apres"], (3, 5))
        self.assertEqual(shared.planned_weekday, chain[1]["apres"])
        # The dated history follows the same chain, in commit order (DM-026).
        history = list(
            BoxPlannedWeekdayChange.objects.filter(box=shared)
            .order_by("pk")
            .values_list("previous_weekday", "planned_weekday", "effective_at")
        )
        self.assertEqual(
            [row[:2] for row in history],
            [(change["avant"], change["apres"]) for change in chain],
        )
        self.assertLessEqual(history[0][2], history[1][2])
        self.assertEqual(BoxPlannedWeekdayChange.objects.count(), 4)
