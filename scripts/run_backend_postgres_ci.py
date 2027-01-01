"""Run the live backend PostgreSQL regressions on the hosted Actions service."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys

from validate_historical_movements_ci import schema_findings
from validate_history_revision_ci import TEST_LABELS as HISTORY_LABELS, installed_schema


ROOT = Path(__file__).resolve().parents[1]
SETTINGS = "config.backend_postgres_ci_settings"
SPECIES_LABELS = (
    "apps.taxonomy.test_species_resolution_retirement",
    "apps.taxonomy.test_existing_species_actions",
    "apps.taxonomy.test_institution_strains.InstitutionStrainConcurrencyTests",
    "apps.taxonomy.test_provenance_location_migration",
    "apps.taxonomy.test_species_code_change_apply.SpeciesCodeChangePostgresTests",
)
MOVEMENT_LABELS = (
    "apps.cultures.test_movement_insertions",
    "apps.cultures.test_movement_week_correction",
    "apps.cultures.test_movement_removals",
    "apps.cultures.test_movement_removal_history",
    "apps.cultures.test_admin_movement_removals",
    "apps.cultures.test_historical_movements_postgres_ci",
    "apps.cultures.test_reconstructed_movement_import_db.ReconstructedMovementImportPostgresTests",
    "apps.cultures.test_reconstructed_movement_import_db.ReconstructedMovementMigrationTests",
    "apps.cultures.test_reconstructed_movement_reader",
    "apps.cultures.test_history_audit_lookup",
    "apps.cultures.test_overview_deactivation_markers",
    "apps.cultures.test_overview_history.OverviewHistoryTests."
    "test_shared_temperature_wire_format_matches_legacy_and_masks_foreign_zone",
    "apps.cultures.test_overview_history.OverviewHistoryTests."
    "test_chart_projection_preserves_the_shared_chart_payload",
    "apps.cultures.test_overview_history.OverviewHistoryTests."
    "test_batch_temperature_inputs_match_box_endpoints_across_local_stays",
    "apps.cultures.test_overview_history.OverviewHistoryTests."
    "test_progressive_chart_batches_reassemble_the_single_chart_projection",
    "apps.cultures.test_box_detail_organization_scoping",
    "apps.cultures.test_zone_visibility_audit",
    "apps.cultures.test_zone_visibility_projections",
    "apps.cultures.test_box_inventory_ordering",
    "apps.cultures.test_box_inventory_performance",
    "apps.cultures.test_zone_summary_api",
    "apps.cultures.test_zone_history_api",
    "apps.cultures.test_box_strain_names",
    "apps.exports.test_zone_visibility",
)
MOVEMENT_INSERTION_REQUIRED = (
    {
        f"{MOVEMENT_LABELS[0]}.MovementInsertionPostgresTests.{method}"
        for method in (
            "test_two_insertions_with_one_revision_only_commit_once",
            "test_add_column_forward_is_no_rewrite_and_reverse_preserves_history",
        )
    }
    | {
        f"{MOVEMENT_LABELS[1]}.MovementWeekCorrectionPostgresTests.{method}"
        for method in (
            "test_two_corrections_into_the_same_free_week_commit_once",
            "test_correction_racing_an_insertion_into_the_same_week",
        )
    }
    | {
        "apps.cultures.test_reconstructed_movement_import_db.ReconstructedMovementImportPostgresTests."
        + method
        for method in (
            "test_concurrent_apply_commits_once_then_replays",
            "test_apply_uses_existing_runtime_permissions",
            "test_source_inserts_are_fenced_until_commit",
        )
    }
    | {
        "apps.cultures.test_reconstructed_movement_import_db.ReconstructedMovementMigrationTests."
        + method
        for method in (
            "test_only_new_tables_are_added_and_reversed",
            "test_rollback_refuses_with_only_a_stored_movement",
            "test_rollback_refuses_with_only_an_empty_import_receipt",
        )
    }
    | {
        "apps.cultures.test_reconstructed_movement_reader.ReconstructedMovementReaderTests."
        + method
        for method in (
            "test_every_reader_matches_projection_before_and_after_import",
            "test_post_import_source_reading_changes_do_not_change_any_reader",
            "test_reader_query_budgets_drop_after_import_and_stay_fixed_at_scale",
        )
    }
    | {
        "apps.cultures.test_admin_movement_removals.AdminMovementRemovalPostgresTests."
        + method
        for method in (
            "test_two_admins_removing_the_same_movement_remove_it_once",
            "test_two_overlapping_removals_apply_only_one",
            "test_a_removal_racing_a_new_move",
            "test_a_removal_racing_a_correction_of_the_next_departure",
            "test_a_removal_racing_a_past_insertion",
        )
    }
)
BOX_LABELS = ("apps.cultures.test_box_1902_correction_v2_postgres",)
LOCATION_BLOCK_LABELS = ("apps.cultures.test_location_blocks_postgres",)
LOCATION_BLOCK_REQUIRED = {
    f"{LOCATION_BLOCK_LABELS[0]}.LocationBlockInstitutionGuardTests.{method}"
    for method in (
        "test_bulk_membership_and_single_location_edit_do_not_deadlock",
        "test_both_integrity_triggers_are_installed",
        "test_database_rejects_cross_institution_zone_block_links",
        "test_database_rejects_moving_a_block_away_from_linked_locations",
    )
}
DATA_HEALTH_LABELS = (
    "apps.cultures.test_data_health",
    "apps.cultures.test_data_health_command",
    "apps.cultures.test_data_health_history",
    "apps.cultures.test_data_health_classification",
)
PROBE_ASSIGNMENT_LABELS = (
    "apps.measurements.test_probe_assignments",
    "apps.measurements.test_probe_assignment_api",
)
INSTITUTION_TIME_ZONE_CONCURRENCY = "apps.organizations.test_time_zone_postgres"
INSTITUTION_CREATION_CONCURRENCY = (
    "apps.organizations.test_institution_creation_postgres"
)
INSTITUTION_TIME_ZONE_REQUIRED = {
    f"{INSTITUTION_TIME_ZONE_CONCURRENCY}.InstitutionTimeZoneConcurrencyTests.{method}"
    for method in (
        "test_existing_row_is_locked_from_comparison_until_save",
        "test_missing_row_cannot_turn_stale_save_into_update_of_concurrent_insert",
    )
} | {
    f"{INSTITUTION_CREATION_CONCURRENCY}."
    f"InstitutionCreationPostgresConcurrencyTests.{method}"
    for method in (
        "test_two_concurrent_creations_with_same_name_commit_once",
        "test_two_concurrent_creations_with_distinct_names_both_commit",
    )
}
ACCOUNTS_LABELS = ("apps.accounts.test_postgres_concurrency",)
ACCOUNTS_REQUIRED = {
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_concurrent_failed_logins_admit_only_up_to_the_limit",
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_concurrent_resets_queue_only_up_to_the_limit",
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_concurrent_successful_logins_do_not_consume_the_shared_ip_budget",
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_concurrent_logins_run_at_most_limit_password_checks",
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_concurrent_mixed_burst_respects_the_budget_on_one_key",
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_mixed_logins_block_on_failures_only",
    "apps.accounts.test_postgres_concurrency.ThrottleAdmissionConcurrencyTests."
    "test_blocked_ip_concurrent_distinct_identifiers_create_no_rows",
    "apps.accounts.test_postgres_concurrency.IntermediateMigrationCompatibilityTests."
    "test_old_code_inserts_succeed_after_0009_and_at_head",
}
BOX_TEMPERATURE_LABELS = (
    "apps.cultures.test_record_period_temperature",
    "apps.cultures.test_box_historical_temperature_api",
    "apps.cultures.test_box_temperature_setpoints",
)
SPECIES_REQUIRED = {
    f"{SPECIES_LABELS[2]}.test_concurrent_conflicting_bbbs_for_one_location_never_create_two",
    f"{SPECIES_LABELS[2]}.test_concurrent_same_bbb_for_distinct_locations_has_one_winner",
    f"{SPECIES_LABELS[3]}.ProvenanceLocationMigrationTests.test_forward_preserves_rows_and_safe_reverse",
    f"{SPECIES_LABELS[0]}.RetiredResolutionTests.test_retired_resolve_never_creates_profile_code_or_audit",
    *(
        f"{SPECIES_LABELS[1]}.ExistingSpeciesConcurrencyTests.{method}"
        for method in (
            "test_concurrent_first_association_creates_one_profile_and_one_registration",
            "test_concurrent_retries_of_one_request_create_one_strain",
            "test_concurrent_edit_and_strain_creation_never_overwrite_or_duplicate",
        )
    ),
    *(
        f"{SPECIES_LABELS[4]}.{method}"
        for method in (
            "test_duplicate_submit_same_key_commits_once_and_replays",
            "test_concurrent_apply_and_automatic_box_creation_stay_consistent",
            "test_concurrent_apply_and_strain_edit_stay_consistent",
        )
    ),
}
BOX_REQUIRED = {
    f"{BOX_LABELS[0]}.Box1902CorrectionV2PostgreSQLTests.{method}"
    for method in (
        "test_installation_on_populated_history_rejects_runtime_owner_then_preserves_rows",
        "test_exact_correction_preserves_all_41_confirmations",
    )
}
SQLITE_ONLY = (
    "apps.cultures.test_history_audit_lookup.HistoryAuditLookupTests."
    "test_synthetic_before_after_sqlite_full_identity_index_plans"
)
# Migration 0026: constraint, rollback refusal and reversal, and the reverse
# guard's isolation check and table lock (including a contended table).
PLANNED_WEEKDAY_PREFLIGHT = (
    "apps.cultures.test_rollback_plan_preflight.RollbackPlanPreflightTests"
)
PLANNED_WEEKDAY_GUARD = (
    "apps.cultures.test_box_planned_weekday_migrations."
    "BoxPlannedWeekdayRollbackGuardPostgresTests"
)
PLANNED_WEEKDAY_LABELS = (
    "apps.cultures.test_box_planned_weekday_migrations",
    "apps.cultures.test_box_planned_weekday.PlannedWeekdayConstraintTests",
    f"{PLANNED_WEEKDAY_PREFLIGHT}.test_planned_weekday_rollback_is_refused_while_any_box_has_one",
    f"{PLANNED_WEEKDAY_PREFLIGHT}.test_planned_weekday_rollback_reverses_when_every_value_is_null",
    f"{PLANNED_WEEKDAY_PREFLIGHT}.test_planned_weekday_history_rollback_is_refused_with_a_dated_change",
    "apps.cultures.test_planned_weekday_history_migrations",
)
PLANNING_STATUS_LABELS = (
    "apps.cultures.test_overview_weekly_planning",
    "apps.cultures.test_box_planned_weekday_bulk",
    "apps.cultures.test_planned_weekday_history",
    "apps.cultures.test_missing_measurement_weeks",
)
# Migration 0020: the weekly slot frees bonus initial counts on PostgreSQL, and
# its rollback guard refuses a week mixing a bonus and a regular record.
BONUS_RECORD_LABELS = (
    "apps.measurements.test_bonus_record_migrations",
    "apps.measurements.test_bonus_record",
)
BONUS_RECORD_REQUIRED = {
    (
        "apps.measurements.test_bonus_record_migrations."
        "BonusRecordRollbackPostgresTests.test_postgresql_forward_and_guarded_rollback"
    ),
}
# Migrations 0028/0029: donation identities linked to operational Global IDs;
# backfill forward, rerun and reverse, and serialized sibling enrollment.
IDENTITY_LINK_LABELS = ("apps.cultures.test_box_identity_link",)
IDENTITY_LINK_REQUIRED = {
    f"{IDENTITY_LINK_LABELS[0]}.{test}"
    for test in (
        "IdentityLinkMigrationTests."
        "test_forward_links_only_unique_matches_and_reverse_only_unlinks",
        "IdentityLinkConstraintTests.test_one_global_id_links_at_most_one_chain",
        "EnrollmentLinkPostgresTests."
        "test_concurrent_chains_for_one_physical_box_are_serialized",
    )
}
# Migration 0034: one Box row per institution, reused when the Box returns;
# rows kept forward and reverse, guarded reverse, serialized concurrent returns.
OWNERSHIP_REUSE_LABELS = (
    "apps.cultures.test_box_ownership_reuse",
    "apps.cultures.test_box_ownership_reuse_migrations",
)
OWNERSHIP_REUSE_REQUIRED = {
    f"{OWNERSHIP_REUSE_LABELS[0]}.ConcurrentReturnPostgresTests."
    "test_concurrent_returns_append_one_episode_on_the_former_row",
    f"{OWNERSHIP_REUSE_LABELS[1]}.EpisodeRowReuseMigrationTests."
    "test_forward_and_reverse_keep_every_existing_row",
    f"{OWNERSHIP_REUSE_LABELS[1]}.EpisodeRowReuseMigrationTests."
    "test_reverse_is_refused_once_a_row_is_reused",
}
# Migration 0036: transferred status; location constraint, guarded reverse,
# and the write guard over every writer under PostgreSQL row locks.
TRANSFERRED_LABELS = (
    "apps.cultures.test_box_transferred_migration",
    "apps.cultures.test_box_transferred_guard",
)
TRANSFERRED_REQUIRED = {
    f"{TRANSFERRED_LABELS[0]}.{test}"
    for test in (
        "BoxTransferredMigrationTests."
        "test_forward_writes_nothing_enforces_location_rule_and_guards_rollback",
        "BoxTransferredRollbackGuardPostgresTests."
        "test_guard_requires_an_atomic_read_committed_migration",
        "BoxTransferredRollbackGuardPostgresTests.test_constraint_is_a_validated_check",
    )
} | {
    f"{TRANSFERRED_LABELS[1]}.TransferredBoxWriteMatrixTests."
    "test_every_http_writer_refuses_with_one_code_and_writes_nothing",
    f"{TRANSFERRED_LABELS[1]}.ClosedEpisodeDefenseTests."
    "test_write_on_a_row_that_no_longer_holds_the_box_is_refused",
}
# Migration 0037: donation proposal steps, idempotent transition receipts,
# PostgreSQL row-lock concurrency, and guarded rollback.
DONATION_STEPS_LABELS = (
    "apps.cultures.test_box_donation_migrations.BoxDonationStepsMigrationTests",
    "apps.cultures.test_box_donation_migrations.BoxDonationStepsRollbackGuardPostgresTests",
    "apps.cultures.test_box_donation_steps",
    "apps.cultures.test_box_donation_postgres",
    "apps.cultures.test_donated_box_history",
)
DONATION_STEPS_REQUIRED = {
    (
        "apps.cultures.test_box_donation_migrations."
        "BoxDonationStepsMigrationTests."
        "test_forward_keeps_existing_rows_running_code_compatible_and_guards_reverse"
    ),
    (
        "apps.cultures.test_box_donation_migrations."
        "BoxDonationStepsRollbackGuardPostgresTests."
        "test_guard_requires_an_atomic_read_committed_migration"
    ),
    *(
        "apps.cultures.test_box_donation_steps.DonationAndInactiveRepairReadersTests."
        + method
        for method in (
            "test_repair_then_donation_and_cancel_across_readers",
            "test_not_received_return_is_not_an_inactive_repair_candidate",
        )
    ),
    *(
        f"apps.cultures.test_box_donation_postgres.BoxDonationPostgresTests.{method}"
        for method in (
            "test_concurrent_accept_and_cancel_have_one_winner_without_deadlock",
            "test_concurrent_accept_and_record_serialize_on_box_lock",
            "test_concurrent_handover_and_record_serialize_on_box_lock",
            "test_concurrent_handover_and_refuse_have_one_winner_without_deadlock",
            "test_concurrent_cancel_and_not_received_after_handover_return_once",
            "test_concurrent_idempotent_accept_commits_once",
        )
    ),
}
# Migrations cultures.0039 + taxonomy.0019: per-institution code namespaces;
# two-institution workflows, backfill/rollback guard, and PostgreSQL triggers/concurrency.
CODE_NAMESPACES_LABELS = (
    "apps.cultures.test_per_institution_code_namespaces",
    "apps.cultures.test_local_id_guard_search_path",
)
CODE_NAMESPACES_REQUIRED = {
    f"{CODE_NAMESPACES_LABELS[0]}.TwoInstitutionCodeNamespacesTests."
    "test_end_to_end_workflows_with_identical_aaa_and_bbb_codes",
    f"{CODE_NAMESPACES_LABELS[0]}.TwoInstitutionCodeNamespacesTests."
    "test_donated_box_keeps_former_local_code_reserved_at_departed_institution",
    f"{CODE_NAMESPACES_LABELS[0]}.TwoInstitutionCodeNamespacesTests."
    "test_species_code_generation_and_code_change_preview_ignore_other_institution",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_forward_backfills_preserves_zero_values_and_reverses_when_single_org",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_when_two_institutions_share_codes",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_for_shared_current_and_current_claim",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_for_shared_current_and_previous_claim",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_for_shared_current_and_alias_claim",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_for_shared_previous_and_previous_claim",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_for_shared_previous_and_alias_claim",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_refused_for_shared_alias_and_alias_claim",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_allows_several_claims_inside_one_institution",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_reverse_allows_distinct_claims_in_two_institutions",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_0037_donation_steps_survive_0039_forward_and_reverse",
    f"{CODE_NAMESPACES_LABELS[0]}.SharedBoxCodeDonationRepairHistorySearchTests."
    "test_donation_repair_history_and_search_touch_only_their_own_box",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_migrations_are_fully_atomic_without_concurrently",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesMigrationTests."
    "test_namespace_owner_map_uses_grouped_queries_without_per_namespace_scans",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_postgresql_constraints_indexes_and_trigger_search_path",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_concurrent_cross_org_same_code_succeeds_while_same_org_conflicts",
    *(
        f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests.{test}"
        for test in (
            "test_box_1902_apply_forward_reverse_forward_restores_complete_definition",
            "test_box_1902_apply_is_replaced_only_by_its_owner_role",
            "test_box_1902_apply_absent_is_left_absent_both_ways",
            "test_box_1902_apply_unexpected_source_is_refused_without_change",
            "test_cultures_0039_and_taxonomy_0019_reverse_restores_complete_catalog",
        )
    ),
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_taxonomy_0019_atomic_forward_failure_and_restart",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_taxonomy_0019_atomic_reverse_failure_and_restart",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_taxonomy_0019_locked_table_fails_quickly_forward_and_reverse",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_cultures_0039_atomic_forward_failure_and_restart",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_cultures_0039_atomic_reverse_failure_and_restart",
    f"{CODE_NAMESPACES_LABELS[0]}.PerInstitutionCodeNamespacesPostgresTests."
    "test_cultures_0039_locked_table_fails_quickly_forward_and_reverse",
    f"{CODE_NAMESPACES_LABELS[1]}.LocalIdGuardSearchPathTests."
    "test_guards_accept_valid_and_refuse_invalid_writes_under_restricted_search_path",
}
PLANNED_WEEKDAY_REQUIRED = {
    *PLANNED_WEEKDAY_LABELS[2:5],
    (
        "apps.cultures.test_planned_weekday_history_migrations."
        "BoxPlannedWeekdayHistoryMigrationTests."
        "test_backfills_once_keeps_boxes_and_reverses_only_without_dated_rows"
    ),
    (
        "apps.cultures.test_planned_weekday_history.PlannedWeekdayHistoryTests."
        "test_dst_change_dates_on_the_local_day"
    ),
    (
        f"{PLANNING_STATUS_LABELS[0]}.OverviewWeeklyPlanningTests."
        "test_misses_require_an_existing_active_box_on_the_planned_day"
    ),
    (
        f"{PLANNING_STATUS_LABELS[1]}.BulkPlannedWeekdayTests."
        "test_later_failure_rolls_back_earlier_box_and_audit"
    ),
    (
        f"{PLANNING_STATUS_LABELS[0]}.OverviewWeeklyPlanningTests."
        "test_dst_spring_forward_keeps_the_weekly_status_on_local_days"
    ),
    (
        f"{PLANNING_STATUS_LABELS[0]}.OverviewWeeklyPlanningTests."
        "test_dst_fall_back_attributes_ambiguous_hours_to_the_right_local_day"
    ),
    (
        f"{PLANNING_STATUS_LABELS[1]}.BulkPlannedWeekdayConcurrencyTests."
        "test_bulk_batch_and_single_patch_serialize_on_the_shared_box"
    ),
    (
        "apps.cultures.test_box_planned_weekday_migrations.BoxPlannedWeekdayMigrationTests."
        "test_applies_without_data_changes_enforces_range_and_reverses"
    ),
    (
        "apps.cultures.test_box_planned_weekday.PlannedWeekdayConstraintTests."
        "test_database_never_stores_a_fractional_weekday"
    ),
    *(
        f"{PLANNED_WEEKDAY_GUARD}.{method}"
        for method in (
            "test_guard_requires_an_atomic_read_committed_migration",
            "test_empty_guard_keeps_box_writers_out_until_the_rollback_ends",
            "test_busy_box_table_is_refused_at_once_without_any_downgrade",
        )
    ),
}
INACTIVE_REPAIR_LABEL = "apps.cultures.test_inactive_status_repairs_postgres"
INACTIVE_REPAIR_REQUIRED = {
    f"{INACTIVE_REPAIR_LABEL}.InactiveStatusRepairConcurrencyTests.{method}"
    for method in (
        "test_same_plan_submitted_concurrently_writes_one_receipt",
        "test_join_releases_the_next_movement_foreign_key_before_period_deletion",
    )
}
INACTIVE_ROUTE_LABEL = "apps.cultures.test_inactive_status_repair_api_postgres"
INACTIVE_ROUTE_REQUIRED = {
    f"{INACTIVE_ROUTE_LABEL}.InactiveStatusRepairRouteConcurrencyTests.{method}"
    for method in (
        "test_same_apply_submitted_twice_repairs_once",
        "test_apply_against_a_move_never_mixes_both_histories",
        "test_apply_against_a_record_after_the_new_end_serializes",
    )
}
INACTIVE_READER_LABEL = "apps.cultures.test_inactive_status_history"
INACTIVE_READER_REQUIRED = {
    f"{INACTIVE_READER_LABEL}.InactiveStatusReaderIntegrationTests.{method}"
    for method in (
        "test_terminal_cancel",
        "test_same_location_pair_ten_minutes_apart_with_later_departure",
        "test_different_location_pair_keeps_the_move_on_its_recorded_day",
        "test_inactive_qualification",
        "test_extended_stop_includes_the_last_tracked_day",
    )
}
# Box details edit: expected values compared under the Box row lock, and the
# entry date bounds serialized with measurement and movement writes on it.
BOX_DETAILS_LABELS = ("apps.cultures.test_box_details_postgres",)
BOX_DETAILS_REQUIRED = {
    *(
        f"{BOX_DETAILS_LABELS[0]}.BoxDetailsConcurrencyTests.{method}"
        for method in (
            "test_two_admins_with_the_same_expected_value_have_one_winner",
            "test_entry_date_edit_and_measurement_never_contradict_each_other",
        )
    ),
    f"{BOX_DETAILS_LABELS[0]}.BoxDetailsMovementRaceTests."
    "test_entry_date_edit_and_past_movement_never_contradict_each_other",
}
PRODCOPY_LABELS = (
    "apps.accounts.test_anonymize_prod_copy_postgres",
    "apps.accounts.test_anonymize_prod_copy_scan",
)
PRODCOPY_REQUIRED = (
    {
        f"{PRODCOPY_LABELS[0]}.AnonymizeProdCopyPostgresTests.{method}"
        for method in (
            "test_anonymizes_protected_groups_and_reenables_triggers",
            "test_keeps_scientific_data_and_ids_on_postgresql",
            "test_refuses_a_non_prodcopy_database",
            "test_is_idempotent_on_postgresql",
            "test_refuses_when_the_marker_file_is_missing",
            "test_refuses_on_a_marker_mismatch",
            "test_refuses_when_the_server_carries_no_marker",
            "test_refuses_a_marker_file_of_another_cluster",
            "test_retained_fake_shaped_values_are_caught_and_rolled_back",
        )
    }
    | {
        f"{PRODCOPY_LABELS[0]}.AnonymizeProdCopyProdSignsTests."
        "test_refuses_a_server_hosting_a_box1902_owned_database"
    }
    | {
        f"{PRODCOPY_LABELS[0]}.ProdCopyServerCommandPostgresTests.{method}"
        for method in (
            "test_init_is_refused_on_a_server_that_fails_the_local_proof",
            "test_a_matching_marker_cannot_authorize_a_server_that_fails_the_proof",
            "test_an_override_marker_file_cannot_authorize_the_server",
            "test_init_marks_a_proven_local_server_and_check_then_passes",
            "test_init_deletes_the_marker_file_on_any_failure_after_creating_it",
            "test_init_deletes_the_marker_file_when_interrupted",
        )
    }
    | {
        f"{PRODCOPY_LABELS[1]}.AnonymizeProdCopyScanTests.{method}"
        for method in (
            "test_seeded_values_are_found_nowhere_after_the_command",
            "test_a_second_run_changes_nothing_and_finds_nothing",
            "test_a_failure_in_the_middle_rolls_everything_back",
            "test_an_empty_database_is_anonymized_without_error",
        )
    }
)


def prepare_environment():
    # Keep the service identity for repeated checks, but never import settings
    # with inherited application configuration, credentials or opt-ins.
    from config.backend_postgres_ci import SERVICE_ENV

    for name in list(os.environ):
        if name not in SERVICE_ENV and name.upper().startswith(
            (
                "DJANGO_",
                "EMAIL_",
                "DEMO_",
                "POLYPBASE_",
                "IMINILIDE_",
                "BOX_SHARING_",
                "PUBLIC_BASE_URL",
            )
        ):
            del os.environ[name]
    os.environ.update(
        DJANGO_SETTINGS_MODULE=SETTINGS,
        PYTHON_DOTENV_DISABLED="1",
        POLYPBASE_TEST_POSTGRES="0",
        POLYPBASE_DEMO="0",
        EMAIL_DELIVERY_ENABLED="0",
    )
    sys.argv.append(
        "test"
    )  # Application settings distinguish test from production mode.


def write_evidence(directory, name, data):
    (directory / f"{name}.json").write_text(
        json.dumps(data, indent=2, default=str) + "\n", encoding="utf-8"
    )


@contextmanager
def database(service, suffix, *, owner="postgres", template=None):
    from django.db import connections

    name = service.prefix + suffix
    service.create_database(name, owner=owner, template=template)
    try:
        yield name
    finally:
        connections.close_all()
        service.drop_database(name)


def migrate_full_graph(service, name):
    from django.core.management import call_command
    from django.db import connection
    from django.db.migrations.executor import MigrationExecutor

    from apps.measurements import box_1902_sql as contract
    from config.migration_test_utils import historical_targets

    service.use_django_database(name, contract.RUNTIME)
    executor = MigrationExecutor(connection)
    executor.migrate(
        historical_targets(
            executor.loader,
            {"measurements"},
            [
                ("measurements", "0017_bucket_probe_last_measured_index"),
            ],
        )
    )
    connection.close()
    service.provision_box_roles(name)
    service.use_django_database(name, contract.MIGRATOR, role=contract.OWNER)
    call_command("migrate", interactive=False, verbosity=1)
    contract.attest(connection, allow_retired=False)
    service.use_django_database(name)


def rehearse_history(evidence_dir):
    from django.db import connection
    from django.db.migrations.executor import MigrationExecutor
    from django.db.migrations.recorder import MigrationRecorder

    from config.backend_postgres_ci import require
    from config.history_revision_ci_migrations import APPROVED, TARGETS
    from validate_history_revision_ci import M19, M20, MERGE

    def plan(executor, targets):
        return [
            ((migration.app_label, migration.name), backwards)
            for migration, backwards in executor.migration_plan(targets)
        ]

    def applied():
        return set(MigrationRecorder(connection).applied_migrations())

    executor = MigrationExecutor(connection)
    forward = plan(executor, TARGETS)
    require(
        len(forward) == len(APPROVED)
        and set(forward) == {(node, False) for node in APPROVED},
        "The historical rehearsal must apply exactly the approved closure, not later descendants.",
    )
    executor.migrate(TARGETS)
    require(applied() == APPROVED, "Unexpected initial historical migration state.")
    initial = installed_schema(connection, guarded=True)
    write_evidence(evidence_dir, "history-schema-initial", initial)

    executor = MigrationExecutor(connection)
    require(
        plan(executor, [M19]) == [(MERGE, True), (M20, True)],
        "History reversal must remove only the empty merge and the guard migration.",
    )
    merge = executor.loader.disk_migrations[MERGE]
    require(
        not merge.operations and not merge.run_before and not merge.replaces,
        "The history merge must remain empty and independent of later migrations.",
    )
    executor.migrate([M19])
    require(
        applied() == APPROVED - {MERGE, M20},
        "History reversal modified storage migrations.",
    )
    write_evidence(
        evidence_dir,
        "history-schema-reversed",
        installed_schema(connection, guarded=False),
    )

    executor = MigrationExecutor(connection)
    require(
        plan(executor, TARGETS) == [(M20, False), (MERGE, False)],
        "Unexpected history reapplication plan.",
    )
    executor.migrate(TARGETS)
    restored = installed_schema(connection, guarded=True)
    require(
        applied() == APPROVED and restored == initial,
        "History reapplication did not restore the catalogs.",
    )
    write_evidence(evidence_dir, "history-schema-restored", restored)


def test_suite(
    service, labels, *, template=None, suffix=None, required=(), allowed_skips=()
):
    from django.core.management import call_command

    service.test_template = template
    service.required_tests = set(required)
    service.allowed_skips = set(allowed_skips)
    print(f"\nPostgreSQL regression suite: {', '.join(labels)}", flush=True)
    if template is None:
        call_command("test", *labels, interactive=False, parallel=1, verbosity=2)
        return
    try:
        with database(service, suffix, template=template) as name:
            service.test_database = name
            service.use_django_database(name)
            call_command("test", *labels, interactive=False, parallel=1, verbosity=2)
    finally:
        service.test_template = None


def run(service, evidence_dir):
    import django
    from django.db import connections

    from config.history_revision_ci_coverage import REQUIRED_TEST_IDS

    with database(service, "bootstrap") as bootstrap:
        django.setup()
        try:
            # Rehearse the historical merge in isolation. Runtime tests below
            # use the current full schema, including every later migration.
            with database(service, "history_rehearsal") as name:
                service.use_django_database(name)
                rehearse_history(evidence_dir)
            service.create_runtime_role()
            with database(service, "full_template", owner="polypbase") as template:
                migrate_full_graph(service, template)
                write_evidence(
                    evidence_dir,
                    "historical-movements-schema",
                    schema_findings(connections["default"]),
                )
                connections.close_all()
                test_suite(
                    service,
                    SPECIES_LABELS,
                    template=template,
                    suffix="species",
                    required=SPECIES_REQUIRED,
                )
                test_suite(
                    service,
                    MOVEMENT_LABELS,
                    template=template,
                    suffix="movements",
                    required=MOVEMENT_INSERTION_REQUIRED,
                    allowed_skips=[SQLITE_ONLY],
                )
                test_suite(
                    service,
                    HISTORY_LABELS,
                    template=template,
                    suffix="revisions",
                    required=REQUIRED_TEST_IDS,
                )
                test_suite(
                    service,
                    (*PLANNED_WEEKDAY_LABELS, *PLANNING_STATUS_LABELS),
                    template=template,
                    suffix="planned_weekday",
                    required=PLANNED_WEEKDAY_REQUIRED,
                )
                test_suite(
                    service,
                    (
                        *BOX_DETAILS_LABELS,
                        INACTIVE_REPAIR_LABEL,
                        INACTIVE_ROUTE_LABEL,
                        INACTIVE_READER_LABEL,
                    ),
                    template=template,
                    suffix="box_details",
                    required=BOX_DETAILS_REQUIRED
                    | INACTIVE_REPAIR_REQUIRED
                    | INACTIVE_ROUTE_REQUIRED
                    | INACTIVE_READER_REQUIRED,
                )
                test_suite(
                    service,
                    PRODCOPY_LABELS,
                    template=template,
                    suffix="prodcopy",
                    required=PRODCOPY_REQUIRED,
                )
                test_suite(
                    service,
                    BONUS_RECORD_LABELS,
                    template=template,
                    suffix="bonus_record",
                    required=BONUS_RECORD_REQUIRED,
                )
                test_suite(
                    service,
                    IDENTITY_LINK_LABELS,
                    template=template,
                    suffix="identity_link",
                    required=IDENTITY_LINK_REQUIRED,
                )
                test_suite(
                    service,
                    OWNERSHIP_REUSE_LABELS,
                    template=template,
                    suffix="ownership_reuse",
                    required=OWNERSHIP_REUSE_REQUIRED,
                )
                test_suite(
                    service,
                    TRANSFERRED_LABELS,
                    template=template,
                    suffix="transferred",
                    required=TRANSFERRED_REQUIRED,
                )
                test_suite(
                    service,
                    DONATION_STEPS_LABELS,
                    template=template,
                    suffix="donation_steps",
                    required=DONATION_STEPS_REQUIRED,
                )
                test_suite(
                    service,
                    CODE_NAMESPACES_LABELS,
                    template=template,
                    suffix="code_namespaces",
                    required=CODE_NAMESPACES_REQUIRED,
                )
                test_suite(
                    service,
                    (
                        "apps.organizations.test_time_zone",
                        "apps.organizations.test_temperature_thresholds.InstitutionSettingsAPITests",
                        INSTITUTION_TIME_ZONE_CONCURRENCY,
                        "apps.organizations.test_institution_creation",
                        INSTITUTION_CREATION_CONCURRENCY,
                    ),
                    template=template,
                    suffix="institution_time_zone",
                    required=INSTITUTION_TIME_ZONE_REQUIRED,
                )
                test_suite(
                    service,
                    LOCATION_BLOCK_LABELS,
                    template=template,
                    suffix="location_blocks",
                    required=LOCATION_BLOCK_REQUIRED,
                )
                test_suite(
                    service,
                    DATA_HEALTH_LABELS,
                    template=template,
                    suffix="data_health",
                )
                test_suite(
                    service,
                    PROBE_ASSIGNMENT_LABELS,
                    template=template,
                    suffix="probe_assignments",
                )
                test_suite(
                    service,
                    ACCOUNTS_LABELS,
                    template=template,
                    suffix="accounts",
                    required=ACCOUNTS_REQUIRED,
                )
                test_suite(
                    service,
                    BOX_TEMPERATURE_LABELS,
                    template=template,
                    suffix="period_temperature",
                )
            service.drop_roles()
            service.use_django_database(bootstrap)
            test_suite(service, BOX_LABELS, required=BOX_REQUIRED)
        finally:
            connections.close_all()


def main():
    if len(sys.argv) != 1:
        raise SystemExit("This runner accepts no database overrides or test labels.")
    sys.path.insert(0, str(ROOT / "backend"))
    from config.backend_postgres_ci import Service, check_environment

    check_environment()  # Before importing Django or psycopg.
    prepare_environment()
    evidence_dir = Path(os.environ["RUNNER_TEMP"]) / "backend-postgres-evidence"
    evidence_dir.mkdir(exist_ok=False)
    os.environ["HR_CI_EVIDENCE_DIR"] = str(evidence_dir)
    os.environ["HISTORICAL_MOVEMENTS_EVIDENCE_DIR"] = str(evidence_dir)
    with Service() as service:
        run(service, evidence_dir)


if __name__ == "__main__":
    main()
