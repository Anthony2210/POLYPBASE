"""The historical rehearsal helper must never weaken the real capability."""

from importlib import import_module
from types import SimpleNamespace
from unittest.mock import patch

from django.db.migrations.executor import MigrationExecutor as DjangoMigrationExecutor
from django.db.migrations.loader import MigrationLoader
from django.test import SimpleTestCase

from .migration_test_utils import (
    BOX_1902_CAPABILITY,
    MigrationExecutor,
    historical_targets,
)


class HistoricalTargetsTests(SimpleTestCase):
    def setUp(self):
        self.loader = MigrationLoader(None)

    def test_incompatible_direct_dependency_is_rejected(self):
        historical = [
            ("cultures", "0015_box_merged_into_box_previous_global_code_and_more"),
            ("organizations", "0001_initial"),
        ]
        for targets in (historical, historical[::-1]):
            with (
                self.subTest(targets=targets),
                self.assertRaisesRegex(
                    ValueError,
                    r"organizations\.0001_initial.*organizations\.0002_organization_portable_id",
                ),
            ):
                historical_targets(self.loader, {"cultures", "organizations"}, targets)

    def test_incompatible_transitive_dependency_is_rejected(self):
        cultures = ("cultures", "0018_historicalboxmovement")
        required = ("taxonomy", "0009_localstrainnumbercounter")
        self.assertNotIn(required, self.loader.graph.node_map[cultures].parents)
        self.assertIn(required, self.loader.graph.forwards_plan(cultures))
        with self.assertRaisesRegex(
            ValueError,
            r"taxonomy\.0008_strain_canonical_global_identity.*taxonomy\.0009_localstrainnumbercounter",
        ):
            historical_targets(
                self.loader,
                {"cultures", "taxonomy"},
                [
                    cultures,
                    ("taxonomy", "0008_strain_canonical_global_identity"),
                ],
            )

    def test_compatible_multi_app_dependencies_are_accepted(self):
        historical = [
            ("cultures", "0018_historicalboxmovement"),
            ("organizations", "0002_organization_portable_id"),
            ("taxonomy", "0009_localstrainnumbercounter"),
        ]
        targets = historical_targets(
            self.loader, {node[0] for node in historical}, historical
        )
        self.assertTrue(set(historical) <= set(targets))
        self.assertIn(("sharing", "0001_initial"), targets)

    def test_0018_excludes_both_integrated_branches(self):
        before = ("cultures", "0018_historicalboxmovement")
        targets = historical_targets(self.loader, {"cultures"}, [before])
        closure = {
            node
            for target in targets
            for node in self.loader.graph.forwards_plan(target)
        }
        self.assertEqual(
            {node for node in closure if node[0] == "cultures"},
            {
                node
                for node in self.loader.graph.forwards_plan(before)
                if node[0] == "cultures"
            },
        )
        for name in (
            "0019_box_dna_validation",
            "0019_history_revision_storage",
            "0020_history_revision_guards",
            "0021_merge_dna_and_history",
            "0019_global_box_identity",
            "0020_box_donation_proposal",
            "0022_box_global_identity",
            "0023_box_local_id_alias",
            "0024_merge_donation_and_local_identity",
            "0024_local_id_guard_search_path",
            "0025_merge_local_id_hardening_and_donations",
            "0026_box_planned_weekday",
            "0027_box_planned_weekday_change",
        ):
            self.assertNotIn(("cultures", name), closure)
        self.assertEqual(
            self.loader.graph.leaf_nodes("cultures"),
            [
                ("cultures", "0027_box_planned_weekday_change"),
                ("cultures", "0028_link_global_box_identities"),
            ],
        )
        self.assertFalse(self.loader.detect_conflicts())

    def test_joined_leaf_preserves_both_0024_branches_without_operations(self):
        joined = ("cultures", "0025_merge_local_id_hardening_and_donations")
        parents = {
            ("cultures", "0024_local_id_guard_search_path"),
            ("cultures", "0024_merge_donation_and_local_identity"),
        }
        migration = self.loader.graph.nodes[joined]
        self.assertEqual(set(migration.dependencies), parents)
        self.assertEqual(
            {node.key for node in self.loader.graph.node_map[joined].parents}, parents
        )
        self.assertEqual(migration.operations, [])
        self.assertTrue(parents <= set(self.loader.graph.forwards_plan(joined)))

    def test_older_dependency_does_not_conflict_with_a_newer_explicit_target(self):
        historical = [
            ("cultures", "0009_portable_lineage"),
            ("organizations", "0002_organization_portable_id"),
        ]
        targets = historical_targets(
            self.loader, {node[0] for node in historical}, historical
        )
        self.assertTrue(set(historical) <= set(targets))
        self.assertNotIn(("sharing", "0001_initial"), targets)

    def test_existing_caller_targets_are_preserved(self):
        cultures_14 = ("cultures", "0014_box_movement_week_matches_moved_at")
        measurements_13 = ("measurements", "0013_historical_temperature_receipt")
        measurements_5 = ("measurements", "0005_biologicalmeasurement_week_start")
        organizations_1 = ("organizations", "0001_initial")
        organizations_2 = ("organizations", "0002_organization_portable_id")
        taxonomy_nodes = sorted(
            node for node in self.loader.graph.nodes if node[0] == "taxonomy"
        )
        cases = [
            [("cultures", "0013_box_movement_kind_week_links"), measurements_13],
            [("cultures", "0011_protect_subculture_history"), measurements_13],
            [("cultures", "0009_portable_lineage"), measurements_5],
            [organizations_1, cultures_14, measurements_13],
            [
                ("taxonomy", "0007_localstrainidentity_provenance_code_assignment"),
                cultures_14,
                measurements_13,
            ],
        ]
        # Portable lineage visits both culture states and every taxonomy target.
        for cultures in ("0008_transfer_v2_source_package", "0009_portable_lineage"):
            for taxonomy in taxonomy_nodes:
                organization = (
                    organizations_2
                    if taxonomy >= ("taxonomy", "0012_institution_species_foundation")
                    else organizations_1
                )
                cases.append(
                    [measurements_5, ("cultures", cultures), organization, taxonomy]
                )
        # The three taxonomy modules exercise before/after states from 0003 to 0007.
        for taxonomy in taxonomy_nodes[2:7]:
            cases.append([cultures_14, measurements_13, taxonomy, organizations_1])
        for historical in cases:
            with self.subTest(historical=historical):
                loader = MigrationLoader(None)
                graph = loader.graph
                apps = {node[0] for node in historical}
                pinned = {
                    target[0]: {
                        node
                        for node in graph.forwards_plan(target)
                        if node[0] == target[0]
                    }
                    for target in historical
                }
                expected = []
                for leaf in graph.leaf_nodes():
                    if leaf[0] in apps:
                        continue
                    leaf_closure = set(graph.forwards_plan(leaf))
                    if all(
                        {node for node in leaf_closure if node[0] == app} <= nodes
                        for app, nodes in pinned.items()
                    ):
                        expected.append(leaf)
                targets = historical_targets(loader, apps, historical)
                self.assertEqual(targets, expected + historical)
                self.assertNotIn(("sharing", "0001_initial"), targets)
                if historical == [organizations_1, cultures_14, measurements_13]:
                    self.assertNotIn(
                        ("taxonomy", "0015_provenance_country_acquisition_types"),
                        targets,
                    )
                closure = {
                    node for target in targets for node in graph.forwards_plan(target)
                }
                for app, nodes in pinned.items():
                    self.assertEqual(
                        {node for node in closure if node[0] == app}, nodes
                    )

    def test_portable_lineage_rejects_new_taxonomy_with_initial_organization(self):
        for cultures in ("0008_transfer_v2_source_package", "0009_portable_lineage"):
            for taxonomy in (
                "0012_institution_species_foundation",
                "0013_institutionstraincreationrequest",
                "0014_speciescodechangerequest",
                "0015_provenance_country_acquisition_types",
            ):
                historical = [
                    ("measurements", "0005_biologicalmeasurement_week_start"),
                    ("cultures", cultures),
                    ("organizations", "0001_initial"),
                    ("taxonomy", taxonomy),
                ]
                for targets in (historical, historical[::-1]):
                    with self.subTest(targets=targets):
                        loader = MigrationLoader(None)
                        self.assertIn(
                            ("organizations", "0002_organization_portable_id"),
                            loader.graph.forwards_plan(("taxonomy", taxonomy)),
                        )
                        with self.assertRaisesRegex(
                            ValueError,
                            r"organizations\.0001_initial.*organizations\.0002_organization_portable_id",
                        ):
                            historical_targets(
                                loader, {node[0] for node in targets}, targets
                            )


class HistoricalMigrationExecutorTests(SimpleTestCase):
    def executor(self, vendor):
        loader = MigrationLoader(None)
        originals = dict(loader.graph.nodes)

        def initialize(executor, connection, progress_callback):
            executor.loader = loader

        with patch.object(DjangoMigrationExecutor, "__init__", initialize):
            executor = MigrationExecutor(SimpleNamespace(vendor=vendor))
        return executor, originals

    def test_only_the_sqlite_capability_operations_are_excluded(self):
        executor, originals = self.executor("sqlite")
        self.assertEqual(set(executor.loader.graph.nodes), set(originals))
        for node, migration in originals.items():
            actual = executor.loader.graph.nodes[node]
            if node == BOX_1902_CAPABILITY:
                self.assertIsNot(actual, migration)
                self.assertEqual(actual.operations, [])
                self.assertEqual(actual.dependencies, migration.dependencies)
                self.assertEqual(len(migration.operations), 1)
                self.assertIs(executor.loader.disk_migrations[node], actual)
            else:
                self.assertIs(actual, migration)

    def test_postgresql_keeps_the_real_irreversible_capability(self):
        executor, originals = self.executor("postgresql")
        for node, migration in originals.items():
            self.assertIs(executor.loader.graph.nodes[node], migration)
        migration = import_module(
            "apps.measurements.migrations.0018_box_1902_preservation"
        )
        operation = executor.loader.graph.nodes[BOX_1902_CAPABILITY].operations[0]
        self.assertIs(operation.code, migration.forwards)
        self.assertIs(operation.reverse_code, migration.backwards)

    def test_new_loaders_still_have_the_real_operations_after_sqlite_rehearsal(self):
        self.executor("sqlite")
        loader = MigrationLoader(None)
        self.assertEqual(len(loader.graph.nodes[BOX_1902_CAPABILITY].operations), 1)
