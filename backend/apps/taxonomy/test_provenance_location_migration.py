"""Exercise the location migration against synthetic identifiers and assignments."""

from django.db import IntegrityError, connection, transaction
from django.db.migrations.exceptions import IrreversibleError

from config.migration_test_utils import MigrationExecutor

from .test_species_review_regressions import SpeciesReviewTransactionTestCase


class ProvenanceLocationMigrationTests(SpeciesReviewTransactionTestCase):
    previous = ("taxonomy", "0015_provenance_country_acquisition_types")
    current = ("taxonomy", "0016_provenance_locations")

    def setUp(self):
        super().setUp()
        leaves = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(leaves))
        self.old = self.migrate(self.previous)
        self.organization = self.old.get_model(
            "organizations", "Organization"
        ).objects.create(name="Migration Lab")

    def migrate(self, target):
        return MigrationExecutor(connection).migrate([target]).apps

    def assignment(self, state, code, **fields):
        provenance = state.get_model("taxonomy", "BiologicalProvenance").objects.create(
            name="Synthetic name"
        )
        return state.get_model("taxonomy", "OrganizationProvenanceCode").objects.create(
            organization_id=self.organization.pk,
            biological_provenance_id=provenance.pk,
            code=code,
            **fields,
        )

    def test_forward_preserves_rows_and_safe_reverse(self):
        self.assignment(self.old, "LAB", country_code="FR")
        self.assignment(self.old, "OLD")
        species = self.old.get_model("taxonomy", "Species").objects.create(
            scientific_name="Synthetic species"
        )
        strain = self.old.get_model("taxonomy", "Strain").objects.create(
            species_id=species.pk,
            code="SYN-LAB-1",
            origin_code="LAB",
            number=1,
            organization_id=self.organization.pk,
        )
        self.old.get_model("cultures", "Box").objects.create(
            strain_id=strain.pk,
            organization_id=self.organization.pk,
            global_code="SYN-LAB-1.001",
            box_number="001",
        )
        models = (
            ("taxonomy", "OrganizationProvenanceCode"),
            ("taxonomy", "BiologicalProvenance"),
            ("taxonomy", "Strain"),
            ("cultures", "Box"),
        )
        before = {
            pair: list(self.old.get_model(*pair).objects.order_by("pk").values())
            for pair in models
        }
        state = self.migrate(self.current)
        self.assertEqual(
            list(
                state.get_model(*models[0])
                .objects.order_by("pk")
                .values_list(
                    "location_label",
                    "location_key",
                    "country_unknown",
                    "location_unknown",
                )
            ),
            [(None, None, False, False)] * 2,
        )
        for state in (state, self.migrate(self.previous)):
            for pair, rows in before.items():
                self.assertEqual(
                    list(
                        state.get_model(*pair).objects.order_by("pk").values(*rows[0])
                    ),
                    rows,
                )

    def test_reverse_refuses_loss_of_flags_labels_and_duplicate_countries(self):
        state = self.migrate(self.current)
        for fields, reason in (
            ({"country_unknown": True, "location_unknown": True}, "classifications"),
            (
                {
                    "country_code": "FR",
                    "location_label": "Harbor",
                    "location_key": "harbor",
                },
                "classifications",
            ),
            ({"country_code": "FR"}, "Multiple provenance codes"),
        ):
            with self.subTest(fields=fields):
                if reason.startswith("Multiple"):
                    self.assignment(state, "ALT", country_code="FR")
                row = self.assignment(state, "NEW", **fields)
                with self.assertRaisesRegex(IrreversibleError, reason):
                    self.migrate(self.previous)
                row.refresh_from_db()
                for field, value in fields.items():
                    self.assertEqual(getattr(row, field), value)
                row.delete()

    def test_database_guards_known_location_uniqueness_and_consistent_metadata(self):
        state = self.migrate(self.current)
        fields = {
            "country_code": "FR",
            "location_label": "Harbor",
            "location_key": "harbor",
        }
        self.assignment(state, "LAB", **fields)
        with self.assertRaises(IntegrityError), transaction.atomic():
            self.assignment(state, "ALT", **fields)
        with self.assertRaises(IntegrityError), transaction.atomic():
            self.assignment(state, "ALT", country_unknown=True, **fields)
        with self.assertRaises(IntegrityError), transaction.atomic():
            self.assignment(
                state, "ALT", country_code="FR", location_label="Missing key"
            )
