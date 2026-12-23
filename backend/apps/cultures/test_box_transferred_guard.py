"""Every writer refuses a transferred Box with one 409 code and writes nothing.

Nothing sets the transferred status yet: the fixture reaches it through the
ORM after a real history (record, move, DNA validation, deactivation).
"""

import uuid
from datetime import timedelta
from io import StringIO
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.core.management import CommandError, call_command
from django.db import transaction
from django.test import TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .box_donation import _source_box
from .box_ownership import enroll_origin_box
from .dna_validation import mutate_dna_validation
from .models import (
    Box,
    BoxDnaValidation,
    BoxDonationProposal,
    BoxGlobalIdentity,
    BoxLabelPrintJob,
    BoxLabelPrintState,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    BoxOwnershipEpisode,
    BoxPlannedWeekdayChange,
    HistoricalBoxMovement,
    SubcultureAllocation,
    SubcultureEvent,
    ThermalZone,
    new_box_global_identity,
)
from .movement_removals import apply_movement_removal_plan, build_movement_removal_plan
from .polyp_state import resolve_current_polyp_state
from .services import deactivate_box, move_box_to_thermal_zone
from .transferred_boxes import BOX_TRANSFERRED, BoxTransferredError

SNAPSHOT_MODELS = (
    Box,
    BiologicalMeasurement,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    BoxDnaValidation,
    BoxLabelPrintJob,
    BoxLabelPrintState,
    BoxPlannedWeekdayChange,
    SubcultureEvent,
    SubcultureAllocation,
    BoxLineage,
    BoxDonationProposal,
    BoxOwnershipEpisode,
    AuditLog,
)


class TransferredBoxFixture:
    def setUp(self):
        super().setUp()
        self.org = Organization.objects.create(name="Transferred guard QA")
        self.admin = get_user_model().objects.create_user(
            username="transferred-admin", email="transferred-admin@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.org,
            user=self.admin,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(
            scientific_name="Aurelia transferred", genus_species_code="ATR"
        )
        self.strain = Strain.objects.create(
            organization=self.org, species=species, code="ATR-QA-1", number=1
        )
        self.zone_a, self.zone_b = [
            ThermalZone.objects.create(organization=self.org, name=name)
            for name in ("Zone A", "Zone B")
        ]
        self.box = self.make_box("001", self.zone_a)
        self.measurement = BiologicalMeasurement.objects.create(
            box=self.box,
            user=self.admin,
            measured_on=timezone.localdate() - timedelta(days=20),
            polyp_count=0,
            ephyrae_count=0,
        )
        self.movement = move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone_b,
            moved_at=timezone.now() - timedelta(days=10),
            user=self.admin,
            notes="Synthetic move",
        )
        self.validation = mutate_dna_validation(
            user=self.admin,
            organization=self.org,
            box_id=self.box.pk,
            operation="add",
            data={"evidence_url": "https://example.org/dna/transferred"},
        )
        deactivate_box(box=self.box, user=self.admin, reason="Synthetic handover")
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.TRANSFERRED)
        self.box.refresh_from_db()
        # An ordinary active neighbour proves batches write nothing either.
        self.other = self.make_box("002", self.zone_a)

    def make_box(self, number, zone):
        box = Box.objects.create(
            organization=self.org,
            strain=self.strain,
            global_code=f"ATR-QA-1.{number}",
            box_number=number,
            thermal_zone=zone,
            entered_on=timezone.localdate() - timedelta(days=60),
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        BoxLocation.objects.create(
            box=box, thermal_zone=zone, starts_at=timezone.now() - timedelta(days=60)
        )
        return box

    def snapshot(self):
        return {
            model.__name__: list(model.objects.order_by("pk").values())
            for model in SNAPSHOT_MODELS
        }


@override_settings(SECURE_SSL_REDIRECT=False)
class TransferredBoxWriteMatrixTests(TransferredBoxFixture, TestCase):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}

    def assert_refused(self, method, name, args, payload):
        before = self.snapshot()
        response = getattr(self.client, method)(
            reverse(name, args=args),
            payload,
            content_type="application/json",
            **self.headers,
        )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["code"], BOX_TRANSFERRED)
        self.assertTrue(response.json()["detail"])
        self.assertEqual(self.snapshot(), before)

    def test_every_http_writer_refuses_with_one_code_and_writes_nothing(self):
        box = self.box.pk
        today = timezone.localdate().isoformat()
        cases = {
            "record entry": (
                "post",
                "api_box_measurements",
                [box],
                {"measured_on": today, "polyp_count": 0, "ephyrae_count": 0},
            ),
            "record correction": (
                "patch",
                "api_box_measurement_detail",
                [box, self.measurement.pk],
                {"polyp_count": 0, "notes": "Corrected"},
            ),
            "move": (
                "post",
                "api_box_move",
                [box],
                {"expected_thermal_zone_id": None, "thermal_zone_id": self.zone_a.pk},
            ),
            "past movement insertion": (
                "post",
                "api_box_movement_insert",
                [box],
                {
                    "date": (timezone.localdate() - timedelta(days=15)).isoformat(),
                    "to_thermal_zone_id": self.zone_a.pk,
                    "expected_revision": self.box.movement_history_revision,
                },
            ),
            "movement correction": (
                "patch",
                "api_box_movement_detail",
                [box, self.movement.pk],
                {"expected_revision": self.movement.revision, "notes": "Corrected"},
            ),
            "deactivation": ("post", "api_box_deactivate", [box], {"reason": "Stop"}),
            "reactivation": (
                "post",
                "api_box_activate",
                [box],
                {"thermal_zone_id": self.zone_a.pk},
            ),
            "qualification": (
                "post",
                "api_box_qualify",
                [box],
                {"target_status": "inactive", "reason_missing_from_history": True},
            ),
            "initial location": (
                "post",
                "api_admin_box_initial_location",
                [box],
                {"thermal_zone_id": self.zone_a.pk},
            ),
            "planned weekday": (
                "patch",
                "api_box_planned_weekday",
                [box],
                {"planned_weekday": 3},
            ),
            "bulk planned weekday": (
                "post",
                "api_box_bulk_planned_weekday",
                [],
                {"box_ids": [self.other.pk, box], "planned_weekday": 3},
            ),
            "subculture": (
                "post",
                "api_box_subcultures",
                [box],
                {
                    "expected_current_state_revision": resolve_current_polyp_state(
                        self.box
                    )["revision"],
                    "children": [{"thermal_zone_id": self.zone_a.pk}],
                },
            ),
            "DNA validation update": (
                "patch",
                "api_box_dna_validation",
                [box],
                {
                    "evidence_url": "https://example.org/dna/other",
                    "expected_revision": self.validation.revision,
                },
            ),
            "DNA validation revocation": (
                "post",
                "api_box_dna_validation_revoke",
                [box],
                {"expected_revision": self.validation.revision},
            ),
            "box details": (
                "patch",
                "api_box_details",
                [box],
                {"notes": "Edited", "expected": {"notes": self.box.notes}},
            ),
            "label confirmation": (
                "post",
                "api_box_labels_printed",
                [],
                {"request_id": str(uuid.uuid4()), "box_ids": [self.other.pk, box]},
            ),
        }
        for label, (method, name, args, payload) in cases.items():
            with self.subTest(writer=label):
                self.assert_refused(method, name, args, payload)

    def test_dna_validation_add_is_refused(self):
        BoxDnaValidation.objects.filter(pk=self.validation.pk).update(
            revoked_at=timezone.now(), revoked_by=self.admin
        )
        self.assert_refused(
            "post",
            "api_box_dna_validation",
            [self.box.pk],
            {"evidence_url": "https://example.org/dna/new"},
        )

    def test_batch_qualification_reports_a_per_box_failure(self):
        Box.objects.filter(pk=self.other.pk).update(status=Box.Status.PENDING_REVIEW)
        response = self.client.post(
            reverse("api_admin_box_inventory_batch_qualify"),
            {
                "box_ids": [self.box.pk],
                "target_status": "inactive",
                "reason_missing_from_history": True,
            },
            content_type="application/json",
            **self.headers,
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["success_count"], 0)
        self.assertEqual(response.json()["failures"][0]["code"], BOX_TRANSFERRED)
        self.assertEqual(Box.objects.get(pk=self.box.pk).status, Box.Status.TRANSFERRED)

    def test_read_only_roles_keep_their_own_refusal(self):
        viewer = get_user_model().objects.create_user(
            username="transferred-viewer", email="transferred-viewer@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.org,
            user=viewer,
            role=OrganizationMembership.Role.VIEWER,
        )
        self.client.force_login(viewer)
        response = self.client.patch(
            reverse(
                "api_box_measurement_detail", args=[self.box.pk, self.measurement.pk]
            ),
            {"polyp_count": 0},
            content_type="application/json",
            **self.headers,
        )
        self.assertEqual(response.status_code, 403)

    def test_box_page_capabilities_offer_no_write(self):
        response = self.client.get(
            reverse("api_box_detail", args=[self.box.pk]), **self.headers
        )
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], Box.Status.TRANSFERRED)
        self.assertIs(data["can_create_measurement"], False)
        self.assertIs(data["can_edit_dna_validation"], False)
        self.assertIs(data["can_edit_details"], False)
        records = self.client.get(
            reverse("api_box_measurements", args=[self.box.pk]), **self.headers
        ).json()["results"]
        self.assertEqual(
            [(row["can_edit"], row["edit_restriction"]) for row in records],
            [(False, BOX_TRANSFERRED)],
        )


class TransferredBoxServiceWriterTests(TransferredBoxFixture, TestCase):
    def test_movement_removal_plan_and_apply_refuse(self):
        before = self.snapshot()
        with self.assertRaises(BoxTransferredError):
            build_movement_removal_plan(
                box_id=self.box.pk,
                movement_ids=[self.movement.pk, self.movement.pk + 1],
                reason="Synthetic",
                actor_id=self.admin.pk,
            )
        with self.assertRaises(BoxTransferredError):
            apply_movement_removal_plan(
                box_id=self.box.pk,
                movement_ids=[self.movement.pk, self.movement.pk + 1],
                reason="Synthetic",
                actor_id=self.admin.pk,
                expected_fingerprint="0" * 64,
            )
        with self.assertRaisesRegex(CommandError, BOX_TRANSFERRED):
            call_command(
                "remove_erroneous_box_movements",
                "--box",
                str(self.box.pk),
                "--movements",
                str(self.movement.pk),
                str(self.movement.pk + 1),
                "--reason",
                "Synthetic",
                "--actor",
                str(self.admin.pk),
                stdout=StringIO(),
            )
        self.assertEqual(self.snapshot(), before)

    def test_donation_proposal_refuses_under_the_box_lock(self):
        with self.assertRaises(BoxTransferredError), transaction.atomic():
            _source_box(self.org, self.box.pk, lock=True)

    def test_inventory_initialization_refuses(self):
        before = self.snapshot()
        out = StringIO()
        call_command(
            "initialize_box_inventory",
            "--organization-id",
            str(self.org.pk),
            stdout=out,
        )
        text = out.getvalue()
        count = next(line for line in text.splitlines() if "--expected-count" in line)
        args = count.split("Apply with ", 1)[1].rstrip(".").split()
        with self.assertRaisesRegex(CommandError, BOX_TRANSFERRED):
            call_command("initialize_box_inventory", *args, stdout=StringIO())
        self.assertEqual(self.snapshot(), before)


@override_settings(SECURE_SSL_REDIRECT=False)
class ClosedEpisodeDefenseTests(TestCase):
    """A row whose latest ownership episode ended is refused even if active."""

    def test_write_on_a_row_that_no_longer_holds_the_box_is_refused(self):
        org_a = Organization.objects.create(name="Closed episode A", slug="closed-a")
        org_b = Organization.objects.create(name="Closed episode B", slug="closed-b")
        admin = get_user_model().objects.create_user(
            username="closed-admin", email="closed-admin@example.org"
        )
        OrganizationMembership.objects.create(
            organization=org_a, user=admin, role=OrganizationMembership.Role.ADMIN
        )
        species = Species.objects.create(scientific_name="Aurelia closed episode")
        strain = Strain.objects.create(
            organization=org_a, species=species, code="ACE-QA"
        )
        zone_a, zone_b = [
            ThermalZone.objects.create(organization=org_a, name=name)
            for name in ("A", "B")
        ]
        box = Box.objects.create(
            organization=org_a,
            strain=strain,
            global_code="ACE-QA.001",
            box_number="001",
            thermal_zone=zone_a,
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        BoxLocation.objects.create(
            box=box, thermal_zone=zone_a, starts_at=timezone.now() - timedelta(days=5)
        )
        received = Box.objects.create(
            organization=org_b,
            strain=strain,
            global_code="ACE-QB.001",
            box_number="001",
            global_identity_id=box.global_identity_id,
        )
        first = enroll_origin_box(organization=org_a, box=box)
        at = timezone.now() - timedelta(days=1)
        with transaction.atomic():
            first.ended_at = at
            first.save(update_fields=["ended_at"])
            BoxOwnershipEpisode.objects.create(
                identity=first.identity,
                sequence=2,
                organization=org_b,
                local_box=received,
                started_at=at,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        self.client.force_login(admin)
        audits = AuditLog.objects.count()
        response = self.client.post(
            reverse("api_box_move", args=[box.pk]),
            {"expected_thermal_zone_id": zone_a.pk, "thermal_zone_id": zone_b.pk},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(org_a.pk),
        )
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["code"], BOX_TRANSFERRED)
        self.assertEqual(AuditLog.objects.count(), audits)
        self.assertEqual(Box.objects.get(pk=box.pk).thermal_zone_id, zone_a.pk)
