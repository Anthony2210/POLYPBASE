from datetime import datetime
from datetime import timezone as dt_timezone
from io import StringIO
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.test import TestCase

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditJournalProjection, AuditLog
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import (
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ThermalZone,
)
from .box_history import box_history
from .effective_history_sources import load_box_source_history
from .data_health_history import (
    check_audit_dangling_location_reference,
    check_audit_dangling_movement_reference,
)
from .movement_removals import (
    MovementRemovalRefused,
    apply_movement_removal_plan,
    build_movement_removal_plan,
)
from .services import move_box_to_thermal_zone


class MovementRemovalPlanTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.actor = user_model.objects.create_user(
            username="removal_operator", email="removal-operator@example.test"
        )
        self.foreign_actor = user_model.objects.create_user(
            username="foreign_operator", email="foreign-operator@example.test"
        )
        self.organization = Organization.objects.create(name="Removal test institution")
        self.foreign_organization = Organization.objects.create(
            name="Other test institution"
        )
        OrganizationMembership.objects.create(
            user=self.actor,
            organization=self.organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
            is_active=True,
        )
        OrganizationMembership.objects.create(
            user=self.foreign_actor,
            organization=self.foreign_organization,
            role=OrganizationMembership.Role.ADMIN,
            is_active=True,
        )
        species = Species.objects.create(
            scientific_name="Synthetic removal species", genus_species_code="SRS"
        )
        strain = Strain.objects.create(
            species=species,
            organization=self.organization,
            code="SRS-LAB-1",
            number=1,
            origin_code="LAB",
        )
        self.zone_a = ThermalZone.objects.create(
            organization=self.organization, name="Synthetic origin zone"
        )
        self.zone_b = ThermalZone.objects.create(
            organization=self.organization, name="Synthetic middle zone"
        )
        self.zone_c = ThermalZone.objects.create(
            organization=self.organization, name="Synthetic final zone"
        )
        self.box = Box.objects.create(
            organization=self.organization,
            global_code="SRS-LAB-1.001",
            box_number="001",
            strain=strain,
            thermal_zone=self.zone_a,
        )
        self.start = datetime(2026, 6, 1, 9, tzinfo=dt_timezone.utc)
        self.initial_period = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone_a, starts_at=self.start
        )
        self.first = self._move(self.zone_b, 2026, 7, 1)
        self.second = self._move(self.zone_a, 2026, 7, 11)

    def _move(self, destination, year, month, day):
        return move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=destination,
            moved_at=datetime(year, month, day, 9, tzinfo=dt_timezone.utc),
            user=self.actor,
            notes="Synthetic movement note",
        )

    def _plan(self, *, box_id=None, movements=None, actor_id=None):
        return build_movement_removal_plan(
            box_id=box_id or self.box.pk,
            movement_ids=movements or [self.first.pk, self.second.pk],
            reason="Synthetic entry was recorded in error",
            actor_id=actor_id or self.actor.pk,
        )

    def test_round_trip_plan_is_read_only_and_fingerprinted(self):
        before = {
            "box": list(Box.objects.filter(pk=self.box.pk).values()),
            "periods": list(
                BoxLocation.objects.filter(box=self.box).order_by("pk").values()
            ),
            "movements": list(
                BoxMovement.objects.filter(box=self.box).order_by("pk").values()
            ),
            "audits": list(
                AuditLog.objects.filter(organization=self.organization).values()
            ),
        }
        plan = self._plan()
        self.assertEqual(plan["movement_ids"], [self.first.pk, self.second.pk])
        self.assertEqual(len(plan["periods_before"]), 3)
        self.assertEqual(len(plan["periods_after"]), 1)
        self.assertEqual(len(plan["fingerprint"]), 64)
        self.assertEqual(
            before,
            {
                "box": list(Box.objects.filter(pk=self.box.pk).values()),
                "periods": list(
                    BoxLocation.objects.filter(box=self.box).order_by("pk").values()
                ),
                "movements": list(
                    BoxMovement.objects.filter(box=self.box).order_by("pk").values()
                ),
                "audits": list(
                    AuditLog.objects.filter(organization=self.organization).values()
                ),
            },
        )

    def test_plan_references_movement_and_all_period_reference_shapes(self):
        movement_audit = AuditLog.objects.create(
            organization=self.organization,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            metadata={"movement_id": self.first.pk},
        )
        period_audits = [
            AuditLog.objects.create(
                organization=self.organization,
                action=AuditLog.Action.UPDATE,
                object_type="box",
                object_id=self.box.global_code,
                metadata=metadata,
            )
            for metadata in (
                {"origin_location_id": self.initial_period.pk},
                {"destination_location_id": self.first.destination_location_id},
                {"closed_location_ids": [self.initial_period.pk]},
                {"legacy_closed_location_ids": [self.first.destination_location_id]},
            )
        ]

        plan = self._plan()

        self.assertTrue(
            {movement_audit.pk, *(audit.pk for audit in period_audits)}
            <= set(plan["referencing_audit_ids"])
        )

    def test_nonconsecutive_selection_is_refused(self):
        self._move(self.zone_c, 2026, 7, 21)
        fourth = self._move(self.zone_a, 2026, 7, 31)
        with self.assertRaisesMessage(MovementRemovalRefused, "not consecutive"):
            self._plan(movements=[self.first.pk, fourth.pk])

    def test_non_round_trip_is_refused(self):
        self.second.to_thermal_zone = self.zone_c
        self.second.save()
        with self.assertRaisesMessage(
            MovementRemovalRefused, "do not form a round trip"
        ):
            self._plan()

    def test_lifecycle_event_inside_interval_is_refused(self):
        AuditLog.objects.create(
            organization=self.organization,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            created_at=datetime(2026, 7, 5, 9, tzinfo=dt_timezone.utc),
            metadata={
                "box_id": self.box.pk,
                "transition": "active->inactive",
                "changed_at": datetime(
                    2026, 7, 5, 9, tzinfo=dt_timezone.utc
                ).isoformat(),
            },
        )
        with self.assertRaisesMessage(MovementRemovalRefused, "Lifecycle audit"):
            self._plan()

    def test_unrelated_period_boundary_inside_interval_is_refused(self):
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone_c,
            starts_at=datetime(2026, 7, 5, 9, tzinfo=dt_timezone.utc),
            ends_at=datetime(2026, 7, 6, 9, tzinfo=dt_timezone.utc),
        )
        with self.assertRaisesMessage(MovementRemovalRefused, "period boundary"):
            self._plan()

    def test_historical_movement_protecting_a_period_is_refused(self):
        HistoricalBoxMovement.objects.create(
            box=self.box,
            iso_year=2026,
            iso_week=27,
            from_thermal_zone=self.zone_a,
            to_thermal_zone=self.zone_b,
            origin_location=self.initial_period,
            destination_location=self.first.destination_location,
            candidate_key="a" * 64,
            plan_fingerprint="b" * 64,
            accepted_by=self.actor,
        )
        with self.assertRaisesMessage(
            MovementRemovalRefused, "HistoricalBoxMovement protects"
        ):
            self._plan()

    def test_actor_from_another_institution_is_refused(self):
        with self.assertRaisesMessage(MovementRemovalRefused, "lab write rights"):
            self._plan(actor_id=self.foreign_actor.pk)

    def test_box_from_another_institution_is_not_accessible_to_actor(self):
        foreign_species = Species.objects.create(
            scientific_name="Synthetic foreign removal species",
            genus_species_code="SFR",
        )
        foreign_strain = Strain.objects.create(
            species=foreign_species,
            organization=self.foreign_organization,
            code="SFR-OTHER-1",
            number=1,
            origin_code="OTHER",
        )
        foreign_zone = ThermalZone.objects.create(
            organization=self.foreign_organization, name="Synthetic foreign zone"
        )
        foreign_box = Box.objects.create(
            organization=self.foreign_organization,
            global_code="SFR-OTHER-1.001",
            box_number="001",
            strain=foreign_strain,
            thermal_zone=foreign_zone,
        )
        with self.assertRaisesMessage(MovementRemovalRefused, "actor must"):
            self._plan(box_id=foreign_box.pk)

    def test_reason_uses_the_shared_240_character_limit(self):
        valid = build_movement_removal_plan(
            box_id=self.box.pk,
            movement_ids=[self.first.pk, self.second.pk],
            reason="r" * 240,
            actor_id=self.actor.pk,
        )
        self.assertEqual(len(valid["reason"]), 240)
        with self.assertRaisesMessage(MovementRemovalRefused, "at most 240"):
            build_movement_removal_plan(
                box_id=self.box.pk,
                movement_ids=[self.first.pk, self.second.pk],
                reason="r" * 241,
                actor_id=self.actor.pk,
            )

    def test_apply_failure_after_writes_rolls_back_everything(self):
        before = {
            "box": list(Box.objects.filter(pk=self.box.pk).values()),
            "periods": list(
                BoxLocation.objects.filter(box=self.box).order_by("pk").values()
            ),
            "movements": list(
                BoxMovement.objects.filter(box=self.box).order_by("pk").values()
            ),
            "audits": list(
                AuditLog.objects.filter(organization=self.organization)
                .order_by("pk")
                .values()
            ),
            "journal": list(AuditJournalProjection.objects.order_by("pk").values()),
        }
        plan = self._plan()

        with patch(
            "apps.cultures.movement_removals.ensure_journal_projections",
            side_effect=RuntimeError("synthetic projection failure"),
        ):
            with self.assertRaisesMessage(RuntimeError, "synthetic projection failure"):
                apply_movement_removal_plan(
                    box_id=self.box.pk,
                    movement_ids=[self.first.pk, self.second.pk],
                    reason="Synthetic entry was recorded in error",
                    actor_id=self.actor.pk,
                    expected_fingerprint=plan["fingerprint"],
                )

        after = {
            "box": list(Box.objects.filter(pk=self.box.pk).values()),
            "periods": list(
                BoxLocation.objects.filter(box=self.box).order_by("pk").values()
            ),
            "movements": list(
                BoxMovement.objects.filter(box=self.box).order_by("pk").values()
            ),
            "audits": list(
                AuditLog.objects.filter(organization=self.organization)
                .order_by("pk")
                .values()
            ),
            "journal": list(AuditJournalProjection.objects.order_by("pk").values()),
        }
        self.assertEqual(after, before)

    def test_apply_merges_periods_keeps_current_location_and_refreshes_audits(self):
        plan = self._plan()
        self.box.refresh_from_db()
        original_box_zone_id = self.box.thermal_zone_id
        original_revision = self.box.movement_history_revision
        original_movement_audits = list(
            AuditLog.objects.filter(
                metadata__movement_id__in=[self.first.pk, self.second.pk]
            )
            .order_by("pk")
            .values_list("pk", flat=True)
        )
        result = apply_movement_removal_plan(
            box_id=self.box.pk,
            movement_ids=[self.first.pk, self.second.pk],
            reason="Synthetic entry was recorded in error",
            actor_id=self.actor.pk,
            expected_fingerprint=plan["fingerprint"],
        )
        self.box.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, original_box_zone_id)
        self.assertGreater(self.box.movement_history_revision, original_revision)
        self.assertFalse(
            BoxMovement.objects.filter(pk__in=[self.first.pk, self.second.pk]).exists()
        )
        self.assertEqual(BoxLocation.objects.filter(box=self.box).count(), 1)
        merged = BoxLocation.objects.get(box=self.box)
        self.assertEqual(merged.pk, self.initial_period.pk)
        self.assertIsNone(merged.ends_at)
        self.assertEqual(result["projected_count"], 2)
        self.assertEqual(
            AuditJournalProjection.objects.filter(
                audit_id__in=result["audit_ids"]
            ).count(),
            2,
        )
        removal_audits = list(
            AuditLog.objects.filter(pk__in=result["audit_ids"]).order_by("pk")
        )
        self.assertEqual(
            [audit.metadata["movement_id"] for audit in removal_audits],
            [self.first.pk, self.second.pk],
        )
        self.assertTrue(
            all(audit.metadata["movement_snapshot"] for audit in removal_audits)
        )
        self.assertTrue(
            all(audit.metadata["period_changes"] for audit in removal_audits)
        )
        self.assertTrue(
            all(
                audit.metadata["plan_fingerprint"] == plan["fingerprint"]
                for audit in removal_audits
            )
        )
        self.assertTrue(
            AuditLog.objects.filter(pk__in=original_movement_audits).exists()
        )
        history = box_history(box=self.box, user=self.actor)
        self.assertFalse(
            any(event["kind"] == "movement" for event in history["events"])
        )
        source = load_box_source_history(
            organization_id=self.organization.pk, box_id=self.box.pk
        )
        self.assertFalse(
            any(
                source_ref.source == "box_movement"
                for event in source.events
                for source_ref in event.sources
            )
        )
        self.assertEqual(
            check_audit_dangling_movement_reference(
                organization_id=self.organization.pk, example_limit=10
            ).count,
            0,
        )
        self.assertEqual(
            check_audit_dangling_location_reference(
                organization_id=self.organization.pk, example_limit=10
            ).count,
            0,
        )

    def test_wrong_fingerprint_is_refused_without_deleting_rows(self):
        plan = self._plan()
        with self.assertRaisesMessage(MovementRemovalRefused, "wrong or stale"):
            apply_movement_removal_plan(
                box_id=self.box.pk,
                movement_ids=[self.first.pk, self.second.pk],
                reason="Synthetic entry was recorded in error",
                actor_id=self.actor.pk,
                expected_fingerprint="0" * 64,
            )
        self.assertTrue(
            BoxMovement.objects.filter(pk__in=plan["movement_ids"]).exists()
        )

    def test_stale_fingerprint_is_refused_without_deleting_rows(self):
        plan = self._plan()
        self.first.notes = "Changed after the plan"
        self.first.save(update_fields=["notes"])
        with self.assertRaisesMessage(MovementRemovalRefused, "wrong or stale"):
            apply_movement_removal_plan(
                box_id=self.box.pk,
                movement_ids=[self.first.pk, self.second.pk],
                reason="Synthetic entry was recorded in error",
                actor_id=self.actor.pk,
                expected_fingerprint=plan["fingerprint"],
            )
        self.assertTrue(
            BoxMovement.objects.filter(pk__in=plan["movement_ids"]).exists()
        )

    def test_box_code_change_after_plan_is_stale(self):
        plan = self._plan()
        Box.objects.filter(pk=self.box.pk).update(previous_global_code="SRS-OLD-1.001")

        with self.assertRaisesMessage(MovementRemovalRefused, "wrong or stale"):
            apply_movement_removal_plan(
                box_id=self.box.pk,
                movement_ids=[self.first.pk, self.second.pk],
                reason="Synthetic entry was recorded in error",
                actor_id=self.actor.pk,
                expected_fingerprint=plan["fingerprint"],
            )
        self.assertTrue(
            BoxMovement.objects.filter(pk__in=[self.first.pk, self.second.pk]).exists()
        )

    def test_management_command_defaults_to_a_read_only_plan(self):
        output = StringIO()
        call_command(
            "remove_erroneous_box_movements",
            box=self.box.pk,
            movements=[str(self.first.pk), str(self.second.pk)],
            reason="Synthetic entry was recorded in error",
            actor=self.actor.pk,
            stdout=output,
        )
        self.assertIn("Plan fingerprint:", output.getvalue())
        self.assertIn("Read-only plan only", output.getvalue())
        self.assertEqual(BoxMovement.objects.filter(box=self.box).count(), 2)
