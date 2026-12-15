"""Checking an institution Species on WoRMS and applying a confirmed accepted name.

WoRMS is always mocked: no test opens a network connection.
"""

import json
import re
import socket
from unittest.mock import patch
from urllib.error import URLError

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.db import connection
from django.db.migrations.exceptions import IrreversibleError
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.journal_projection import _classification
from apps.audit.models import AuditLog
from apps.cultures.models import Box
from apps.organizations.models import Organization
from config.migration_test_utils import MigrationExecutor

from .institution_species_services import InstitutionSpeciesConflict
from .models import (
    InstitutionSpecies,
    InstitutionSpeciesPreviousName,
    OrganizationSpeciesCode,
    Species,
    Strain,
)
from .test_admin_species_catalog import FakeResponse, worms_record
from .test_institution_species_api import _snapshot
from .test_species_review_regressions import SpeciesReviewTransactionTestCase

CHECK_URL = "api_admin_institution_species_worms_check"
APPLY_URL = "api_admin_institution_species_worms_name"
LIST_URL = "api_admin_institution_species"
WORMS_SEARCH_URL = "api_admin_worms_search"

OLD_ID, NEW_ID = 1_000_300, 1_000_301
OLD_NAME, NEW_NAME = "Chrysaora isosceles", "Chrysaora hysoscella"


def worms_router(records):
    """Fake urlopen answering by AphiaID; a missing ID is WoRMS's 204."""

    def urlopen(request, timeout=None):
        match = re.search(r"/AphiaRecordByAphiaID/(\d+)$", request.full_url)
        if match is None:
            raise AssertionError(f"Unexpected WoRMS URL {request.full_url}")
        record = records.get(int(match.group(1)))
        if isinstance(record, Exception):
            raise record
        if record is None:
            return FakeResponse(b"", status=204)
        return FakeResponse(record)

    return urlopen


SYNONYM = worms_record(
    OLD_ID, OLD_NAME, status="unaccepted", valid_id=NEW_ID, valid_name=NEW_NAME
)
ACCEPTED = worms_record(NEW_ID, NEW_NAME)


class WormsRefreshBase(TestCase):
    def setUp(self):
        self.a = Organization.objects.create(name="Institution A")
        self.b = Organization.objects.create(name="Institution B")
        users = get_user_model().objects
        self.admin = users.create_user(
            username="wr_admin", email="wr_a@example.org", password="secret"
        )
        self.b_admin = users.create_user(
            username="wr_b_admin", email="wr_b@example.org", password="secret"
        )
        self.tech = users.create_user(
            username="wr_tech", email="wr_t@example.org", password="secret"
        )
        self.viewer = users.create_user(
            username="wr_viewer", email="wr_v@example.org", password="secret"
        )
        for user, organization, role in (
            (self.admin, self.a, OrganizationMembership.Role.ADMIN),
            (self.b_admin, self.b, OrganizationMembership.Role.ADMIN),
            (self.tech, self.a, OrganizationMembership.Role.LAB_TECHNICIAN),
            (self.viewer, self.a, OrganizationMembership.Role.VIEWER),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=organization, role=role
            )
        self.shared = Species.objects.create(scientific_name=OLD_NAME)
        self.profile = InstitutionSpecies.objects.create(
            organization=self.a,
            species=self.shared,
            scientific_name=OLD_NAME,
            worms_aphia_id=OLD_ID,
        )
        self.code = OrganizationSpeciesCode.objects.create(
            organization=self.a, species=self.shared, code="CIS"
        )
        self.strain = Strain.objects.create(
            species=self.shared,
            organization=self.a,
            code="CIS-FRA-1",
            number=1,
            origin_code="FRA",
        )
        Box.objects.create(
            organization=self.a,
            strain=self.strain,
            global_code="CIS-FRA-1.001",
            box_number="001",
        )

    def headers(self, organization):
        return {"HTTP_X_ORGANIZATION_ID": str(organization.pk)}

    def check(self, organization=None, user=None, pk=None):
        organization = organization or self.a
        self.client.force_login(user or self.admin)
        return self.client.get(
            reverse(CHECK_URL, args=[pk or self.profile.pk]),
            **self.headers(organization),
        )

    def apply(self, payload=None, organization=None, user=None, pk=None):
        organization = organization or self.a
        self.client.force_login(user or self.admin)
        payload = (
            payload
            if payload is not None
            else {
                "expected_revision": 1,
                "scientific_name": NEW_NAME,
                "worms_aphia_id": NEW_ID,
            }
        )
        return self.client.post(
            reverse(APPLY_URL, args=[pk or self.profile.pk]),
            data=json.dumps(payload),
            content_type="application/json",
            **self.headers(organization),
        )


@patch("apps.taxonomy.worms.urlopen")
class WormsCheckTests(WormsRefreshBase):
    def test_unchanged_accepted_name(self, urlopen):
        self.profile.scientific_name, self.profile.worms_aphia_id = NEW_NAME, NEW_ID
        self.profile.save()
        urlopen.side_effect = worms_router({NEW_ID: ACCEPTED})
        response = self.check()
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["status"], "unchanged")
        self.assertEqual(
            response.json()["current"],
            {"scientific_name": NEW_NAME, "worms_aphia_id": NEW_ID},
        )

    def test_synonym_reports_the_accepted_name_and_writes_nothing(self, urlopen):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM})
        before = _snapshot()
        response = self.check()
        self.assertEqual(response.status_code, 200, response.content)
        body = response.json()
        self.assertEqual(body["status"], "new_accepted_name")
        self.assertEqual(body["revision"], 1)
        self.assertEqual(
            body["current"], {"scientific_name": OLD_NAME, "worms_aphia_id": OLD_ID}
        )
        self.assertEqual(body["accepted"]["scientific_name"], NEW_NAME)
        self.assertEqual(body["accepted"]["worms_aphia_id"], NEW_ID)
        self.assertEqual(body["worms_status"], "unaccepted")
        self.assertEqual(urlopen.call_count, 1)
        self.assertEqual(_snapshot(), before)
        self.profile.refresh_from_db()
        self.assertEqual(
            (self.profile.scientific_name, self.profile.revision), (OLD_NAME, 1)
        )
        self.assertFalse(AuditLog.objects.exists())

    def test_not_found(self, urlopen):
        urlopen.side_effect = worms_router({})
        response = self.check()
        self.assertEqual(
            (response.status_code, response.json()["status"]), (200, "not_found")
        )

    def test_record_without_accepted_name(self, urlopen):
        urlopen.side_effect = worms_router(
            {
                OLD_ID: worms_record(
                    OLD_ID,
                    OLD_NAME,
                    status="nomen dubium",
                    valid_AphiaID=None,
                    valid_name=None,
                )
            }
        )
        response = self.check()
        self.assertEqual(
            (response.status_code, response.json()["status"]), (200, "no_accepted_name")
        )

    def test_unavailable_and_invalid_responses_are_503(self, urlopen):
        cases = (
            URLError("down"),
            socket.timeout("slow"),
        )
        for error in cases:
            with self.subTest(error=type(error).__name__):
                urlopen.side_effect = worms_router({OLD_ID: error})
                response = self.check()
                self.assertEqual(
                    (response.status_code, response.json()),
                    (503, {"code": "worms_reference_unavailable"}),
                )
        for body in (
            b"{not json",
            json.dumps({"AphiaID": "x"}).encode(),
            json.dumps(worms_record(5, OLD_NAME)).encode(),
        ):
            with self.subTest(body=body[:20]):
                urlopen.side_effect = None
                urlopen.return_value = FakeResponse(body)
                response = self.check()
                self.assertEqual(response.status_code, 503)
                self.assertEqual(
                    response.json(), {"code": "worms_reference_unavailable"}
                )

    def test_profile_without_reference_is_a_conflict_without_network(self, urlopen):
        self.profile.worms_aphia_id = None
        self.profile.save()
        response = self.check()
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "worms_reference_missing"}),
        )
        urlopen.assert_not_called()

    def test_admin_only_and_institution_scoped(self, urlopen):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM})
        for user in (self.tech, self.viewer):
            with self.subTest(user=user.username):
                self.assertEqual(self.check(user=user).status_code, 403)
        # B's admin cannot read A's profile, even by guessing its ID.
        response = self.check(organization=self.b, user=self.b_admin)
        self.assertEqual(
            (response.status_code, response.json()), (404, {"code": "not_found"})
        )
        # A's admin cannot act on B through A's header (membership required).
        self.assertEqual(
            self.check(organization=self.b, user=self.admin).status_code, 403
        )
        urlopen.assert_not_called()


@patch("apps.taxonomy.worms.urlopen")
class WormsApplyTests(WormsRefreshBase):
    def test_confirmed_name_is_applied_old_name_kept_identifiers_untouched(
        self, urlopen
    ):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        before = _snapshot()
        response = self.apply()
        self.assertEqual(response.status_code, 200, response.content)
        body = response.json()
        self.assertEqual(
            (
                body["scientific_name"],
                body["worms_aphia_id"],
                body["revision"],
                body["species_code"],
            ),
            (NEW_NAME, NEW_ID, 2, "CIS"),
        )
        self.assertEqual(body["previous_name"]["scientific_name"], OLD_NAME)
        self.assertEqual(body["previous_name"]["worms_aphia_id"], OLD_ID)
        self.assertEqual(body["previous_names"][0]["scientific_name"], OLD_NAME)
        # Species code, Strains, Boxes, shared reference and every identifier stay.
        self.assertEqual(_snapshot(), before)
        self.code.refresh_from_db()
        self.assertEqual(self.code.code, "CIS")
        previous = InstitutionSpeciesPreviousName.objects.get()
        self.assertEqual(
            (
                previous.institution_species_id,
                previous.scientific_name,
                previous.worms_aphia_id,
                previous.revision,
            ),
            (self.profile.pk, OLD_NAME, OLD_ID, 1),
        )
        # The stored reference and the accepted record were both re-read.
        self.assertEqual(urlopen.call_count, 2)

    def test_audit_row_records_old_and_new_through_the_catalogue(self, urlopen):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        self.assertEqual(self.apply().status_code, 200)
        log = AuditLog.objects.get()
        self.assertEqual(
            (
                log.organization_id,
                log.user_id,
                log.action,
                log.object_type,
                log.object_id,
            ),
            (
                self.a.pk,
                self.admin.pk,
                AuditLog.Action.UPDATE,
                "institution_species",
                str(self.profile.pk),
            ),
        )
        self.assertEqual(
            log.metadata["event"], "institution_species_worms_name_updated"
        )
        self.assertEqual(
            log.metadata["changes"],
            {
                "scientific_name": {"before": OLD_NAME, "after": NEW_NAME},
                "worms_aphia_id": {"before": OLD_ID, "after": NEW_ID},
            },
        )
        self.assertEqual(log.metadata["revision"], {"before": 1, "after": 2})
        self.assertEqual(_classification(log), "institution_species_worms_name_updated")

    def test_code_change_is_suggested_never_applied(self, urlopen):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        suggestion = self.apply().json()["code_change_suggestion"]
        self.assertEqual(suggestion["current_code"], "CIS")
        self.assertEqual(suggestion["proposed_code"], "CHY")
        self.assertIs(suggestion["advisory_only"], True)
        self.assertIn(suggestion["feasible"], (True, False))
        self.assertEqual(
            OrganizationSpeciesCode.objects.get(pk=self.code.pk).code, "CIS"
        )
        self.assertEqual(Strain.objects.get(pk=self.strain.pk).code, "CIS-FRA-1")

    def test_no_suggestion_when_code_already_fits_the_new_name(self, urlopen):
        self.code.code = "CHY"
        self.code.save()
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        self.assertIsNone(self.apply().json()["code_change_suggestion"])

    def test_failing_suggestion_never_turns_the_applied_name_into_an_error(
        self, urlopen
    ):
        for error in (
            InstitutionSpeciesConflict("species_code_change_unavailable"),
            RuntimeError("unexpected"),
        ):
            with self.subTest(error=type(error).__name__):
                urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
                InstitutionSpecies.objects.filter(pk=self.profile.pk).update(
                    scientific_name=OLD_NAME, worms_aphia_id=OLD_ID
                )
                revision = InstitutionSpecies.objects.get(pk=self.profile.pk).revision
                with (
                    patch(
                        "apps.taxonomy.worms_refresh.plan_species_code_change",
                        side_effect=error,
                    ),
                    self.assertLogs("apps.taxonomy.worms_refresh", "ERROR") as logs,
                ):
                    response = self.apply(
                        {
                            "expected_revision": revision,
                            "scientific_name": NEW_NAME,
                            "worms_aphia_id": NEW_ID,
                        }
                    )
                self.assertEqual(response.status_code, 200, response.content)
                body = response.json()
                self.assertEqual(body["scientific_name"], NEW_NAME)
                self.assertIsNone(body["code_change_suggestion"])
                self.assertIn(str(self.profile.pk), logs.output[0])
                self.profile.refresh_from_db()
                self.assertEqual(self.profile.scientific_name, NEW_NAME)
                self.assertEqual(
                    OrganizationSpeciesCode.objects.get(pk=self.code.pk).code, "CIS"
                )

    def test_stale_revision_writes_nothing(self, urlopen):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        InstitutionSpecies.objects.filter(pk=self.profile.pk).update(revision=2)
        before = _snapshot()
        response = self.apply()
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "stale_revision", "current_revision": 2}),
        )
        urlopen.assert_not_called()
        self.assertEqual(_snapshot(), before)
        self.assertFalse(InstitutionSpeciesPreviousName.objects.exists())
        self.assertFalse(AuditLog.objects.exists())

    def test_revision_changed_during_worms_call_writes_nothing(self, urlopen):
        def concurrent_edit(request, timeout=None):
            InstitutionSpecies.objects.filter(pk=self.profile.pk).update(revision=5)
            return worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})(request, timeout)

        urlopen.side_effect = concurrent_edit
        response = self.apply()
        self.assertEqual(
            (response.status_code, response.json()["code"]), (409, "stale_revision")
        )
        self.profile.refresh_from_db()
        self.assertEqual(self.profile.scientific_name, OLD_NAME)
        self.assertFalse(InstitutionSpeciesPreviousName.objects.exists())
        self.assertFalse(AuditLog.objects.exists())

    def test_name_not_confirmed_by_worms_is_refused(self, urlopen):
        cases = (
            # The client sends a name WoRMS does not give.
            (
                {OLD_ID: SYNONYM, NEW_ID: ACCEPTED},
                {"scientific_name": "Chrysaora quinquecirrha"},
                409,
                "worms_proposal_outdated",
            ),
            # WoRMS changed its accepted name since the check.
            (
                {OLD_ID: worms_record(OLD_ID, OLD_NAME)},
                {},
                409,
                "worms_proposal_outdated",
            ),
            ({}, {}, 409, "worms_reference_not_found"),
            (
                {
                    OLD_ID: SYNONYM,
                    NEW_ID: worms_record(
                        NEW_ID, NEW_NAME, rank="Genus", taxonRankID=180
                    ),
                },
                {},
                409,
                "worms_reference_rank",
            ),
        )
        for records, override, status, code in cases:
            with self.subTest(code=code, override=override):
                urlopen.side_effect = worms_router(records)
                payload = {
                    "expected_revision": 1,
                    "scientific_name": NEW_NAME,
                    "worms_aphia_id": NEW_ID,
                    **override,
                }
                response = self.apply(payload)
                self.assertEqual(
                    (response.status_code, response.json()), (status, {"code": code})
                )
        self.profile.refresh_from_db()
        self.assertEqual(
            (self.profile.scientific_name, self.profile.revision), (OLD_NAME, 1)
        )
        self.assertFalse(InstitutionSpeciesPreviousName.objects.exists())
        self.assertFalse(AuditLog.objects.exists())

    def test_worms_unavailable_or_invalid_writes_nothing(self, urlopen):
        for records in (
            {OLD_ID: URLError("down")},
            {OLD_ID: socket.timeout("slow")},
            {OLD_ID: SYNONYM, NEW_ID: URLError("down")},
        ):
            with self.subTest(records=sorted(records)):
                urlopen.side_effect = worms_router(records)
                response = self.apply()
                self.assertEqual(
                    (response.status_code, response.json()),
                    (503, {"code": "worms_reference_unavailable"}),
                )
        urlopen.side_effect = None
        urlopen.return_value = FakeResponse(b"<html>")
        self.assertEqual(self.apply().status_code, 503)
        self.profile.refresh_from_db()
        self.assertEqual(self.profile.scientific_name, OLD_NAME)
        self.assertFalse(AuditLog.objects.exists())

    def test_invalid_payloads(self, urlopen):
        cases = (
            (
                {},
                {
                    "expected_revision": ["required"],
                    "scientific_name": ["required"],
                    "worms_aphia_id": ["required"],
                },
            ),
            (
                {
                    "expected_revision": 1,
                    "scientific_name": NEW_NAME,
                    "worms_aphia_id": None,
                },
                {"worms_aphia_id": ["required"]},
            ),
            (
                {
                    "expected_revision": 1,
                    "scientific_name": NEW_NAME,
                    "worms_aphia_id": 0,
                },
                {"worms_aphia_id": ["invalid_aphia_id"]},
            ),
            (
                {
                    "expected_revision": True,
                    "scientific_name": NEW_NAME,
                    "worms_aphia_id": NEW_ID,
                },
                {"expected_revision": ["invalid_revision"]},
            ),
            (
                {
                    "expected_revision": 1,
                    "scientific_name": NEW_NAME,
                    "worms_aphia_id": NEW_ID,
                    "species_code": "CHY",
                },
                {"species_code": ["not_allowed"]},
            ),
        )
        for payload, errors in cases:
            with self.subTest(payload=payload):
                response = self.apply(payload)
                self.assertEqual((response.status_code, response.json()), (400, errors))
        urlopen.assert_not_called()

    def test_unchanged_target_is_refused_without_network(self, urlopen):
        payload = {
            "expected_revision": 1,
            "scientific_name": OLD_NAME,
            "worms_aphia_id": OLD_ID,
        }
        response = self.apply(payload)
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "worms_name_unchanged"}),
        )
        urlopen.assert_not_called()

    def test_accepted_name_already_used_here_is_a_conflict(self, urlopen):
        other = Species.objects.create(scientific_name=NEW_NAME)
        InstitutionSpecies.objects.create(
            organization=self.a, species=other, scientific_name=NEW_NAME
        )
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        response = self.apply()
        self.assertEqual(
            (response.status_code, response.json()["code"]),
            (409, "institution_species_name_exists"),
        )
        self.assertFalse(AuditLog.objects.exists())

    def test_non_admins_and_other_institutions_are_refused(self, urlopen):
        urlopen.side_effect = worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED})
        for user in (self.tech, self.viewer):
            with self.subTest(user=user.username):
                self.assertEqual(self.apply(user=user).status_code, 403)
        response = self.apply(organization=self.b, user=self.b_admin)
        self.assertEqual(
            (response.status_code, response.json()), (404, {"code": "not_found"})
        )
        self.assertEqual(
            self.apply(organization=self.b, user=self.admin).status_code, 403
        )
        urlopen.assert_not_called()
        self.profile.refresh_from_db()
        self.assertEqual(self.profile.scientific_name, OLD_NAME)
        self.assertFalse(AuditLog.objects.exists())


@patch("apps.taxonomy.worms.urlopen")
class PreviousNameSearchTests(WormsRefreshBase):
    def setUp(self):
        super().setUp()
        with patch(
            "apps.taxonomy.worms.urlopen",
            side_effect=worms_router({OLD_ID: SYNONYM, NEW_ID: ACCEPTED}),
        ):
            self.assertEqual(self.apply().status_code, 200)

    def test_species_list_and_member_detail_carry_previous_names(self, urlopen):
        self.client.force_login(self.admin)
        body = self.client.get(reverse(LIST_URL), **self.headers(self.a)).json()
        (profile,) = body["institution_species"]
        self.assertEqual(profile["scientific_name"], NEW_NAME)
        self.assertEqual(
            [item["scientific_name"] for item in profile["previous_names"]], [OLD_NAME]
        )
        self.assertEqual(profile["previous_names"][0]["worms_aphia_id"], OLD_ID)
        self.client.force_login(self.viewer)
        detail = self.client.get(
            reverse("api_member_species_detail", args=[self.shared.pk]),
            **self.headers(self.a),
        ).json()
        self.assertEqual(
            [item["scientific_name"] for item in detail["previous_names"]], [OLD_NAME]
        )
        # Another institution never sees A's names.
        self.client.force_login(self.b_admin)
        body = self.client.get(reverse(LIST_URL), **self.headers(self.b)).json()
        self.assertEqual(body["institution_species"], [])

    def test_worms_search_for_the_old_name_finds_the_local_species(self, urlopen):
        urlopen.return_value = FakeResponse(
            [worms_record(OLD_ID, OLD_NAME, status="accepted")]
        )
        self.client.force_login(self.admin)
        response = self.client.get(
            reverse(WORMS_SEARCH_URL), {"q": OLD_NAME}, **self.headers(self.a)
        )
        self.assertEqual(response.status_code, 200, response.content)
        (result,) = response.json()["results"]
        self.assertEqual(
            result["local_species"]["institution_species_id"], self.profile.pk
        )
        self.assertEqual(result["local_species"]["scientific_name"], NEW_NAME)
        # B has no such history: no match there.
        self.client.force_login(self.b_admin)
        response = self.client.get(
            reverse(WORMS_SEARCH_URL), {"q": OLD_NAME}, **self.headers(self.b)
        )
        self.assertIsNone(response.json()["results"][0]["local_species"])

    def test_previous_names_are_append_only_history(self, urlopen):
        # A later update keeps every earlier name, newest first.
        third = "Chrysaora fulgida"
        urlopen.side_effect = worms_router(
            {
                NEW_ID: worms_record(
                    NEW_ID,
                    NEW_NAME,
                    status="unaccepted",
                    valid_id=1_000_302,
                    valid_name=third,
                ),
                1_000_302: worms_record(1_000_302, third),
            }
        )
        response = self.apply(
            {
                "expected_revision": 2,
                "scientific_name": third,
                "worms_aphia_id": 1_000_302,
            }
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            [item["scientific_name"] for item in response.json()["previous_names"]],
            [NEW_NAME, OLD_NAME],
        )


class PreviousNameMigrationTests(SpeciesReviewTransactionTestCase):
    previous = ("taxonomy", "0016_provenance_locations")
    current = ("taxonomy", "0017_institutionspeciespreviousname")

    def setUp(self):
        super().setUp()
        leaves = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(leaves))

    def test_reverse_drops_an_empty_table_but_refuses_history_loss(self):
        table = InstitutionSpeciesPreviousName._meta.db_table
        MigrationExecutor(connection).migrate([self.previous])
        self.assertNotIn(table, connection.introspection.table_names())
        state = MigrationExecutor(connection).migrate([self.current]).apps
        organization = state.get_model("organizations", "Organization").objects.create(
            name="Migration Lab"
        )
        species = state.get_model("taxonomy", "Species").objects.create(
            scientific_name=NEW_NAME
        )
        profile = state.get_model("taxonomy", "InstitutionSpecies").objects.create(
            organization_id=organization.pk,
            species_id=species.pk,
            scientific_name=NEW_NAME,
        )
        state.get_model("taxonomy", "InstitutionSpeciesPreviousName").objects.create(
            institution_species_id=profile.pk,
            scientific_name=OLD_NAME,
            worms_aphia_id=OLD_ID,
            revision=1,
            replaced_at=timezone.now(),
        )
        with self.assertRaisesRegex(
            IrreversibleError, "previous species names must be retained"
        ):
            MigrationExecutor(connection).migrate([self.previous])
        self.assertIn(table, connection.introspection.table_names())
        self.assertEqual(InstitutionSpeciesPreviousName.objects.count(), 1)
