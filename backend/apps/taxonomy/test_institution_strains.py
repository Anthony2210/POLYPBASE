"""Institutional strain creation, collection-location assignment, and replay."""

import json
import uuid
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from importlib import import_module
from threading import Barrier, Event
from unittest import skipUnless
from unittest.mock import patch

from django.apps import apps as django_apps
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import (
    DatabaseError,
    IntegrityError,
    close_old_connections,
    connection,
    transaction,
)
from django.db.migrations.exceptions import IrreversibleError
from django.urls import reverse
from django.utils import timezone

from config.migration_test_utils import MigrationExecutor

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.box_identity import USABLE, strain_box_identity
from apps.cultures.models import Box, ThermalZone
from apps.organizations.models import Organization

from . import institution_strains
from .countries import ISO_3166_ALPHA2_CODES, normalize_country_code
from .models import (
    BiologicalProvenance,
    InstitutionSpecies,
    InstitutionStrainCreationRequest,
    LocalStrainIdentity,
    LocalStrainNumberCounter,
    OrganizationProvenanceCode,
    OrganizationSpeciesCode,
    Origin,
    Species,
    Strain,
    StrainTranslation,
)
from .test_institution_species_api import InstitutionSpeciesApiBase, _snapshot
from .test_species_review_regressions import SpeciesReviewTransactionTestCase

STRAINS_URL = "api_admin_institution_species_strains"
LOCATIONS_URL = "api_admin_collection_locations"
FRANCE = {"country": "FR", "location_label": "Brest Harbor", "bbb_code": "FRA"}


class InstitutionStrainBase(InstitutionSpeciesApiBase):
    def setUp(self):
        super().setUp()
        self.species = Species.objects.create(scientific_name="Aurelia aurita")
        self.aaa = OrganizationSpeciesCode.objects.create(
            organization=self.a, species=self.species, code="AAU"
        )
        self.profile = InstitutionSpecies.objects.create(
            organization=self.a,
            species=self.species,
            scientific_name="Aurelia aurita",
        )
        self.other_species = Species.objects.create(
            scientific_name="Cassiopea andromeda"
        )
        OrganizationSpeciesCode.objects.create(
            organization=self.a, species=self.other_species, code="CAN"
        )
        self.other_profile = InstitutionSpecies.objects.create(
            organization=self.a,
            species=self.other_species,
            scientific_name="Cassiopea andromeda",
        )

    def create(
        self, payload, *, organization=None, profile=None, user=None, request_id=None
    ):
        organization = organization or self.a
        self.client.force_login(
            user or (self.admin if organization == self.a else self.b_admin)
        )
        # A fresh key per call unless the test replays one deliberately.
        body = {"request_id": str(request_id or uuid.uuid4()), **payload}
        return self.client.post(
            reverse(STRAINS_URL, args=[(profile or self.profile).pk]),
            data=json.dumps(body),
            content_type="application/json",
            **self.headers(organization),
        )

    def france(self, **kwargs):
        extra = kwargs.pop("extra", {})
        return self.create({**FRANCE, **extra}, **kwargs)

    def reuse(self, location, *, extra=None, **kwargs):
        return self.create(
            {"link_collection_location": location.pk, **(extra or {})}, **kwargs
        )

    def location(self, organization, name, code, country=None):
        provenance = BiologicalProvenance.objects.create(name=name)
        return OrganizationProvenanceCode.objects.create(
            organization=organization,
            biological_provenance=provenance,
            code=code,
            country_code=country,
        )


class CountryCodesTests(InstitutionStrainBase):
    def test_iso_list_is_complete_and_canonical(self):
        self.assertEqual(len(ISO_3166_ALPHA2_CODES), 249)
        self.assertEqual(len(set(ISO_3166_ALPHA2_CODES)), 249)
        self.assertEqual(normalize_country_code(" fr "), "FR")
        for value in ("FRA", "France", "XX", "", None, 33):
            self.assertIsNone(normalize_country_code(value))


class InstitutionStrainCreationTests(InstitutionStrainBase):
    def test_species_registration_creates_no_strain_then_a_strain_can_follow(self):
        self.client.force_login(self.admin)
        response = self.client.post(
            reverse("api_admin_institution_species"),
            data=json.dumps({"scientific_name": "Chrysaora fuscescens"}),
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(response.status_code, 201, response.content)
        profile = InstitutionSpecies.objects.get(pk=response.json()["id"])
        code = response.json()["species_code"]
        self.assertRegex(code, r"^[A-Z]{3}$")
        # Registering a Species never creates a Strain implicitly.
        self.assertFalse(Strain.objects.filter(species=profile.species).exists())
        created = self.france(profile=profile)
        self.assertEqual(created.status_code, 201, created.content)
        self.assertEqual(created.json()["strain"]["code"], f"{code}-FRA-1")
        self.assertEqual(Strain.objects.filter(species=profile.species).count(), 1)

    def test_known_location_creates_strain_identity_and_audit(self):
        before_boxes = list(Box.objects.values())
        response = self.create(
            {
                "country": " fr ",
                "location_label": "  Brest   Harbor ",
                "bbb_code": " fra ",
            }
        )
        self.assertEqual(response.status_code, 201, response.content)
        body = response.json()
        strain = Strain.objects.get()
        self.assertEqual(
            (strain.code, strain.number, strain.origin_code), ("AAU-FRA-1", 1, "FRA")
        )
        self.assertEqual(
            (strain.species_id, strain.organization_id, strain.origin_id),
            (self.species.pk, self.a.pk, None),
        )
        location = OrganizationProvenanceCode.objects.get()
        self.assertEqual(
            (
                location.organization_id,
                location.code,
                location.country_code,
                location.location_label,
            ),
            (self.a.pk, "FRA", "FR", "Brest Harbor"),
        )
        identity = LocalStrainIdentity.objects.get(strain=strain)
        self.assertEqual(
            (
                identity.species_code_assignment_id,
                identity.provenance_code_assignment_id,
            ),
            (self.aaa.pk, location.pk),
        )
        box_identity = strain_box_identity(strain, self.a)
        self.assertEqual(
            (box_identity["status"], box_identity["prefix"]), (USABLE, "AAU-FRA-1")
        )
        self.assertEqual(
            body["strain"],
            {
                "id": strain.pk,
                "code": "AAU-FRA-1",
                "name": "",
                "strain_number": "1",
                "active_box_count": 0,
                "is_box_usable": True,
                "recorded_provenance_name": location.biological_provenance.name,
                "recorded_country_code": "FR",
                "recorded_country_unknown": False,
                "recorded_location_unknown": False,
                "is_owned": True,
                "revision": 1,
            },
        )
        self.assertEqual([item["code"] for item in body["strains"]], ["AAU-FRA-1"])
        audits = list(
            AuditLog.objects.order_by("pk").values_list(
                "object_type", "action", "organization_id"
            )
        )
        self.assertEqual(
            audits,
            [
                ("biological_provenance", "creation", self.a.pk),
                ("organization_provenance_code", "creation", self.a.pk),
                ("strain", "creation", self.a.pk),
            ],
        )
        strain_audit = AuditLog.objects.get(object_type="strain")
        self.assertEqual(strain_audit.description, "Strain created: AAU-FRA-1")
        expected_metadata = {
            "institution_species_id": self.profile.pk,
            "species_id": self.species.pk,
            "code": "AAU-FRA-1",
            "species_code": "AAU",
            "collection_location_code": "FRA",
            "collection_location_name": location.biological_provenance.name,
            "strain_number": 1,
            "country_code": "FR",
            "acquisition_type": None,
            "donor_institution": None,
            "latitude": None,
            "longitude": None,
            "name": None,
            "name_language": None,
        }
        self.assertEqual(
            {key: strain_audit.metadata[key] for key in expected_metadata},
            expected_metadata,
        )
        self.assertEqual(list(Box.objects.values()), before_boxes)

    def test_known_location_reuses_normalized_metadata_or_explicit_id(self):
        self.assertEqual(self.france().status_code, 201)
        location = OrganizationProvenanceCode.objects.get()
        typed = self.create(
            {
                "country": " fr ",
                "location_label": "  brest   harbor ",
                "bbb_code": " fra ",
            }
        )
        explicit = self.reuse(location)
        for response, code in ((typed, "AAU-FRA-2"), (explicit, "AAU-FRA-3")):
            self.assertEqual(response.status_code, 201, response.content)
            self.assertEqual(response.json()["strain"]["code"], code)
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 1)
        self.assertEqual(BiologicalProvenance.objects.count(), 1)
        location.refresh_from_db()
        self.assertEqual(location.location_label, "Brest Harbor")

    def test_unicode_equivalent_labels_reuse_the_code_without_changing_display(self):
        for country, label, equivalent, code, alternate, key in (
            ("FR", "Sète", "Se\u0300te", "SET", "STE", "sète"),
            ("FR", "ＢＲＥＳＴ", "BREST", "BRS", "BST", "brest"),
            ("JP", "東京湾", "東京湾", "TKY", "TYO", "東京湾"),
        ):
            with self.subTest(label=label):
                payload = {
                    "country": country,
                    "location_label": label,
                    "bbb_code": code,
                }
                created = self.create(payload)
                self.assertEqual(created.status_code, 201, created.content)
                reused = self.create({**payload, "location_label": equivalent})
                self.assertEqual(reused.status_code, 201, reused.content)
                self.assertEqual(reused.json()["strain"]["code"], f"AAU-{code}-2")
                conflict = self.create(
                    {**payload, "location_label": equivalent, "bbb_code": alternate}
                )
                self.assertEqual(conflict.status_code, 409, conflict.content)
                self.assertEqual(
                    conflict.json()["code"], "collection_location_name_taken"
                )
                self.assertEqual(
                    conflict.json()["collection_location"]["location_label"], label
                )
                assignment = OrganizationProvenanceCode.objects.get(code=code)
                self.assertEqual(
                    (assignment.location_key, assignment.location_label), (key, label)
                )
                self.assertEqual(assignment.biological_provenance.name, label)
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 3)
        self.assertEqual(
            AuditLog.objects.filter(object_type="organization_provenance_code").count(),
            3,
        )

    def test_location_conflicts_return_the_existing_row_without_writes(self):
        self.assertEqual(self.france().status_code, 201)
        (existing,) = self.client.get(
            reverse(LOCATIONS_URL), **self.headers(self.a)
        ).json()["collection_locations"]
        before = (_snapshot(), list(AuditLog.objects.values()))
        for change, code in (
            (
                {"location_label": " brest  HARBOR ", "bbb_code": "FRX"},
                "collection_location_name_taken",
            ),
            ({"location_label": "Different Harbor"}, "collection_location_code_taken"),
            ({"country": "JP"}, "collection_location_code_taken"),
        ):
            with self.subTest(change=change):
                response = self.france(extra=change)
                self.assertEqual(
                    (response.status_code, response.json()),
                    (
                        409,
                        {
                            "code": code,
                            "collection_location": existing,
                        },
                    ),
                )
        self.assertEqual((_snapshot(), list(AuditLog.objects.values())), before)
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 1)
        self.assertEqual(InstitutionStrainCreationRequest.objects.count(), 1)

    def test_database_rejects_noncanonical_country_codes(self):
        with self.assertRaises(IntegrityError), transaction.atomic():
            self.location(self.a, "Bad", "BAD", "fr")

    def test_same_country_different_labels_and_same_label_different_countries_are_distinct(
        self,
    ):
        for payload, code in (
            (FRANCE, "AAU-FRA-1"),
            (
                {**FRANCE, "location_label": "Different Harbor", "bbb_code": "FRX"},
                "AAU-FRX-1",
            ),
            ({**FRANCE, "country": "JP", "bbb_code": "JPN"}, "AAU-JPN-1"),
        ):
            response = self.create(payload)
            self.assertEqual(response.status_code, 201, response.content)
            self.assertEqual(response.json()["strain"]["code"], code)
        self.assertEqual(
            set(OrganizationProvenanceCode.objects.values_list("country_code", "code")),
            {("FR", "FRA"), ("FR", "FRX"), ("JP", "JPN")},
        )

    def test_multiple_species_share_the_location_with_independent_x(self):
        self.assertEqual(self.france().status_code, 201)
        location = OrganizationProvenanceCode.objects.get()
        self.assertEqual(self.reuse(location).status_code, 201)
        response = self.reuse(location, profile=self.other_profile)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()["strain"]["code"], "CAN-FRA-1")
        self.assertEqual(LocalStrainNumberCounter.objects.count(), 2)
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 1)
        self.assertEqual(
            set(Strain.objects.values_list("origin_code", flat=True)), {"FRA"}
        )

    def test_unclassified_location_must_be_selected_by_id_and_is_never_updated(self):
        for country, code in ((None, "LEG"), ("FR", "FRA")):
            with self.subTest(country=country):
                legacy = self.location(self.a, "Brest Harbor", code, country)
                legacy_strain = Strain.objects.create(
                    species=self.species,
                    organization=self.a,
                    code=f"AAU-{code}-1",
                    number=1,
                    origin_code=code,
                )
                Box.objects.create(
                    organization=self.a,
                    strain=legacy_strain,
                    global_code=f"AAU-{code}-1.001",
                    box_number="001",
                )
                location_before = OrganizationProvenanceCode.objects.values().get(
                    pk=legacy.pk
                )
                provenance_before = BiologicalProvenance.objects.values().get(
                    pk=legacy.biological_provenance_id
                )
                before = _snapshot()
                audit_count = AuditLog.objects.count()
                typed = self.france(extra={"bbb_code": code})
                self.assertEqual(typed.status_code, 409, typed.content)
                self.assertEqual(typed.json()["code"], "collection_location_code_taken")
                self.assertEqual(typed.json()["collection_location"]["id"], legacy.pk)
                self.assertEqual(AuditLog.objects.count(), audit_count)
                response = self.reuse(legacy)
                self.assertEqual(response.status_code, 201, response.content)
                self.assertEqual(response.json()["strain"]["code"], f"AAU-{code}-2")
                self.assertEqual(
                    OrganizationProvenanceCode.objects.values().get(pk=legacy.pk),
                    location_before,
                )
                self.assertEqual(
                    BiologicalProvenance.objects.values().get(
                        pk=legacy.biological_provenance_id
                    ),
                    provenance_before,
                )
                after = _snapshot()
                self.assertEqual(after["boxes"], before["boxes"])
                self.assertEqual(
                    [
                        row
                        for row in after["strains"]
                        if row["pk"] != response.json()["strain"]["id"]
                    ],
                    before["strains"],
                )
                self.assertEqual(AuditLog.objects.count(), audit_count + 1)
        self.assertFalse(AuditLog.objects.exclude(object_type="strain").exists())

    def test_country_alone_requires_both_code_and_location_even_if_already_coded(self):
        expected = (400, {"bbb_code": ["required"], "location_label": ["required"]})
        for existing in (False, True):
            with self.subTest(existing=existing):
                if existing:
                    self.assertEqual(self.france().status_code, 201)
                response = self.create({"country": "FR"})
                self.assertEqual((response.status_code, response.json()), expected)
                self.assertEqual(Strain.objects.count(), int(existing))

    def test_unclassified_name_does_not_reserve_a_different_bbb(self):
        legacy = self.location(self.a, "Brest Harbor", "LEG", "FR")
        before = OrganizationProvenanceCode.objects.values().get(pk=legacy.pk)
        response = self.france()
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()["strain"]["code"], "AAU-FRA-1")
        self.assertEqual(
            OrganizationProvenanceCode.objects.values().get(pk=legacy.pk), before
        )

    def test_typed_location_field_errors_are_stable(self):
        cases = (
            ("country", "required", (None, "")),
            ("country", "invalid", ("France", "XX", 33)),
            ("location_label", "required", (None, "", "  ")),
            ("location_label", "invalid", (42,)),
            ("location_label", "too_long", ("x" * 151,)),
            ("bbb_code", "required", (None, "")),
            ("bbb_code", "invalid_format", ("FR1", "AB", "ABCD", "ÉAB", 123)),
            ("country_unknown", "invalid", (None, 0, 1, "true", "false")),
            ("location_unknown", "invalid", (None, 0, 1, "true", "false")),
            ("country_name", "not_allowed", ("France",)),
        )
        for field, error, values in cases:
            for value in values:
                with self.subTest(field=field, value=value):
                    response = self.france(extra={field: value})
                    self.assertEqual(
                        (response.status_code, response.json()), (400, {field: [error]})
                    )
        for value in ("1", True, 0, -1):
            with self.subTest(link_collection_location=value):
                response = self.create({"link_collection_location": value})
                self.assertEqual(
                    (response.status_code, response.json()),
                    (400, {"link_collection_location": ["invalid"]}),
                )
        for model in (
            Strain,
            OrganizationProvenanceCode,
            InstitutionStrainCreationRequest,
            AuditLog,
        ):
            self.assertFalse(model.objects.exists(), model.__name__)

    def test_location_input_modes_are_mutually_exclusive(self):
        legacy = self.location(self.a, "Legacy harbor", "LEG")
        before = OrganizationProvenanceCode.objects.values().get()
        for field, value in (
            ("country", "FR"),
            ("country", None),
            ("bbb_code", "LEG"),
            ("location_label", "Legacy harbor"),
            ("location_label", ""),
            ("country_unknown", False),
            ("location_unknown", False),
        ):
            with self.subTest(field=field):
                response = self.reuse(legacy, extra={field: value})
                self.assertEqual(response.status_code, 400, response.content)
                self.assertTrue(
                    {field, "link_collection_location"}.intersection(response.json()),
                    response.content,
                )
        for field, flag in (
            ("country", "country_unknown"),
            ("location_label", "location_unknown"),
        ):
            for value in (FRANCE[field], None, ""):
                with self.subTest(flag=flag, value=value):
                    response = self.france(extra={field: value, flag: True})
                    self.assertEqual(response.status_code, 400, response.content)
                    self.assertTrue(
                        {field, flag}.intersection(response.json()), response.content
                    )
            with self.subTest(flag=flag, unknown=False):
                payload = {key: value for key, value in FRANCE.items() if key != field}
                response = self.create({**payload, flag: False})
                self.assertEqual(
                    (response.status_code, response.json()),
                    (400, {field: ["required"]}),
                )
        self.assertEqual(OrganizationProvenanceCode.objects.values().get(), before)
        self.assertFalse(Strain.objects.exists())
        self.assertFalse(AuditLog.objects.exists())

    def test_unknown_provenance_reuses_matching_code_without_reserving_other_codes(
        self,
    ):
        scenarios = (
            (
                "UNK",
                "UNA",
                {"country_unknown": True, "location_unknown": True},
                (None, None, True, True),
            ),
            (
                "UNC",
                "UNB",
                {"country_unknown": True, "location_label": "Brest Harbor"},
                (None, "Brest Harbor", True, False),
            ),
            (
                "UNL",
                "UND",
                {"country": "FR", "location_unknown": True},
                ("FR", None, False, True),
            ),
        )
        for first_code, second_code, provenance, fields in scenarios:
            with self.subTest(provenance=provenance):
                normalized = dict(provenance)
                if "country" in normalized:
                    normalized["country"] = " fr "
                if "location_label" in normalized:
                    normalized["location_label"] = " Brest   Harbor "
                for code, values, expected in (
                    (first_code, provenance, f"AAU-{first_code}-1"),
                    (f" {first_code.lower()} ", normalized, f"AAU-{first_code}-2"),
                    (second_code, provenance, f"AAU-{second_code}-1"),
                ):
                    response = self.create({**values, "bbb_code": code})
                    self.assertEqual(response.status_code, 201, response.content)
                    self.assertEqual(response.json()["strain"]["code"], expected)
                for code in (first_code, second_code):
                    location = OrganizationProvenanceCode.objects.get(code=code)
                    self.assertEqual(
                        (
                            location.country_code,
                            location.location_label,
                            location.country_unknown,
                            location.location_unknown,
                        ),
                        fields,
                    )
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 6)
        self.assertEqual(
            AuditLog.objects.filter(object_type="organization_provenance_code").count(),
            6,
        )
        for payload in (
            {
                "bbb_code": "UNK",
                "country_unknown": True,
                "location_label": "Brest Harbor",
            },
            {"bbb_code": "UNK", "country": "FR", "location_unknown": True},
        ):
            response = self.create(payload)
            self.assertEqual(response.status_code, 409, response.content)
            self.assertEqual(response.json()["code"], "collection_location_code_taken")
            self.assertEqual(response.json()["collection_location"]["code"], "UNK")
        self.assertEqual(Strain.objects.count(), 9)

    def test_unknown_provenance_keeps_the_automatic_box_prefix_rule(self):
        created = self.create(
            {"bbb_code": " unk ", "country_unknown": True, "location_unknown": True}
        )
        self.assertEqual(created.status_code, 201, created.content)
        strain = created.json()["strain"]
        self.assertEqual(strain["code"], "AAU-UNK-1")
        zone = ThermalZone.objects.create(organization=self.a, name="Box test zone")
        response = self.client.post(
            reverse("api_box_automatic"),
            {
                "strain": strain["id"],
                "thermal_zone": zone.pk,
                "entered_on": timezone.localdate().isoformat(),
                "request_id": str(uuid.uuid4()),
                "initial_polyp_count": 1,
            },
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()["global_code"], "AAU-UNK-1.001")
        self.assertEqual(Box.objects.get().strain_id, strain["id"])

    def test_existing_identifiers_are_never_reused_or_rewritten(self):
        location = self.location(self.a, "France", "FRA", "FR")
        # Historical identifiers in this institution: unowned legacy code used
        # here (zero-padded X=01), a previous Box Local ID (X=2), and an owned
        # Strain of this Species (X=3). Another institution's Strain with X=4
        # does not block this institution's namespace.
        legacy = Strain.objects.create(species=self.species, code="AAU-FRA-01")
        Box.objects.create(
            organization=self.a,
            strain=legacy,
            global_code="AAU-FRA-01.001",
            box_number="001",
        )
        legacy_box_species = Species.objects.create(
            scientific_name="Legacy box species"
        )
        old = Strain.objects.create(species=legacy_box_species, code="OLD-STRAIN")
        Box.objects.create(
            organization=self.a,
            strain=old,
            global_code="OLD-STRAIN.001",
            previous_global_code="AAU-FRA-2.001",
            box_number="001",
        )
        Strain.objects.create(
            species=self.species, organization=self.a, code="AAU-FRA-3"
        )
        Strain.objects.create(
            species=self.species, organization=self.b, code="AAU-FRA-4"
        )
        before = _snapshot()
        response = self.reuse(location)
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()["strain"]["code"], "AAU-FRA-4")
        after = _snapshot()
        self.assertEqual(
            [
                row
                for row in after["strains"]
                if row["pk"] != response.json()["strain"]["id"]
            ],
            before["strains"],
        )
        self.assertEqual(after["boxes"], before["boxes"])
        legacy.refresh_from_db()
        self.assertEqual((legacy.code, legacy.organization_id), ("AAU-FRA-01", None))

    def test_acquisition_donor_and_gps_are_recorded_on_the_strain(self):
        response = self.france(
            extra={
                "acquisition_type": "donation",
                "donor_institution": "  Aquarium   externe ",
                "latitude": "48.390001",
                "longitude": -4.486,
            }
        )
        self.assertEqual(response.status_code, 201, response.content)
        strain = Strain.objects.get()
        origin = strain.origin
        self.assertEqual(
            (
                origin.source_type,
                origin.origin_institution_name,
                origin.latitude,
                origin.longitude,
            ),
            (
                "donation",
                "Aquarium externe",
                Decimal("48.390001"),
                Decimal("-4.486000"),
            ),
        )
        # Strains using the same coded location can have distinct coordinates.
        location = OrganizationProvenanceCode.objects.get()
        second = self.reuse(
            location,
            extra={
                "acquisition_type": "field_collection",
                "latitude": 0,
                "longitude": 0,
            },
        )
        self.assertEqual(second.status_code, 201, second.content)
        zero = Strain.objects.get(pk=second.json()["strain"]["id"]).origin
        self.assertEqual(
            (
                zero.source_type,
                zero.latitude,
                zero.longitude,
                zero.origin_institution_name,
            ),
            ("field_collection", Decimal("0"), Decimal("0"), ""),
        )
        for kind in (
            "artificial_fertilization_wild",
            "artificial_fertilization_captive",
        ):
            created = self.reuse(location, extra={"acquisition_type": kind})
            self.assertEqual(
                Strain.objects.get(
                    pk=created.json()["strain"]["id"]
                ).origin.source_type,
                kind,
            )
        detail = self.client.get(
            reverse("api_admin_institution_species_detail", args=[self.profile.pk]),
            **self.headers(self.a),
        ).json()
        first = next(item for item in detail["strains"] if item["id"] == strain.pk)
        self.assertEqual(first["origin"]["origin_institution_name"], "Aquarium externe")
        self.assertEqual(
            (first["origin"]["latitude"], first["recorded_country_code"]),
            ("48.390001", "FR"),
        )

    def test_no_acquisition_information_creates_no_origin(self):
        self.france()
        self.assertIsNone(Strain.objects.get().origin_id)
        self.assertFalse(Origin.objects.exists())

    def test_acquisition_donor_and_gps_validation(self):
        cases = [
            ({"acquisition_type": "exchange"}, {"acquisition_type": ["invalid"]}),
            ({"acquisition_type": "reproduction"}, {"acquisition_type": ["invalid"]}),
            (
                {"donor_institution": "Aquarium"},
                {"donor_institution": ["donation_only"]},
            ),
            (
                {
                    "acquisition_type": "field_collection",
                    "donor_institution": "Aquarium",
                },
                {"donor_institution": ["donation_only"]},
            ),
            (
                {"acquisition_type": "donation", "donor_institution": "x" * 151},
                {"donor_institution": ["too_long"]},
            ),
            ({"latitude": "48.1"}, {"longitude": ["required_pair"]}),
            ({"longitude": 2}, {"latitude": ["required_pair"]}),
            ({"latitude": 90.5, "longitude": 0}, {"latitude": ["out_of_range"]}),
            ({"latitude": 0, "longitude": -180.01}, {"longitude": ["out_of_range"]}),
            ({"latitude": "1.1234567", "longitude": 0}, {"latitude": ["too_precise"]}),
            ({"latitude": "nord", "longitude": 0}, {"latitude": ["invalid"]}),
            ({"latitude": "NaN", "longitude": 0}, {"latitude": ["invalid"]}),
            ({"latitude": True, "longitude": 0}, {"latitude": ["invalid"]}),
            ({"name": "Souche A"}, {"name_language": ["invalid"]}),
            (
                {"name": "Souche A", "name_language": "de"},
                {"name_language": ["invalid"]},
            ),
            ({"name": "x" * 151, "name_language": "fr"}, {"name": ["too_long"]}),
            ({"code": "AAU-FRA-9"}, {"code": ["not_allowed"]}),
            ({"number": 9}, {"number": ["not_allowed"]}),
            ({"collection_location": 1}, {"collection_location": ["not_allowed"]}),
            ({"request_id": "not-a-uuid"}, {"request_id": ["invalid"]}),
            ({"request_id": None}, {"request_id": ["invalid"]}),
        ]
        for extra, expected in cases:
            with self.subTest(extra=extra):
                response = self.create({**FRANCE, **extra})
                self.assertEqual(response.status_code, 400, response.content)
                self.assertEqual(response.json(), expected)

        self.assertFalse(Strain.objects.exists())
        self.assertFalse(OrganizationProvenanceCode.objects.exists())

    def test_optional_name_is_stored_once_and_fallback_is_never_persisted(self):
        named = self.france(extra={"name": "  Lignée   Brest ", "name_language": "fr"})
        self.assertEqual(named.status_code, 201, named.content)
        strain = Strain.objects.get(pk=named.json()["strain"]["id"])
        self.assertEqual(
            list(strain.translations.values_list("language_code", "name")),
            [("fr", "Lignée Brest")],
        )
        self.assertEqual(named.json()["strain"]["name"], "Lignée Brest")
        unnamed = self.reuse(
            OrganizationProvenanceCode.objects.get(),
            extra={"name": "   ", "name_language": "fr"},
        )
        self.assertEqual(unnamed.status_code, 201, unnamed.content)
        self.assertEqual(unnamed.json()["strain"]["name"], "")
        self.assertEqual(unnamed.json()["strain"]["strain_number"], "2")
        self.assertFalse(
            StrainTranslation.objects.filter(
                strain_id=unnamed.json()["strain"]["id"]
            ).exists()
        )
        self.assertEqual(StrainTranslation.objects.count(), 1)

    def test_creation_preserves_existing_translations_of_other_strains(self):
        legacy = Strain.objects.create(
            species=self.species, organization=self.a, code="LEGACY"
        )
        StrainTranslation.objects.create(
            strain=legacy, language_code="fr", name="Ancienne", description="d"
        )
        StrainTranslation.objects.create(strain=legacy, language_code="ja", name="古い")
        before = list(StrainTranslation.objects.values())
        self.france(extra={"name": "Nouvelle", "name_language": "en"})
        self.assertEqual(
            list(StrainTranslation.objects.filter(strain=legacy).values()), before
        )

    def test_unusable_identifiers_are_refused_without_writes(self):
        legacy = self.location(self.a, "Legacy location", "BR", "BE")
        response = self.reuse(legacy)
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "collection_location_code_unusable"}),
        )
        self.aaa.code = "AU"
        self.aaa.save()
        response = self.france()
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "species_code_unusable"}),
        )
        self.aaa.delete()
        response = self.france()
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "species_code_missing"}),
        )
        self.assertFalse(Strain.objects.exists())
        self.assertFalse(LocalStrainNumberCounter.objects.exists())
        self.assertFalse(AuditLog.objects.exists())

    def test_permissions_and_institution_isolation(self):
        self.assertEqual(self.france().status_code, 201)
        location = OrganizationProvenanceCode.objects.get()
        b_location = self.location(self.b, "Private B location", "PRB", "JP")
        for user in (self.tech, self.viewer, self.b_admin):
            with self.subTest(user=user.username):
                self.assertEqual(self.reuse(location, user=user).status_code, 403)
        # B's admin cannot reach A's profile, even with its own context.
        self.assertEqual(self.reuse(b_location, organization=self.b).status_code, 404)
        foreign_link = self.reuse(b_location)
        self.assertEqual(
            (foreign_link.status_code, foreign_link.json()),
            (400, {"link_collection_location": ["not_found"]}),
        )
        # The same BBB stays available to A for a new typed location.
        self.assertEqual(
            self.create(
                {"country": "JP", "location_label": "Tokyo Bay", "bbb_code": "PRB"}
            ).status_code,
            201,
        )
        self.assertEqual(
            OrganizationProvenanceCode.objects.get(pk=b_location.pk).organization_id,
            self.b.pk,
        )
        self.client.force_login(self.admin)
        missing_context = self.client.post(
            reverse(STRAINS_URL, args=[self.profile.pk]),
            data=json.dumps(
                {
                    "request_id": str(uuid.uuid4()),
                    "link_collection_location": location.pk,
                }
            ),
            content_type="application/json",
        )
        self.assertEqual(missing_context.status_code, 403)

    def test_locations_list_is_scoped_admin_only_and_lists_countries(self):
        self.assertEqual(self.france().status_code, 201)
        known = OrganizationProvenanceCode.objects.get()
        legacy = self.location(self.a, "Lagune", "LAG")
        self.assertEqual(
            self.create(
                {"bbb_code": "UNK", "country_unknown": True, "location_unknown": True}
            ).status_code,
            201,
        )
        unknown = OrganizationProvenanceCode.objects.get(code="UNK")
        self.location(self.b, "Private B location", "PRB", "JP")
        self.client.force_login(self.admin)
        response = self.client.get(reverse(LOCATIONS_URL), **self.headers(self.a))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json()["collection_locations"],
            [
                {
                    "id": known.pk,
                    "code": "FRA",
                    "name": known.biological_provenance.name,
                    "country": "FR",
                    "location_label": "Brest Harbor",
                    "country_unknown": False,
                    "location_unknown": False,
                    "is_classified": True,
                },
                {
                    "id": legacy.pk,
                    "code": "LAG",
                    "name": "Lagune",
                    "country": None,
                    "location_label": None,
                    "country_unknown": False,
                    "location_unknown": False,
                    "is_classified": False,
                },
                {
                    "id": unknown.pk,
                    "code": "UNK",
                    "name": unknown.biological_provenance.name,
                    "country": None,
                    "location_label": None,
                    "country_unknown": True,
                    "location_unknown": True,
                    "is_classified": True,
                },
            ],
        )
        self.assertEqual(response.json()["countries"], list(ISO_3166_ALPHA2_CODES))
        self.assertNotIn("Private B", response.content.decode())
        for user in (self.tech, self.viewer):
            self.client.force_login(user)
            self.assertEqual(
                self.client.get(
                    reverse(LOCATIONS_URL), **self.headers(self.a)
                ).status_code,
                403,
            )

    def test_failure_rolls_back_location_counter_strain_origin_name_and_audit(self):
        with patch.object(
            institution_strains,
            "create_local_strain_identity",
            side_effect=ValidationError("boom", code="identity_exists"),
        ):
            response = self.france(
                extra={
                    "acquisition_type": "donation",
                    "name": "N",
                    "name_language": "fr",
                }
            )
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "strain_identity_invalid"}),
        )
        for model in (
            Strain,
            OrganizationProvenanceCode,
            BiologicalProvenance,
            LocalStrainNumberCounter,
            AuditLog,
            Origin,
            StrainTranslation,
        ):
            self.assertFalse(model.objects.exists(), model.__name__)

    def test_failed_reuse_does_not_write_to_the_legacy_location(self):
        legacy = self.location(self.a, "France", "FRA")
        before = OrganizationProvenanceCode.objects.values().get()
        with patch.object(
            institution_strains,
            "create_local_strain_identity",
            side_effect=ValidationError("boom", code="identity_exists"),
        ):
            response = self.reuse(legacy)
        self.assertEqual(
            (response.status_code, response.json()),
            (409, {"code": "strain_identity_invalid"}),
        )
        self.assertEqual(OrganizationProvenanceCode.objects.values().get(), before)
        for model in (
            Strain,
            LocalStrainNumberCounter,
            InstitutionStrainCreationRequest,
            AuditLog,
        ):
            self.assertFalse(model.objects.exists(), model.__name__)

    def test_manual_legacy_creation_is_closed(self):
        self.client.force_login(self.admin)
        payload = {
            "species": self.species.pk,
            "code": "AAU-BRE-7",
            "number": 7,
            "translations": {"fr": {"name": "Souche"}},
        }
        response = self.client.post(
            reverse("api_taxonomy_strains"),
            data=json.dumps(payload),
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(
            (response.status_code, response.json()),
            (410, {"code": "superseded_by_institution_species_strains"}),
        )
        self.client.force_login(self.tech)
        response = self.client.post(
            reverse("api_taxonomy_strains"),
            data=json.dumps(payload),
            content_type="application/json",
            **self.headers(self.a),
        )
        self.assertEqual(response.status_code, 403)
        self.assertFalse(Strain.objects.exists())


class InstitutionStrainIdempotencyTests(InstitutionStrainBase):
    """Durable request idempotency for institutional Strain creation."""

    def test_replay_returns_the_recorded_strain_without_allocating_again(self):
        key = uuid.uuid4()
        payload = {
            **FRANCE,
            "acquisition_type": "donation",
            "donor_institution": "Aquarium",
            "latitude": "1.5",
            "longitude": "2",
            "name": "Nom",
            "name_language": "fr",
        }
        first = self.create(payload, request_id=key)
        self.assertEqual(first.status_code, 201, first.content)
        before = _snapshot()
        counts = (
            Origin.objects.count(),
            StrainTranslation.objects.count(),
            AuditLog.objects.count(),
        )
        # Equivalent normalized values are the same intent.
        replay = self.create(
            {
                **payload,
                "country": " fr ",
                "location_label": " Brest   Harbor ",
                "bbb_code": " fra ",
                "latitude": 1.5,
                "longitude": "2.000000",
                "name": " Nom ",
            },
            request_id=key,
        )
        self.assertEqual(replay.status_code, 200, replay.content)
        self.assertEqual(replay.json()["strain"]["id"], first.json()["strain"]["id"])
        self.assertEqual(Strain.objects.count(), 1)
        self.assertEqual(LocalStrainNumberCounter.objects.count(), 1)
        self.assertEqual(InstitutionStrainCreationRequest.objects.count(), 1)
        self.assertEqual(
            (
                Origin.objects.count(),
                StrainTranslation.objects.count(),
                AuditLog.objects.count(),
            ),
            counts,
        )
        self.assertEqual(_snapshot(), before)

    def test_replay_of_new_location_does_not_create_a_second_location(self):
        key = uuid.uuid4()
        first = self.france(request_id=key)
        self.assertEqual(first.status_code, 201, first.content)
        replay = self.france(request_id=key)
        self.assertEqual(replay.status_code, 200, replay.content)
        self.assertEqual(
            replay.json()["strain"]["code"], first.json()["strain"]["code"]
        )
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 1)
        self.assertEqual(BiologicalProvenance.objects.count(), 1)
        self.assertEqual(Strain.objects.count(), 1)
        self.assertEqual(AuditLog.objects.count(), 3)

    def test_legacy_country_name_is_accepted_only_to_replay_an_old_receipt(self):
        location = self.location(self.a, "France", "FRA", "FR")
        first = self.reuse(location)
        self.assertEqual(first.status_code, 201, first.content)
        receipt = InstitutionStrainCreationRequest.objects.get()
        old_payload = {"country": "FR", "country_name": "France", "bbb_code": "FRA"}
        receipt.intent = {
            "profile": self.profile.pk,
            **old_payload,
            **dict.fromkeys(
                (
                    "link_collection_location",
                    "acquisition_type",
                    "donor_institution",
                    "latitude",
                    "longitude",
                    "name",
                    "name_language",
                )
            ),
        }
        receipt.save(update_fields=["intent"])
        before = (
            _snapshot(),
            list(AuditLog.objects.values()),
            list(OrganizationProvenanceCode.objects.values()),
        )
        replay = self.create(old_payload, request_id=receipt.request_id)
        self.assertEqual(replay.status_code, 200, replay.content)
        self.assertEqual(replay.json()["strain"]["id"], first.json()["strain"]["id"])
        fresh = self.create(old_payload)
        self.assertEqual(fresh.status_code, 400, fresh.content)
        self.assertEqual(fresh.json()["country_name"], ["not_allowed"])
        self.assertEqual(
            (
                _snapshot(),
                list(AuditLog.objects.values()),
                list(OrganizationProvenanceCode.objects.values()),
            ),
            before,
        )
        self.assertEqual(InstitutionStrainCreationRequest.objects.count(), 1)

    def test_same_key_with_a_different_intent_is_a_conflict(self):
        key = uuid.uuid4()
        self.assertEqual(self.france(request_id=key).status_code, 201)
        for change in (
            {"country": "JP", "bbb_code": "JPN"},
            {"location_label": "Different Harbor"},
            {"name": "N", "name_language": "fr"},
            {"acquisition_type": "field_collection"},
            {"latitude": 1, "longitude": 1},
        ):
            with self.subTest(change=change):
                conflict = self.france(extra=change, request_id=key)
                self.assertEqual(
                    (conflict.status_code, conflict.json()),
                    (409, {"code": "strain_creation_request_conflict"}),
                )
        # Another profile with the same key is also a materially different intent.
        other = self.france(profile=self.other_profile, request_id=key)
        self.assertEqual(other.status_code, 409)
        self.assertEqual(Strain.objects.count(), 1)
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 1)

    def test_distinct_keys_allow_intentional_separate_strains(self):
        location = self.location(self.a, "France", "FRA", "FR")
        first = self.reuse(location, request_id=uuid.uuid4())
        second = self.reuse(location, request_id=uuid.uuid4())
        self.assertEqual(first.json()["strain"]["code"], "AAU-FRA-1")
        self.assertEqual(second.json()["strain"]["code"], "AAU-FRA-2")
        self.assertEqual(Strain.objects.count(), 2)

    def test_keys_do_not_cross_institution_boundaries(self):
        b_profile = InstitutionSpecies.objects.create(
            organization=self.b,
            species=self.species,
            scientific_name="Aurelia aurita",
        )
        OrganizationSpeciesCode.objects.create(
            organization=self.b, species=self.species, code="AUB"
        )
        a_location = self.location(self.a, "France", "FRA", "FR")
        b_location = self.location(self.b, "France", "PRB", "FR")
        key = uuid.uuid4()
        self.assertEqual(self.reuse(a_location, request_id=key).status_code, 201)
        # The same key in another institution is a different scope, never a replay.
        response = self.reuse(
            b_location, organization=self.b, profile=b_profile, request_id=key
        )
        self.assertEqual(response.status_code, 201, response.content)
        self.assertEqual(response.json()["strain"]["code"], "AUB-PRB-1")
        self.assertEqual(Strain.objects.count(), 2)

    def test_rollback_leaves_no_idempotency_receipt(self):
        key = uuid.uuid4()
        with patch.object(
            institution_strains,
            "create_local_strain_identity",
            side_effect=ValidationError("boom", code="identity_exists"),
        ):
            response = self.france(request_id=key)
        self.assertEqual(response.status_code, 409)
        self.assertFalse(InstitutionStrainCreationRequest.objects.exists())
        # The same key can be retried cleanly after the failure.
        retry = self.france(request_id=key)
        self.assertEqual(retry.status_code, 201, retry.content)
        self.assertEqual(InstitutionStrainCreationRequest.objects.count(), 1)


@skipUnless(
    connection.vendor == "postgresql",
    "Requires a new verified disposable PostgreSQL instance.",
)
class InstitutionStrainConcurrencyTests(SpeciesReviewTransactionTestCase):
    """True concurrent creations with PostgreSQL row locks."""

    def setUp(self):
        users = get_user_model().objects
        self.a = Organization.objects.create(name="Strain race A")
        self.b = Organization.objects.create(name="Strain race B")
        self.admins = {}
        for organization in (self.a, self.b):
            admin = users.create_user(
                username=f"sr-{organization.pk}",
                email=f"sr{organization.pk}@example.org",
            )
            OrganizationMembership.objects.create(
                user=admin,
                organization=organization,
                role=OrganizationMembership.Role.ADMIN,
            )
            self.admins[organization.pk] = admin
        self.species = Species.objects.create(scientific_name="Race species")
        self.b_species = Species.objects.create(scientific_name="Other race species")
        self.profiles = {}
        for organization, species in ((self.a, self.species), (self.b, self.b_species)):
            # Two institutions may legitimately hold the same AAA for different Species.
            OrganizationSpeciesCode.objects.create(
                organization=organization, species=species, code="RAC"
            )
            self.profiles[organization.pk] = InstitutionSpecies.objects.create(
                organization=organization,
                species=species,
                scientific_name=species.scientific_name,
            )

    def second_admin(self, organization):
        user = get_user_model().objects.create_user(
            username="second-race-admin", email="second@example.org"
        )
        OrganizationMembership.objects.create(
            user=user, organization=organization, role=OrganizationMembership.Role.ADMIN
        )
        return user

    def run_parallel(self, calls):
        barrier = Barrier(len(calls))

        def worker(call):
            close_old_connections()
            try:
                barrier.wait(timeout=10)
                organization, data, *actors = call
                try:
                    strain, created = institution_strains.create_institution_strain(
                        user=actors[0] if actors else self.admins[organization.pk],
                        organization=organization,
                        profile_pk=self.profiles[organization.pk].pk,
                        data=data,
                    )
                except institution_strains.InstitutionSpeciesConflict as error:
                    return ("conflict", error.code)
                return (strain.code, created)
            finally:
                close_old_connections()

        with ThreadPoolExecutor(max_workers=len(calls)) as pool:
            return [
                future.result(timeout=30)
                for future in [pool.submit(worker, call) for call in calls]
            ]

    def lagoon(self, **extra):
        return {
            "request_id": str(uuid.uuid4()),
            "country": "NC",
            "location_label": "South Lagoon",
            "bbb_code": "LAG",
            **extra,
        }

    def test_concurrent_first_use_of_a_location_creates_one_bbb(self):
        results = self.run_parallel([(self.a, self.lagoon()) for _ in range(3)])
        self.assertEqual(
            sorted(code for code, _created in results),
            ["RAC-LAG-1", "RAC-LAG-2", "RAC-LAG-3"],
        )
        self.assertEqual(
            OrganizationProvenanceCode.objects.filter(organization=self.a).count(), 1
        )
        self.assertEqual(LocalStrainIdentity.objects.count(), 3)
        self.assertEqual(AuditLog.objects.filter(object_type="strain").count(), 3)

    def test_concurrent_conflicting_bbbs_for_one_location_never_create_two(self):
        results = self.run_parallel(
            [
                (self.a, self.lagoon()),
                (
                    self.a,
                    self.lagoon(bbb_code="LGN", location_label="south   LAGOON"),
                    self.second_admin(self.a),
                ),
            ]
        )
        conflicts = [value for kind, value in results if kind == "conflict"]
        self.assertEqual(conflicts, ["collection_location_name_taken"])
        self.assertIn(
            next(kind for kind, _value in results if kind != "conflict"),
            ("RAC-LAG-1", "RAC-LGN-1"),
        )
        self.assertEqual(
            OrganizationProvenanceCode.objects.filter(organization=self.a).count(), 1
        )

    def test_concurrent_same_bbb_for_distinct_locations_has_one_winner(self):
        results = self.run_parallel(
            [
                (self.a, self.lagoon()),
                (
                    self.a,
                    self.lagoon(location_label="North Lagoon"),
                    self.second_admin(self.a),
                ),
            ]
        )
        self.assertCountEqual(
            results,
            [("RAC-LAG-1", True), ("conflict", "collection_location_code_taken")],
        )
        self.assertEqual(OrganizationProvenanceCode.objects.count(), 1)
        self.assertEqual(BiologicalProvenance.objects.count(), 1)
        self.assertEqual(
            AuditLog.objects.filter(object_type="organization_provenance_code").count(),
            1,
        )

    def test_identical_prefixes_across_institutions_allocate_independently(self):
        results = self.run_parallel([(self.a, self.lagoon()), (self.b, self.lagoon())])
        self.assertEqual(
            sorted(code for code, _created in results), ["RAC-LAG-1", "RAC-LAG-1"]
        )
        self.assertEqual(
            set(Strain.objects.values_list("organization_id", "code")),
            {(self.a.pk, "RAC-LAG-1"), (self.b.pk, "RAC-LAG-1")},
        )

    def test_concurrent_identical_submissions_create_exactly_one_strain(self):
        payload = self.lagoon()
        results = self.run_parallel([(self.a, payload) for _ in range(3)])
        self.assertEqual(len({code for code, _created in results}), 1)
        self.assertEqual(sum(1 for _code, created in results if created), 1)
        self.assertEqual(Strain.objects.count(), 1)
        self.assertEqual(AuditLog.objects.filter(object_type="strain").count(), 1)


class InstitutionStrainReceiptMigrationTests(SpeciesReviewTransactionTestCase):
    """taxonomy.0013 rollback never drops Strain creation receipts."""

    old = ("taxonomy", "0012_institution_species_foundation")
    new = ("taxonomy", "0013_institutionstraincreationrequest")

    def setUp(self):
        leaves = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(leaves))
        self.organization = Organization.objects.create(name="Strain receipt rollback")
        self.admin = get_user_model().objects.create_user(
            username="receipt-admin", email="receipt@example.org"
        )
        species = Species.objects.create(scientific_name="Receipt species")
        # No collection country: 0015's own refusal must not pre-empt 0013's.
        self.strain = Strain.objects.create(
            organization=self.organization, species=species, code="REC-LAB-1"
        )

    def receipt(self):
        return InstitutionStrainCreationRequest.objects.create(
            organization=self.organization,
            actor=self.admin,
            request_id=uuid.uuid4(),
            intent={"profile": 1},
            strain=self.strain,
        )

    def receipts(self):
        return list(InstitutionStrainCreationRequest.objects.order_by("pk").values())

    def test_empty_reverse_drops_table_but_populated_reverse_is_refused(self):
        table = InstitutionStrainCreationRequest._meta.db_table
        leaves = MigrationExecutor(connection).loader.graph.leaf_nodes()
        MigrationExecutor(connection).migrate([self.old])
        self.assertNotIn(table, connection.introspection.table_names())
        self.assertNotIn(
            self.new, MigrationExecutor(connection).loader.applied_migrations
        )
        self.strain.refresh_from_db(fields=["code", "species_id"])
        MigrationExecutor(connection).migrate(leaves)
        self.assertIn(table, connection.introspection.table_names())

        receipt = self.receipt()
        before = self.receipts()
        with self.assertRaisesRegex(
            IrreversibleError, "Strain creation receipts must be retained"
        ):
            MigrationExecutor(connection).migrate([self.old])
        self.assertIn(table, connection.introspection.table_names())
        self.assertIn(self.new, MigrationExecutor(connection).loader.applied_migrations)
        self.assertEqual(self.receipts(), before)
        MigrationExecutor(connection).migrate(leaves)
        self.assertEqual(self.receipts(), before)
        self.assertEqual(
            InstitutionStrainCreationRequest.objects.get(pk=receipt.pk).strain_id,
            self.strain.pk,
        )

    @skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL table locks")
    def test_rollback_preflight_fences_writers_and_refuses_busy_table(self):
        migration = import_module(
            "apps.taxonomy.migrations.0013_institutionstraincreationrequest"
        )

        def preflight():
            with connection.schema_editor(atomic=False) as editor:
                migration.refuse_receipt_loss(django_apps, editor)

        def blocked():
            close_old_connections()
            try:
                with transaction.atomic():
                    with connection.cursor() as cursor:
                        cursor.execute("SET LOCAL lock_timeout = '200ms'")
                    self.receipt()
            except DatabaseError as error:
                cause = error.__cause__
                return getattr(cause, "sqlstate", None) or getattr(
                    cause, "pgcode", None
                )
            finally:
                connection.close()
            return "committed"

        with transaction.atomic():
            preflight()
            with ThreadPoolExecutor(max_workers=1) as pool:
                self.assertEqual(pool.submit(blocked).result(timeout=15), "55P03")
        self.assertEqual(self.receipts(), [])

        holding, release = Event(), Event()

        def hold_receipt():
            close_old_connections()
            try:
                with transaction.atomic():
                    self.receipt()
                    holding.set()
                    if not release.wait(timeout=10):
                        raise AssertionError("Competing receipt was not released")
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(hold_receipt)
            try:
                self.assertTrue(holding.wait(timeout=10))
                with self.assertRaises(DatabaseError) as caught, transaction.atomic():
                    preflight()
                cause = caught.exception.__cause__
                self.assertEqual(
                    getattr(cause, "sqlstate", None) or getattr(cause, "pgcode", None),
                    "55P03",
                )
            finally:
                release.set()
            future.result(timeout=15)
        self.assertEqual(len(self.receipts()), 1)
        with (
            self.assertRaisesRegex(IrreversibleError, "must be retained"),
            transaction.atomic(),
        ):
            preflight()
