"""HTTP API tests for applying an institutional Species AAA code change."""

import json
import uuid
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import IntegrityError
from django.test import override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.models import (
    BoxGlobalIdentity,
    BoxLabelPrintJob,
    BoxLocalIdAlias,
    new_box_global_identity,
)
from apps.cultures.qr import sync_box_qr_tag
from apps.taxonomy.models import (
    InstitutionSpecies,
    OrganizationSpeciesCode,
    Species,
    SpeciesCodeChangeRequest,
)
from apps.taxonomy.test_species_code_change_preview import SpeciesCodeChangePreviewBase


@override_settings(SECURE_SSL_REDIRECT=False)
class SpeciesCodeChangeApplyAPITests(SpeciesCodeChangePreviewBase):
    def setUp(self):
        super().setUp()
        self.global_identity = new_box_global_identity(
            BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
        )
        self.active = self.box("AAU-BRE-1.001", global_identity=self.global_identity)
        sync_box_qr_tag(self.active)
        self.empty_strain = self.owned_strain("AAU-KOB-2")

        self.reader = get_user_model().objects.create_user(
            username="reader-code-change", email="reader-code-change@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.a,
            user=self.reader,
            role=OrganizationMembership.Role.VIEWER,
        )
        self.tech = get_user_model().objects.create_user(
            username="tech-code-change", email="tech-code-change@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.a,
            user=self.tech,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )

    def preview_url(self, profile_pk=None):
        return reverse(
            "api_admin_institution_species_code_change_preview",
            args=[profile_pk or self.profile.pk],
        )

    def apply_url(self, profile_pk=None):
        return reverse(
            "api_admin_institution_species_code_change_apply",
            args=[profile_pk or self.profile.pk],
        )

    def fetch_preview(self, proposed="AUR", *, org=None, profile_pk=None):
        response = self.client.get(
            self.preview_url(profile_pk),
            {"proposed_code": proposed},
            **self.headers(org or self.a),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def post_apply(self, payload, *, org=None, profile_pk=None):
        return self.client.post(
            self.apply_url(profile_pk),
            json.dumps(payload),
            content_type="application/json",
            **self.headers(org or self.a),
        )

    def test_apply_success_idempotent_replay_and_downstream_consumers(self):
        self.client.force_login(self.admin)

        # Confirm label printed before apply: box is up to date.
        confirm = self.client.post(
            reverse("api_box_labels_printed"),
            json.dumps({"request_id": str(uuid.uuid4()), "box_ids": [self.active.pk]}),
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(confirm.status_code, 200, confirm.content)
        labels_before = self.client.get(
            reverse("api_box_list"), {"view": "labels"}, **self.headers(self.a)
        )
        self.assertEqual(labels_before.status_code, 200)
        row_before = next(
            row
            for row in labels_before.json()["results"]
            if row["id"] == self.active.pk
        )
        self.assertEqual(
            (row_before["to_print"], row_before["to_print_reason"]), (False, None)
        )
        print_jobs_before = BoxLabelPrintJob.objects.count()

        # Preview is read-only and returns the fingerprint needed for apply.
        preview = self.fetch_preview("AUR")
        self.assertTrue(preview["feasible"])
        request_id = str(uuid.uuid4())

        # A foreign organization_id in the body must be ignored; server auth decides.
        response = self.post_apply(
            {
                "request_id": request_id,
                "proposed_code": " aur ",
                "expected_plan_fingerprint": preview["plan_fingerprint"],
                "organization_id": self.b.pk,
            }
        )
        self.assertEqual(response.status_code, 201, response.content)
        body = response.json()
        self.assertFalse(body["replayed"])
        self.assertEqual(body["operation"], "species_code_change")
        self.assertEqual(body["organization_id"], self.a.pk)
        self.assertEqual(body["old_code"], "AAU")
        self.assertEqual(body["new_code"], "AUR")
        self.assertEqual(body["request_id"], request_id)
        self.assertEqual(
            body["boxes"],
            [
                {
                    "id": self.active.pk,
                    "old_local_id": "AAU-BRE-1.001",
                    "new_local_id": "AUR-BRE-1.001",
                }
            ],
        )

        # Idempotent replay returns 200 with the stored result and writes nothing new.
        audit_count = AuditLog.objects.count()
        replay = self.post_apply(
            {
                "request_id": request_id,
                "proposed_code": "AUR",
                "expected_plan_fingerprint": preview["plan_fingerprint"],
            }
        )
        self.assertEqual(replay.status_code, 200, replay.content)
        replay_body = replay.json()
        self.assertTrue(replay_body["replayed"])
        self.assertEqual(
            {k: v for k, v in replay_body.items() if k != "replayed"},
            {k: v for k, v in body.items() if k != "replayed"},
        )
        self.assertEqual(AuditLog.objects.count(), audit_count)
        self.assertEqual(SpeciesCodeChangeRequest.objects.count(), 1)

        # Old box code resolves on box-by-code, box search, and QR paths.
        by_old_code = self.client.get(
            reverse("api_box_detail_by_code", args=["AAU-BRE-1.001"]),
            **self.headers(self.a),
        )
        self.assertEqual(by_old_code.status_code, 200, by_old_code.content)
        self.assertEqual(
            (by_old_code.json()["id"], by_old_code.json()["global_code"]),
            (self.active.pk, "AUR-BRE-1.001"),
        )

        search_old_box = self.client.get(
            reverse("api_box_list"), {"q": "AAU-BRE-1.001"}, **self.headers(self.a)
        )
        self.assertEqual(search_old_box.status_code, 200)
        self.assertEqual(
            [row["id"] for row in search_old_box.json()["results"]], [self.active.pk]
        )

        # Old strain codes are reserved, not searchable (no strain alias system).
        search_old_strain = self.client.get(
            reverse("api_box_list"), {"q": "AAU-KOB-2"}, **self.headers(self.a)
        )
        self.assertEqual(search_old_strain.status_code, 200)
        self.assertEqual(search_old_strain.json()["results"], [])

        qr_resolve = self.client.get(
            reverse("api_box_global_id_resolve", args=[self.global_identity.global_id]),
            **self.headers(self.a),
        )
        self.assertEqual(qr_resolve.status_code, 200, qr_resolve.content)
        self.assertEqual(
            (qr_resolve.json()["id"], qr_resolve.json()["global_code"]),
            (self.active.pk, "AUR-BRE-1.001"),
        )

        qr_scan = self.client.post(
            reverse("api_box_global_scan", args=[self.global_identity.global_id]),
            **self.headers(self.a),
        )
        self.assertEqual(qr_scan.status_code, 201, qr_scan.content)
        self.assertEqual(
            (qr_scan.json()["id"], qr_scan.json()["global_code"]),
            (self.active.pk, "AUR-BRE-1.001"),
        )

        # Label print state marks renamed boxes as awaiting print; nothing printed automatically.
        labels_after = self.client.get(
            reverse("api_box_list"), {"view": "labels"}, **self.headers(self.a)
        )
        self.assertEqual(labels_after.status_code, 200)
        row_after = next(
            row for row in labels_after.json()["results"] if row["id"] == self.active.pk
        )
        self.assertEqual(
            (
                row_after["global_code"],
                row_after["to_print"],
                row_after["to_print_reason"],
            ),
            ("AUR-BRE-1.001", True, "code_changed"),
        )
        self.assertEqual(BoxLabelPrintJob.objects.count(), print_jobs_before)

        # Journal projects the audit row with the catalogue action code and species fact.
        journal = self.client.get(
            reverse("api_account_audit_journal"), **self.headers(self.a)
        )
        self.assertEqual(journal.status_code, 200, journal.content)
        entries = [
            row
            for row in journal.json()["results"]
            if row["action_code"] == "institution_species_code_changed"
        ]
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["group"], "references")
        self.assertEqual(
            entries[0]["sentence_key"], "auditActionInstitutionSpeciesCodeChangedText"
        )
        self.assertEqual(entries[0]["facts"], {"species": self.profile.scientific_name})

        # Post-apply box activity (whose own search_text carries only the new code)
        # must still be found when searching the journal by the old box code alias.
        weekday = self.client.patch(
            reverse("api_box_planned_weekday", args=[self.active.pk]),
            json.dumps({"planned_weekday": 2}),
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(weekday.status_code, 200, weekday.content)

        journal_by_old_code = self.client.get(
            reverse("api_account_audit_journal"),
            {"search": "AAU-BRE-1.001"},
            **self.headers(self.a),
        )
        self.assertEqual(
            journal_by_old_code.status_code, 200, journal_by_old_code.content
        )
        matched_actions = [
            row["action_code"] for row in journal_by_old_code.json()["results"]
        ]
        self.assertIn("box_planned_weekday_updated", matched_actions)

        # Searching in another institution must not match this institution's alias.
        other_admin = get_user_model().objects.create_user(
            username="other-admin-journal", email="other-admin-journal@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.b,
            user=other_admin,
            role=OrganizationMembership.Role.ADMIN,
        )
        self.client.force_login(other_admin)
        foreign_journal = self.client.get(
            reverse("api_account_audit_journal"),
            {"search": "AAU-BRE-1.001"},
            **self.headers(self.b),
        )
        self.assertEqual(foreign_journal.status_code, 200)
        self.assertEqual(foreign_journal.json()["results"], [])

    def test_conflicting_replay_of_same_request_id_returns_409(self):
        self.client.force_login(self.admin)
        preview = self.fetch_preview("AUR")
        request_id = str(uuid.uuid4())
        first = self.post_apply(
            {
                "request_id": request_id,
                "proposed_code": "AUR",
                "expected_plan_fingerprint": preview["plan_fingerprint"],
            }
        )
        self.assertEqual(first.status_code, 201)

        conflict = self.post_apply(
            {
                "request_id": request_id,
                "proposed_code": "AUB",
                "expected_plan_fingerprint": preview["plan_fingerprint"],
            }
        )
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(
            conflict.json()["code"], "species_code_change_request_conflict"
        )

    def test_stale_fingerprint_returns_409_and_writes_nothing(self):
        self.client.force_login(self.admin)
        preview = self.fetch_preview("AUR")
        # Change identity state after preview.
        self.box("AAU-BRE-1.002")

        response = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AUR",
                "expected_plan_fingerprint": preview["plan_fingerprint"],
            }
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "species_code_change_plan_changed")
        self.aaa.refresh_from_db()
        self.assertEqual(self.aaa.code, "AAU")
        self.assertFalse(SpeciesCodeChangeRequest.objects.exists())

    def test_blockers_and_collision_return_409_with_stable_codes(self):
        self.client.force_login(self.admin)

        # Validation blocker: unchanged code.
        unchanged_preview = self.fetch_preview("AAU")
        self.assertFalse(unchanged_preview["feasible"])
        unchanged = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AAU",
                "expected_plan_fingerprint": unchanged_preview["plan_fingerprint"],
            }
        )
        self.assertEqual(unchanged.status_code, 409)
        self.assertEqual(unchanged.json()["code"], "species_code_change_blocked")
        self.assertTrue(
            any(b["code"] == "code_unchanged" for b in unchanged.json()["blockers"])
        )

        # Collision blocker: code assigned to another species in the same institution.
        other_species = Species.objects.create(scientific_name="Chrysaora hysoscella")
        OrganizationSpeciesCode.objects.create(
            organization=self.a, species=other_species, code="CHY"
        )
        collision_preview = self.fetch_preview("CHY")
        self.assertFalse(collision_preview["feasible"])
        collision = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "CHY",
                "expected_plan_fingerprint": collision_preview["plan_fingerprint"],
            }
        )
        self.assertEqual(collision.status_code, 409)
        self.assertEqual(collision.json()["code"], "species_code_change_blocked")
        self.assertTrue(
            any(
                b["code"] == "code_assigned_in_institution"
                and b["category"] == "collision"
                for b in collision.json()["blockers"]
            )
        )
        self.assertFalse(SpeciesCodeChangeRequest.objects.exists())

    def test_non_admin_and_unauthenticated_are_forbidden(self):
        self.client.force_login(self.admin)
        preview = self.fetch_preview("AUR")
        payload = {
            "request_id": str(uuid.uuid4()),
            "proposed_code": "AUR",
            "expected_plan_fingerprint": preview["plan_fingerprint"],
        }

        self.client.logout()
        anon = self.post_apply(payload)
        self.assertEqual(anon.status_code, 403)

        for user in (self.reader, self.tech):
            with self.subTest(user=user.username):
                self.client.force_login(user)
                response = self.post_apply(payload)
                self.assertEqual(response.status_code, 403)

        self.aaa.refresh_from_db()
        self.assertEqual(self.aaa.code, "AAU")

    def test_wrong_institution_and_institution_isolation(self):
        # Set up org B with its own profile, code, strain, and box using the same AAA.
        profile_b = InstitutionSpecies.objects.create(
            organization=self.b,
            species=self.species,
            scientific_name="Aurelia aurita",
        )
        aaa_b = OrganizationSpeciesCode.objects.create(
            organization=self.b, species=self.species, code="AAU"
        )
        strain_b = self.owned_strain("AAU-EXT-9", organization=self.b)
        box_b = self.box("AAU-EXT-9.001", strain=strain_b, organization=self.b)

        self.client.force_login(self.admin)
        preview_a = self.fetch_preview("AUR")

        # Org A admin addressing org B's profile under org A header -> 404.
        wrong_profile = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AUR",
                "expected_plan_fingerprint": preview_a["plan_fingerprint"],
            },
            org=self.a,
            profile_pk=profile_b.pk,
        )
        self.assertEqual(wrong_profile.status_code, 404)
        self.assertEqual(wrong_profile.json()["code"], "not_found")

        # Org A admin addressing org B header -> 403.
        wrong_header = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AUR",
                "expected_plan_fingerprint": preview_a["plan_fingerprint"],
            },
            org=self.b,
            profile_pk=profile_b.pk,
        )
        self.assertEqual(wrong_header.status_code, 403)

        # Applying in org A leaves org B completely untouched.
        applied = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AUR",
                "expected_plan_fingerprint": preview_a["plan_fingerprint"],
            }
        )
        self.assertEqual(applied.status_code, 201)
        aaa_b.refresh_from_db()
        strain_b.refresh_from_db()
        box_b.refresh_from_db()
        self.assertEqual(aaa_b.code, "AAU")
        self.assertEqual(strain_b.code, "AAU-EXT-9")
        self.assertEqual(box_b.global_code, "AAU-EXT-9.001")

    def test_invalid_payloads_return_400(self):
        self.client.force_login(self.admin)
        for label, payload in (
            ("non-object", []),
            ("missing-fields", {}),
            (
                "bad-fingerprint-and-uuid",
                {
                    "proposed_code": "AUR",
                    "expected_plan_fingerprint": "short",
                    "request_id": "not-a-uuid",
                },
            ),
        ):
            with self.subTest(case=label):
                response = self.post_apply(payload)
                self.assertEqual(response.status_code, 400, response.content)

    def test_database_failure_rolls_back_aliases_codes_and_audit(self):
        self.client.force_login(self.admin)
        preview = self.fetch_preview("AUR")
        audits_before = AuditLog.objects.count()
        aliases_before = BoxLocalIdAlias.objects.count()

        with patch.object(
            AuditLog.objects,
            "create",
            side_effect=IntegrityError("simulated commit-boundary conflict"),
        ):
            response = self.post_apply(
                {
                    "request_id": str(uuid.uuid4()),
                    "proposed_code": "AUR",
                    "expected_plan_fingerprint": preview["plan_fingerprint"],
                }
            )

        self.assertEqual(response.status_code, 409)
        self.assertEqual(
            response.json()["code"], "species_code_change_database_conflict"
        )
        self.aaa.refresh_from_db()
        self.strain.refresh_from_db()
        self.active.refresh_from_db()
        self.assertEqual(self.aaa.code, "AAU")
        self.assertEqual(self.strain.code, "AAU-BRE-1")
        self.assertEqual(self.active.global_code, "AAU-BRE-1.001")
        self.assertEqual(AuditLog.objects.count(), audits_before)
        self.assertEqual(BoxLocalIdAlias.objects.count(), aliases_before)
        self.assertFalse(SpeciesCodeChangeRequest.objects.exists())

    def test_reverting_to_old_code_is_blocked_when_strains_or_boxes_were_renamed(self):
        self.client.force_login(self.admin)

        # 1. With a renamed strain and box, reverting AUR -> AAU is blocked by
        # both box_namespace_reserved and box_local_id_historically_reserved.
        forward = self.fetch_preview("AUR")
        self.assertTrue(forward["feasible"])
        applied = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AUR",
                "expected_plan_fingerprint": forward["plan_fingerprint"],
            }
        )
        self.assertEqual(applied.status_code, 201, applied.content)

        revert_preview = self.fetch_preview("AAU")
        self.assertFalse(revert_preview["feasible"])
        preview_blocker_codes = {b["code"] for b in revert_preview["blockers"]}
        self.assertIn("box_namespace_reserved", preview_blocker_codes)
        self.assertIn("box_local_id_historically_reserved", preview_blocker_codes)

        revert_apply = self.post_apply(
            {
                "request_id": str(uuid.uuid4()),
                "proposed_code": "AAU",
                "expected_plan_fingerprint": revert_preview["plan_fingerprint"],
            }
        )
        self.assertEqual(revert_apply.status_code, 409, revert_apply.content)
        self.assertEqual(revert_apply.json()["code"], "species_code_change_blocked")
        apply_blocker_codes = {b["code"] for b in revert_apply.json()["blockers"]}
        self.assertIn("box_namespace_reserved", apply_blocker_codes)
        self.assertIn("box_local_id_historically_reserved", apply_blocker_codes)
        self.aaa.refresh_from_db()
        self.assertEqual(self.aaa.code, "AUR")

        # 2. With a renamed strain and no boxes, reverting is still blocked by
        # box_namespace_reserved.
        strain_only_species = Species.objects.create(scientific_name="Rhizostoma pulmo")
        strain_only_profile = InstitutionSpecies.objects.create(
            organization=self.a,
            species=strain_only_species,
            scientific_name="Rhizostoma pulmo",
        )
        OrganizationSpeciesCode.objects.create(
            organization=self.a, species=strain_only_species, code="RPU"
        )
        self.owned_strain("RPU-BRE-1", species=strain_only_species)
        strain_only_forward = self.fetch_preview(
            "RHP", profile_pk=strain_only_profile.pk
        )
        self.assertTrue(strain_only_forward["feasible"])
        self.assertEqual(
            self.post_apply(
                {
                    "request_id": str(uuid.uuid4()),
                    "proposed_code": "RHP",
                    "expected_plan_fingerprint": strain_only_forward[
                        "plan_fingerprint"
                    ],
                },
                profile_pk=strain_only_profile.pk,
            ).status_code,
            201,
        )
        strain_only_revert = self.fetch_preview(
            "RPU", profile_pk=strain_only_profile.pk
        )
        self.assertFalse(strain_only_revert["feasible"])
        self.assertIn(
            "box_namespace_reserved",
            {b["code"] for b in strain_only_revert["blockers"]},
        )

        # 3. With 0 strains and 0 boxes, no reservation is written so reverting
        # remains feasible.
        empty_species = Species.objects.create(scientific_name="Chrysaora hysoscella")
        empty_profile = InstitutionSpecies.objects.create(
            organization=self.a,
            species=empty_species,
            scientific_name="Chrysaora hysoscella",
        )
        OrganizationSpeciesCode.objects.create(
            organization=self.a, species=empty_species, code="CHY"
        )
        empty_forward = self.fetch_preview("CHR", profile_pk=empty_profile.pk)
        self.assertTrue(empty_forward["feasible"])
        self.assertEqual(
            self.post_apply(
                {
                    "request_id": str(uuid.uuid4()),
                    "proposed_code": "CHR",
                    "expected_plan_fingerprint": empty_forward["plan_fingerprint"],
                },
                profile_pk=empty_profile.pk,
            ).status_code,
            201,
        )
        empty_revert = self.fetch_preview("CHY", profile_pk=empty_profile.pk)
        self.assertTrue(empty_revert["feasible"])
        self.assertEqual(empty_revert["blockers"], [])
