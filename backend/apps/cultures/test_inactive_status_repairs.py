from datetime import datetime, time
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .inactive_status_repairs import (
    InactiveStatusRepairRefused,
    apply_inactive_status_repair,
    plan_inactive_status_repair,
)
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    SubcultureEvent,
    ThermalZone,
)
from .services import (
    deactivate_box,
    move_box_to_thermal_zone,
    qualify_pending_box,
    reactivate_box,
)
from .transferred_boxes import BoxTransferredError


def instant(day, minute=0):
    return datetime(2026, 9, day, 12, minute, tzinfo=MOVEMENT_WEEK_TIME_ZONE)


class RepairFixture:
    def setUp(self):
        super().setUp()
        self.org = Organization.objects.create(name="Repair lab")
        self.actor = get_user_model().objects.create_user(
            username="repair-admin", email="repair-admin@example.org"
        )
        self.membership = OrganizationMembership.objects.create(
            organization=self.org,
            user=self.actor,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(
            scientific_name="Aurelia repair", genus_species_code="ARP"
        )
        strain = Strain.objects.create(
            species=species,
            organization=self.org,
            code="ARP-LAB-1",
            number=1,
            origin_code="LAB",
        )
        self.zone = ThermalZone.objects.create(organization=self.org, name="First")
        self.other = ThermalZone.objects.create(organization=self.org, name="Second")
        self.box = Box.objects.create(
            organization=self.org,
            strain=strain,
            global_code="ARP-LAB-1.001",
            box_number="001",
            thermal_zone=self.zone,
            status=Box.Status.ACTIVE,
            entered_on=instant(1).date(),
        )
        self.period = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone, starts_at=instant(1)
        )

    def deactivate(self):
        with patch("django.utils.timezone.now", return_value=instant(8)):
            deactivate_box(box=self.box, user=self.actor, reason="Incorrect")
        return AuditLog.objects.latest("pk")

    def reactivate(self, zone):
        with patch("django.utils.timezone.now", return_value=instant(8, 10)):
            reactivate_box(box=self.box, thermal_zone=zone, user=self.actor)
        return self.box.movements.get(kind=BoxMovement.Kind.REACTIVATION)

    def depart(self, zone, *, day=15):
        return move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=zone,
            moved_at=instant(day),
            user=self.actor,
            notes="Keep this note",
        )

    def selection(self, stop, operation, **options):
        return dict(
            organization_id=self.org.pk,
            actor_id=self.actor.pk,
            box_id=self.box.pk,
            stop_audit_id=stop.pk,
            operation=operation,
            **options,
        )

    def apply(self, selection):
        plan = plan_inactive_status_repair(**selection)
        return apply_inactive_status_repair(
            **selection, expected_fingerprint=plan["fingerprint"]
        )


class InactiveStatusRepairTests(RepairFixture, TestCase):
    def test_terminal_cancel_is_read_only_until_applied_and_cannot_replay(self):
        stop = self.deactivate()
        selection = self.selection(stop, "cancel_deactivation")
        audits = AuditLog.objects.count()
        plan = plan_inactive_status_repair(**selection)
        self.box.refresh_from_db()
        self.period.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.INACTIVE)
        self.assertEqual(self.period.ends_at, instant(8))
        self.assertEqual(AuditLog.objects.count(), audits)
        receipt = apply_inactive_status_repair(
            **selection, expected_fingerprint=plan["fingerprint"]
        )
        self.assertEqual(
            receipt.metadata["audit_changes"],
            [{"id": stop.pk, "before": stop.metadata, "after": None}],
        )
        self.box.refresh_from_db()
        self.period.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.assertEqual(self.box.thermal_zone_id, self.zone.pk)
        self.assertIsNone(self.box.deactivated_on)
        self.assertIsNone(self.period.ends_at)
        self.assertEqual(AuditLog.objects.get(pk=stop.pk).metadata, stop.metadata)
        with self.assertRaises(InactiveStatusRepairRefused) as refused:
            apply_inactive_status_repair(
                **selection, expected_fingerprint=plan["fingerprint"]
            )
        self.assertEqual(refused.exception.code, "inactive_repair_stale")
        self.assertEqual(AuditLog.objects.count(), audits + 1)

    def test_same_day_pair_cancels_both_audits_and_removes_only_the_reactivation(self):
        stop = self.deactivate()
        movement = self.reactivate(self.zone)
        with self.assertRaises(InactiveStatusRepairRefused) as refused:
            plan_inactive_status_repair(**self.selection(stop, "cancel_deactivation"))
        self.assertEqual(refused.exception.code, "inactive_repair_pair_required")
        receipt = self.apply(self.selection(stop, "cancel_pair"))
        self.assertFalse(self.box.movements.exists())
        self.assertEqual(
            list(self.box.locations.values_list("pk", "ends_at")),
            [(self.period.pk, None)],
        )
        self.assertEqual(
            receipt.metadata["movement_change"]["before"]["movement_id"], movement.pk
        )
        self.assertEqual(len(receipt.metadata["audit_changes"]), 3)

    def test_other_location_preserves_the_movement_author_in_its_original_week(self):
        stop = self.deactivate()
        movement = self.reactivate(self.other)
        self.apply(self.selection(stop, "cancel_pair"))
        movement.refresh_from_db()
        self.period.refresh_from_db()
        self.assertEqual(movement.kind, BoxMovement.Kind.ORDINARY)
        self.assertEqual(movement.moved_at, instant(8, 10))
        self.assertEqual(movement.user_id, self.actor.pk)
        self.assertEqual(movement.origin_location_id, self.period.pk)
        self.assertEqual(self.period.ends_at, movement.moved_at)
        self.assertEqual(movement.iso_week_start, instant(7).date())

    def test_same_location_joins_periods_and_updates_only_the_next_origin(self):
        stop = self.deactivate()
        reactivation = self.reactivate(self.zone)
        departure = self.depart(self.other)
        later = self.depart(self.zone, day=22)
        original = AuditLog.objects.get(metadata__movement_id=departure.pk)
        receipt = self.apply(self.selection(stop, "cancel_pair"))
        change = receipt.metadata["next_departure_change"]
        self.assertEqual(
            change["before"]["origin_location_id"], reactivation.destination_location_id
        )
        self.assertEqual(
            change["after"],
            {
                **change["before"],
                "origin_location_id": self.period.pk,
                "revision": 1,
            },
        )
        departure.refresh_from_db()
        self.period.refresh_from_db()
        self.assertEqual(departure.origin_location_id, self.period.pk)
        self.assertEqual(self.period.ends_at, departure.moved_at)
        self.assertEqual(departure.notes, "Keep this note")
        self.assertEqual(departure.moved_at, instant(15))
        self.assertEqual(departure.from_thermal_zone_id, self.zone.pk)
        self.assertEqual(departure.to_thermal_zone_id, self.other.pk)
        self.assertEqual(later.revision, 0)
        self.assertEqual(
            self.box.movements.get(pk=later.pk).origin_location_id,
            later.origin_location_id,
        )
        self.assertFalse(
            self.box.locations.filter(pk=reactivation.destination_location_id).exists()
        )
        self.assertEqual(
            AuditLog.objects.get(pk=original.pk).metadata, original.metadata
        )

    def test_other_location_proves_departure_and_preserves_its_existing_origin(self):
        stop = self.deactivate()
        reactivation = self.reactivate(self.other)
        departure = self.depart(self.zone)
        receipt = self.apply(self.selection(stop, "cancel_pair"))
        change = receipt.metadata["next_departure_change"]
        self.assertEqual(change["before"], change["after"])
        departure.refresh_from_db()
        reactivation.refresh_from_db()
        self.assertEqual(departure.revision, 0)
        self.assertEqual(
            departure.origin_location_id, reactivation.destination_location_id
        )
        self.assertEqual(reactivation.kind, BoxMovement.Kind.ORDINARY)

    def test_pair_refuses_a_departure_with_a_contradictory_recorded_origin(self):
        stop = self.deactivate()
        self.reactivate(self.zone)
        departure = self.depart(self.other)
        BoxMovement.objects.filter(pk=departure.pk).update(origin_location=self.period)
        with self.assertRaises(InactiveStatusRepairRefused) as refused:
            plan_inactive_status_repair(**self.selection(stop, "cancel_pair"))
        self.assertEqual(refused.exception.code, "inactive_repair_unproven")

    def test_other_location_refuses_an_occupied_week(self):
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.other,
            moved_at=instant(7),
            user=self.actor,
            notes="",
        )
        stop = self.deactivate()
        self.reactivate(self.zone)
        with self.assertRaises(InactiveStatusRepairRefused) as refused:
            plan_inactive_status_repair(**self.selection(stop, "cancel_pair"))
        self.assertEqual(refused.exception.code, "box_movement_week_conflict")

    def test_qualification_opens_a_location_only_from_qualification_day(self):
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.PENDING_REVIEW)
        with patch("django.utils.timezone.now", return_value=instant(8)):
            qualify_pending_box(
                box=self.box,
                target_status=Box.Status.INACTIVE,
                user=self.actor,
                reason_missing_from_history=True,
            )
        stop = AuditLog.objects.latest("pk")
        self.apply(self.selection(stop, "qualify_active", zone_id=self.other.pk))
        self.box.refresh_from_db()
        self.period.refresh_from_db()
        self.assertTrue(self.period.end_date_unknown)
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.assertEqual(self.box.thermal_zone_id, self.other.pk)
        current = self.box.locations.get(end_date_unknown=False)
        self.assertEqual(
            current.starts_at.astimezone(MOVEMENT_WEEK_TIME_ZONE).date(),
            instant(8).date(),
        )

    def test_extend_refuses_the_next_day_and_preserves_zero_on_the_last_day(self):
        stop = self.deactivate()
        selection = self.selection(stop, "extend_to_date", end_on=instant(11).date())
        blocker = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=instant(12).date(),
            polyp_count=0,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
        )
        with self.assertRaises(InactiveStatusRepairRefused) as refused:
            plan_inactive_status_repair(**selection)
        self.assertEqual(refused.exception.code, "inactive_repair_record_conflict")
        self.assertEqual(refused.exception.blocking["record_id"], blocker.pk)
        blocker.delete()
        record = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=instant(11).date(),
            polyp_count=0,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
        )
        self.apply(selection)
        self.box.refresh_from_db()
        self.period.refresh_from_db()
        record.refresh_from_db()
        self.assertEqual(record.polyp_count, 0)
        self.assertEqual(self.box.status, Box.Status.INACTIVE)
        self.assertEqual(self.box.deactivated_on, instant(11).date())
        self.assertEqual(
            self.period.ends_at,
            datetime.combine(
                instant(12).date(), time.min, tzinfo=MOVEMENT_WEEK_TIME_ZONE
            ),
        )

    def test_permissions_are_rechecked_and_box_lookup_is_institution_scoped(self):
        stop = self.deactivate()
        selection = self.selection(stop, "cancel_deactivation")
        plan = plan_inactive_status_repair(**selection)
        with self.assertRaises(InactiveStatusRepairRefused) as foreign:
            plan_inactive_status_repair(
                **{
                    **selection,
                    "organization_id": Organization.objects.create(
                        name="Foreign lab"
                    ).pk,
                }
            )
        self.assertEqual(foreign.exception.code, "inactive_repair_not_found")
        self.membership.role = OrganizationMembership.Role.LAB_TECHNICIAN
        self.membership.save(update_fields=["role"])
        with self.assertRaises(InactiveStatusRepairRefused) as forbidden:
            apply_inactive_status_repair(
                **selection, expected_fingerprint=plan["fingerprint"]
            )
        self.assertEqual(forbidden.exception.code, "inactive_repair_forbidden")

    def test_platform_superuser_without_membership_keeps_the_admin_override(self):
        stop = self.deactivate()
        admin = get_user_model().objects.create_superuser(
            username="repair-platform", email="repair-platform@example.org"
        )
        selection = self.selection(stop, "cancel_deactivation")
        receipt = self.apply({**selection, "actor_id": admin.pk})
        self.assertEqual(receipt.user_id, admin.pk)

    def test_stale_evidence_and_receipt_failure_write_nothing(self):
        stop = self.deactivate()
        selection = self.selection(stop, "cancel_deactivation")
        plan = plan_inactive_status_repair(**selection)
        BoxLocation.objects.filter(pk=self.period.pk).update(notes="New evidence")
        with self.assertRaises(InactiveStatusRepairRefused) as stale:
            apply_inactive_status_repair(
                **selection, expected_fingerprint=plan["fingerprint"]
            )
        self.assertEqual(stale.exception.code, "inactive_repair_stale")
        plan = plan_inactive_status_repair(**selection)
        with patch(
            "apps.cultures.inactive_status_repairs.AuditLog.objects.create",
            side_effect=RuntimeError("receipt failed"),
        ):
            with self.assertRaisesMessage(RuntimeError, "receipt failed"):
                apply_inactive_status_repair(
                    **selection, expected_fingerprint=plan["fingerprint"]
                )
        self.box.refresh_from_db()
        self.period.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.INACTIVE)
        self.assertEqual(self.period.ends_at, instant(8))
        self.assertFalse(
            AuditLog.objects.filter(
                metadata__event="box_inactive_status_repaired"
            ).exists()
        )

    def test_transplant_after_new_end_refuses_without_mutating_the_event(self):
        stop = self.deactivate()
        transplant = SubcultureEvent.objects.create(
            parent_box=self.box, event_date=instant(12).date(), user=self.actor
        )
        with self.assertRaises(InactiveStatusRepairRefused) as refused:
            plan_inactive_status_repair(
                **self.selection(stop, "extend_to_date", end_on=instant(11).date())
            )
        self.assertEqual(refused.exception.code, "inactive_repair_transplant_conflict")
        self.assertEqual(refused.exception.blocking["transplant_id"], transplant.pk)
        transplant.refresh_from_db()
        self.assertEqual(transplant.event_date, instant(12).date())

    def test_merged_source_and_canonical_box_refused(self):
        stop = self.deactivate()
        alias = Box.objects.create(
            organization=self.org,
            strain=self.box.strain,
            global_code="ARP-LAB-1.002",
            box_number="002",
            status=Box.Status.INACTIVE,
            merged_into=self.box,
        )
        selection = self.selection(stop, "cancel_deactivation")
        with self.assertRaises(InactiveStatusRepairRefused) as source:
            plan_inactive_status_repair(**{**selection, "box_id": alias.pk})
        self.assertEqual(source.exception.code, "inactive_repair_not_found")
        with self.assertRaises(InactiveStatusRepairRefused) as target:
            plan_inactive_status_repair(**selection)
        self.assertEqual(target.exception.code, "inactive_repair_merged")

    def test_transferred_box_refused(self):
        stop = self.deactivate()
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.TRANSFERRED)
        with self.assertRaises(BoxTransferredError):
            plan_inactive_status_repair(**self.selection(stop, "cancel_deactivation"))
