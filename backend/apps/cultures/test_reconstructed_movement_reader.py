"""Parity, immutability, scoping and query-budget tests for stored transitions.

Runs on SQLite and in the PostgreSQL CI suite. Verifies that every reader
produces identical answers before and after ``import_reconstructed_movements``,
uses ``ReconstructedMovementImport`` as the sole per-institution switch, keeps
stored rows authoritative after post-import source mutations, preserves 0 °C
and strict institution scope (including donated and merged boxes), writes
nothing, and keeps query counts fixed as boxes scale.
"""

from datetime import UTC, date, datetime
from unittest.mock import patch
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import HistoricalTemperatureReading
from apps.organizations.models import Organization

from . import historical_location_transitions as projection
from .box_ownership import append_ownership_episode, enroll_origin_box
from .effective_history import EventKind
from .effective_history_sources import load_box_source_history
from .effective_temperature_sources import preview_box_temperature
from .history_preview_service import preview_box_history
from .models import (
    Box,
    BoxGlobalIdentity,
    BoxLineage,
    BoxLocation,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
    ThermalZone,
)
from .reconstructed_movement_reader import (
    has_reconstructed_movement_import,
    read_reconstructed_movements,
    read_reconstructed_movements_by_box,
    read_zone_history_rows,
)
from .reconstructed_movement_test_fixtures import ImportFixtures, paris

WRITE_PREFIXES = (
    "INSERT",
    "UPDATE",
    "DELETE",
    "CREATE",
    "ALTER",
    "DROP",
    "TRUNCATE",
)
PREVIEW_START = datetime(2026, 2, 1, tzinfo=UTC)
PREVIEW_END = datetime(2026, 4, 1, tzinfo=UTC)
REF_DATE = date(2026, 3, 20)


@override_settings(SECURE_SSL_REDIRECT=False)
class ReconstructedMovementReaderTests(ImportFixtures, TestCase):
    def setUp(self):
        super().setUp()
        self.other_admin = get_user_model().objects.create_user(
            username="synthetic_other_admin",
            email="synthetic_other_admin@example.invalid",
        )
        OrganizationMembership.objects.create(
            organization=self.other,
            user=self.other_admin,
            role=OrganizationMembership.Role.ADMIN,
        )
        self.api = APIClient()
        self.api.force_authenticate(self.admin)

    def _headers(self, organization=None):
        return {"HTTP_X_ORGANIZATION_ID": str((organization or self.org).pk)}

    def _client_for(self, user):
        client = APIClient()
        client.force_authenticate(user)
        return client

    def _build_full_matrix(self):
        """Create boxes covering all 4 statuses, 0 °C, empty, donated and merged."""
        zero_zone = self.mapping_zone(0, number=150)

        # 1. established with location_periods representation
        established_paired = self.box
        self.observe_pair(established_paired)
        self.period_pair(established_paired)
        Box.objects.filter(pk=established_paired.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 2. established without representation (adds location history + setpoint switch)
        established_unpaired = self.make_box(2)
        self.observe_pair(established_unpaired)
        BoxLocation.objects.create(
            box=established_unpaired,
            thermal_zone=self.zone15,
            starts_at=paris(1),
        )
        Box.objects.filter(pk=established_unpaired.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )

        # 3. established with 0 °C destination setpoint (real scientific zero)
        zero_box = self.make_box(3)
        self.observe_pair(zero_box, "0")
        BoxLocation.objects.create(
            box=zero_box,
            thermal_zone=self.zone15,
            starts_at=paris(1),
        )
        Box.objects.filter(pk=zero_box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )

        # 4. already_represented (BoxMovement)
        represented = self.make_box(4)
        self.observe_pair(represented)
        self.movement(represented)
        Box.objects.filter(pk=represented.pk).update(status=Box.Status.ACTIVE)

        # 5. already_represented (HistoricalBoxMovement)
        legacy_represented = self.make_box(5)
        self.observe_pair(legacy_represented)
        legacy_origin, legacy_destination = self.period_pair(legacy_represented)
        HistoricalBoxMovement.objects.create(
            box=legacy_represented,
            iso_year=2026,
            iso_week=7,
            from_thermal_zone=self.zone15,
            to_thermal_zone=self.zone10,
            origin_location_id=legacy_origin,
            destination_location_id=legacy_destination,
            candidate_key="a" * 64,
            plan_fingerprint="b" * 64,
        )
        Box.objects.filter(pk=legacy_represented.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 6. environment_only (unmapped temperature "7")
        env_only = self.make_box(6)
        self.observe_pair(env_only, "7")
        Box.objects.filter(pk=env_only.pk).update(status=Box.Status.ACTIVE)

        # 7. review (conflicting extra period)
        review_box = self.make_box(7)
        self.observe_pair(review_box)
        self.period_pair(review_box)
        BoxLocation.objects.create(
            box=review_box,
            thermal_zone=self.zone15,
            starts_at=paris(18),
            ends_at=paris(20),
        )
        Box.objects.filter(pk=review_box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone10
        )

        # 8. box without any transition
        empty_box = self.make_box(8)
        BoxLocation.objects.create(
            box=empty_box, thermal_zone=self.zone15, starts_at=paris(1)
        )
        Box.objects.filter(pk=empty_box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )

        # 9. merged box (excluded from projection and stored reads)
        merged_box = self.make_box(9)
        self.observe_pair(merged_box)
        Box.objects.filter(pk=merged_box.pk).update(
            merged_into=established_unpaired, status=Box.Status.INACTIVE
        )

        # 10. donated box: sender in self.org (transferred) -> recipient in self.other
        identity = BoxGlobalIdentity.objects.create()
        donated_sender = self.make_box(10)
        Box.objects.filter(pk=donated_sender.pk).update(
            global_identity=identity, status=Box.Status.ACTIVE, thermal_zone=self.zone15
        )
        donated_sender.refresh_from_db()
        self.observe_pair(donated_sender)
        BoxLocation.objects.create(
            box=donated_sender,
            thermal_zone=self.zone15,
            starts_at=paris(1),
            ends_at=datetime(2026, 3, 1, tzinfo=UTC),
        )
        other_strain = self.make_strain(self.other, number=2)
        other_zone = ThermalZone.objects.create(
            organization=self.other, name="Other 15", target_temperature_c=15
        )
        donated_receiver = self.make_box(10, strain=other_strain)
        Box.objects.filter(pk=donated_receiver.pk).update(
            global_identity=identity, status=Box.Status.ACTIVE, thermal_zone=other_zone
        )
        donated_receiver.refresh_from_db()
        BoxLocation.objects.create(
            box=donated_receiver,
            thermal_zone=other_zone,
            starts_at=datetime(2026, 3, 1, tzinfo=UTC),
        )
        self.observe_pair(donated_receiver)
        origin_episode = enroll_origin_box(organization=self.org, box=donated_sender)
        append_ownership_episode(
            identity=origin_episode.identity,
            organization=self.other,
            local_box=donated_receiver,
            handoff_at=datetime(2026, 3, 1, tzinfo=UTC),
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        Box.objects.filter(pk=donated_sender.pk).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        donated_sender.refresh_from_db()

        # Connect family lineage for family chart tests.
        for child in (
            established_unpaired,
            zero_box,
            represented,
            env_only,
            review_box,
            empty_box,
        ):
            BoxLineage.objects.create(parent_box=established_paired, child_box=child)

        return {
            "zero_zone": zero_zone,
            "other_zone": other_zone,
            "established_paired": established_paired,
            "established_unpaired": established_unpaired,
            "zero_box": zero_box,
            "represented": represented,
            "legacy_represented": legacy_represented,
            "env_only": env_only,
            "review_box": review_box,
            "empty_box": empty_box,
            "merged_box": merged_box,
            "donated_sender": donated_sender,
            "donated_receiver": donated_receiver,
        }

    def _snapshot_every_reader(self, fixture):
        """Capture outputs from every reader of reconstructed transitions."""
        local_boxes = (
            fixture["established_paired"],
            fixture["established_unpaired"],
            fixture["zero_box"],
            fixture["represented"],
            fixture["legacy_represented"],
            fixture["env_only"],
            fixture["review_box"],
            fixture["empty_box"],
            fixture["donated_sender"],
        )
        family_ids = [
            fixture[key].pk
            for key in (
                "established_paired",
                "established_unpaired",
                "zero_box",
                "represented",
                "env_only",
                "review_box",
                "empty_box",
            )
        ]

        # Ensure readers write nothing.
        writes = []

        def guard(execute, sql, params, many, context):
            if sql.lstrip().upper().startswith(WRITE_PREFIXES):
                writes.append(sql)
            return execute(sql, params, many, context)

        with (
            connection.execute_wrapper(guard),
            patch("apps.cultures.api_views.institution_today", return_value=REF_DATE),
            patch("apps.cultures.api_views.timezone.localdate", return_value=REF_DATE),
            patch(
                "apps.cultures.temperature_setpoints.timezone.localdate",
                return_value=REF_DATE,
            ),
        ):
            box_histories = {}
            setpoints = {}
            source_histories = {}
            temp_previews = {}
            history_previews = {}
            for box in local_boxes:
                res = self.api.get(
                    reverse("api_box_history", args=[box.pk]), **self._headers()
                )
                self.assertEqual(res.status_code, 200, box.global_code)
                box_histories[box.pk] = res.json()

                sp = self.api.get(
                    reverse("api_box_temperature_setpoints", args=[box.pk]),
                    **self._headers(),
                )
                self.assertEqual(sp.status_code, 200, box.global_code)
                setpoints[box.pk] = sp.json()

                source_histories[box.pk] = load_box_source_history(
                    organization_id=self.org.pk, box_id=box.pk
                )
                temp_previews[box.pk] = preview_box_temperature(
                    organization_id=self.org.pk,
                    box_id=box.pk,
                    start=PREVIEW_START,
                    end=PREVIEW_END,
                )
                history_previews[box.pk] = preview_box_history(
                    actor=self.admin,
                    organization_id=self.org.pk,
                    box_id=box.pk,
                    start=PREVIEW_START,
                    end=PREVIEW_END,
                )

            # Merged box returns 404 on history and empty on shared reader.
            self.assertEqual(
                self.api.get(
                    reverse("api_box_history", args=[fixture["merged_box"].pk]),
                    **self._headers(),
                ).status_code,
                404,
            )
            merged_reader = read_reconstructed_movements(
                organization_id=self.org.pk, box_ids=[fixture["merged_box"].pk]
            )

            # Zone history & summary across 15 °C, 10 °C, and 0 °C zones.
            zone_histories = {}
            zone_summaries = {}
            for zone in (self.zone15, self.zone10, fixture["zero_zone"]):
                for direction in (None, "arrival", "departure"):
                    params = {"direction": direction} if direction else {}
                    zh = self.api.get(
                        reverse("api_thermal_zone_history", args=[zone.pk]),
                        params,
                        **self._headers(),
                    )
                    self.assertEqual(zh.status_code, 200)
                    zone_histories[(zone.pk, direction)] = zh.json()
                zs = self.api.get(
                    reverse("api_thermal_zone_history_summary", args=[zone.pk]),
                    **self._headers(),
                )
                self.assertEqual(zs.status_code, 200)
                zone_summaries[zone.pk] = zs.json()

            # Overview: default, history=full, and chart_batch.
            overview_default = self.api.get(
                reverse("api_overview_active_boxes"), **self._headers()
            )
            self.assertEqual(overview_default.status_code, 200)
            overview_full = self.api.get(
                reverse("api_overview_active_boxes"),
                {"history": "full"},
                **self._headers(),
            )
            self.assertEqual(overview_full.status_code, 200)
            overview_batch = self.api.get(
                reverse("api_overview_active_boxes"),
                {
                    "chart_batch": "1",
                    "projection": "charts",
                    "temperature_format": "shared",
                    "history": "full",
                    "box_ids": ",".join(str(pk) for pk in family_ids),
                    "reference_date": REF_DATE.isoformat(),
                },
                **self._headers(),
            )
            self.assertEqual(overview_batch.status_code, 200)

            # Family charts.
            family_res = self.api.get(
                reverse(
                    "api_box_lineage_charts",
                    args=[fixture["established_paired"].pk],
                ),
                {"box_ids": ",".join(str(pk) for pk in family_ids)},
                **self._headers(),
            )
            self.assertEqual(family_res.status_code, 200)

            # Receiving institution (not imported) for the donated box.
            other_client = self._client_for(self.other_admin)
            other_headers = self._headers(self.other)
            donated_receiver_history = other_client.get(
                reverse("api_box_history", args=[fixture["donated_receiver"].pk]),
                **other_headers,
            )
            self.assertEqual(donated_receiver_history.status_code, 200)
            donated_receiver_slices = other_client.get(
                reverse(
                    "api_donated_box_history", args=[fixture["donated_receiver"].pk]
                ),
                **other_headers,
            )
            self.assertEqual(donated_receiver_slices.status_code, 200)
            other_overview = other_client.get(
                reverse("api_overview_active_boxes"),
                {"history": "full"},
                **other_headers,
            )
            self.assertEqual(other_overview.status_code, 200)

        self.assertEqual(writes, [], f"Readers issued write statements: {writes}")
        return {
            "box_histories": box_histories,
            "setpoints": setpoints,
            "source_histories": source_histories,
            "temp_previews": temp_previews,
            "history_previews": history_previews,
            "merged_reader": merged_reader,
            "zone_histories": zone_histories,
            "zone_summaries": zone_summaries,
            "overview_default": overview_default.json(),
            "overview_full": overview_full.json(),
            "overview_batch": overview_batch.json(),
            "family_charts": family_res.json(),
            "donated_receiver_history": donated_receiver_history.json(),
            "donated_receiver_slices": donated_receiver_slices.json(),
            "other_overview": other_overview.json(),
        }

    def test_every_reader_matches_projection_before_and_after_import(self):
        fixture = self._build_full_matrix()

        # Verify test matrix actually covers all 4 statuses, 0 °C, empty, donated, merged.
        before = self._snapshot_every_reader(fixture)
        statuses = {
            t["status"]
            for payload in before["box_histories"].values()
            for t in payload["historical_transitions"]
        }
        self.assertEqual(
            statuses,
            {"established", "already_represented", "environment_only", "review"},
        )
        zero_transitions = before["box_histories"][fixture["zero_box"].pk][
            "historical_transitions"
        ]
        self.assertEqual(len(zero_transitions), 1)
        self.assertEqual(zero_transitions[0]["to_environment_c"], "0")
        self.assertEqual(
            zero_transitions[0]["to_thermal_zone"]["id"], fixture["zero_zone"].pk
        )
        self.assertEqual(
            before["box_histories"][fixture["empty_box"].pk]["historical_transitions"],
            [],
        )
        self.assertEqual(before["merged_reader"], [])
        self.assertEqual(
            len(
                before["box_histories"][fixture["donated_sender"].pk][
                    "historical_transitions"
                ]
            ),
            1,
        )
        # Donated receiver in self.other never gets self.org's reconstructed transitions.
        self.assertEqual(
            before["donated_receiver_history"]["historical_transitions"], []
        )

        # Import only self.org; self.other remains without a receipt.
        self.apply(self.command())
        self.assertTrue(has_reconstructed_movement_import(organization_id=self.org.pk))
        self.assertFalse(
            has_reconstructed_movement_import(organization_id=self.other.pk)
        )

        # After import, self.org reads ONLY from stored rows (never the projection).
        real_projection = projection.project_historical_transitions

        def forbid_org_projection(*, organization_id, **kwargs):
            if organization_id == self.org.pk:
                raise AssertionError("Live projection ran for imported institution")
            return real_projection(organization_id=organization_id, **kwargs)

        with patch.object(
            projection,
            "project_historical_transitions",
            side_effect=forbid_org_projection,
        ):
            after = self._snapshot_every_reader(fixture)

        self.assertEqual(after["box_histories"], before["box_histories"])
        self.assertEqual(after["setpoints"], before["setpoints"])
        self.assertEqual(after["source_histories"], before["source_histories"])
        self.assertEqual(after["temp_previews"], before["temp_previews"])
        self.assertEqual(after["history_previews"], before["history_previews"])
        self.assertEqual(after["merged_reader"], [])
        self.assertEqual(after["zone_histories"], before["zone_histories"])
        self.assertEqual(after["zone_summaries"], before["zone_summaries"])
        self.assertEqual(after["overview_default"], before["overview_default"])
        self.assertEqual(after["overview_full"], before["overview_full"])
        self.assertEqual(after["overview_batch"], before["overview_batch"])
        self.assertEqual(after["family_charts"], before["family_charts"])
        self.assertEqual(
            after["donated_receiver_history"], before["donated_receiver_history"]
        )
        self.assertEqual(
            after["donated_receiver_slices"], before["donated_receiver_slices"]
        )
        self.assertEqual(after["other_overview"], before["other_overview"])

    def test_post_import_source_reading_changes_do_not_change_any_reader(self):
        fixture = self._build_full_matrix()
        self.apply(self.command())
        baseline = self._snapshot_every_reader(fixture)

        # Apply PostgreSQL-valid source changes after import:
        # 1. Invalidate week 8's reading on established_unpaired (confirmed -> pending_review)
        # 2. Add a brand-new temperature change on empty_box (should NOT create a movement)
        # 3. Break the 10 °C setpoint mapping on zone10 (should NOT change stored zones)
        HistoricalTemperatureReading._base_manager.filter(
            biological_measurement__box=fixture["established_unpaired"], iso_week=8
        ).update(association_status="pending_review")
        self.observe_pair(fixture["empty_box"])
        ThermalZone.objects.filter(pk=self.zone10.pk).update(target_temperature_c=12)

        after_reading_edits = self._snapshot_every_reader(fixture)
        for box_id, before_payload in baseline["box_histories"].items():
            after_payload = after_reading_edits["box_histories"][box_id]
            self.assertEqual(
                after_payload["historical_transitions"],
                before_payload["historical_transitions"],
                box_id,
            )
            self.assertEqual(after_payload["events"], before_payload["events"], box_id)
            if box_id not in (
                fixture["empty_box"].pk,
                fixture["established_unpaired"].pk,
            ):
                self.assertEqual(after_payload, before_payload, box_id)
        self.assertEqual(
            after_reading_edits["zone_histories"], baseline["zone_histories"]
        )
        self.assertEqual(
            after_reading_edits["zone_summaries"], baseline["zone_summaries"]
        )
        # Invalidating week 8 on established_unpaired still keeps the stored
        # switch to zone10 in setpoints; zero_box keeps its exact setpoint payload.
        self.assertIn(
            self.zone10.pk,
            {
                point["zone_id"]
                for point in after_reading_edits["setpoints"][
                    fixture["established_unpaired"].pk
                ]["results"]
            },
        )
        self.assertEqual(
            after_reading_edits["setpoints"][fixture["zero_box"].pk],
            baseline["setpoints"][fixture["zero_box"].pk],
        )
        # Overview & family charts keep identical historical_transitions everywhere,
        # and identical setpoints for boxes whose own confirmed readings and zone
        # setpoint were untouched.
        for key in (
            "overview_default",
            "overview_full",
            "overview_batch",
            "family_charts",
        ):
            by_id_before = {row["id"]: row for row in baseline[key]["results"]}
            by_id_after = {
                row["id"]: row for row in after_reading_edits[key]["results"]
            }
            for box_id in by_id_before:
                self.assertEqual(
                    by_id_after[box_id]["historical_transitions"],
                    by_id_before[box_id]["historical_transitions"],
                    (key, box_id),
                )
                if "temperature_setpoints" in by_id_before[box_id]:
                    if box_id == fixture["empty_box"].pk:
                        # Newly added readings displace their own weeks' fill,
                        # but never invent a switch into zone10.
                        self.assertEqual(
                            {
                                point["zone_id"]
                                for point in by_id_after[box_id][
                                    "temperature_setpoints"
                                ]
                            },
                            {self.zone15.pk},
                            (key, box_id),
                        )
                    elif box_id == fixture["zero_box"].pk:
                        self.assertEqual(
                            by_id_after[box_id]["temperature_setpoints"],
                            by_id_before[box_id]["temperature_setpoints"],
                            (key, box_id),
                        )
        # Effective history keeps the exact same RECONSTRUCTED_MOVEMENT events.
        for box_id in (
            fixture["established_unpaired"].pk,
            fixture["zero_box"].pk,
            fixture["empty_box"].pk,
        ):
            before_recon = [
                event
                for event in baseline["source_histories"][box_id].events
                if event.kind == EventKind.RECONSTRUCTED_MOVEMENT
            ]
            after_recon = [
                event
                for event in after_reading_edits["source_histories"][box_id].events
                if event.kind == EventKind.RECONSTRUCTED_MOVEMENT
            ]
            self.assertEqual(after_recon, before_recon, box_id)

        # Even unconfirming every source reading on zero_box keeps its stored
        # 0 °C setpoint switch active.
        HistoricalTemperatureReading._base_manager.filter(
            biological_measurement__box=fixture["zero_box"]
        ).update(association_status="pending_review")
        with patch(
            "apps.cultures.temperature_setpoints.timezone.localdate",
            return_value=REF_DATE,
        ):
            sp_after_unconfirm = self.api.get(
                reverse("api_box_temperature_setpoints", args=[fixture["zero_box"].pk]),
                **self._headers(),
            ).json()["results"]
        self.assertIn(
            fixture["zero_zone"].pk,
            {point["zone_id"] for point in sp_after_unconfirm},
        )
        self.assertIn(
            "0.0",
            {
                point["temperature_c"]
                for point in sp_after_unconfirm
                if point["zone_id"] == fixture["zero_zone"].pk
            },
        )

    def test_post_import_merge_excludes_retired_box(self):
        self.observe_pair(self.box)
        target = self.make_box(2)
        self.apply(self.command())
        self.assertEqual(
            len(
                read_reconstructed_movements(
                    organization_id=self.org.pk, box_ids=[self.box.pk]
                )
            ),
            1,
        )
        Box.objects.filter(pk=self.box.pk).update(merged_into=target)
        self.assertEqual(
            read_reconstructed_movements(
                organization_id=self.org.pk, box_ids=[self.box.pk]
            ),
            [],
        )
        self.assertEqual(read_zone_history_rows(zone=self.zone15), [])

    def test_receipt_is_the_only_switch_and_never_mixes_sources(self):
        self.observe_pair(self.box)
        projected = read_reconstructed_movements(organization_id=self.org.pk)
        self.assertEqual(len(projected), 1)
        self.assertFalse(has_reconstructed_movement_import(organization_id=self.org.pk))

        # A stored row without an import receipt is ignored: the receipt is the switch.
        ReconstructedBoxMovement.from_projection(self.org.pk, projected[0]).save()
        with patch.object(
            projection,
            "project_historical_transitions",
            wraps=projection.project_historical_transitions,
        ) as spy:
            self.assertEqual(
                read_reconstructed_movements(organization_id=self.org.pk), projected
            )
            self.assertEqual(spy.call_count, 1)

        # Clean up the unreceipted row, then run the real import.
        ReconstructedBoxMovement.objects.all().delete()
        self.apply(self.command())
        self.assertTrue(has_reconstructed_movement_import(organization_id=self.org.pk))

        with patch.object(
            projection,
            "project_historical_transitions",
            side_effect=AssertionError("projection must not run once imported"),
        ):
            stored = read_reconstructed_movements(organization_id=self.org.pk)
        self.assertEqual(stored, projected)

    def test_two_institutions_with_only_one_imported_never_mix(self):
        # Create a second institution that has a synthetic receipt of its own, while
        # self.org stays unimported, then verify both sides independently.
        other_imported = Organization.objects.create(
            pk=903, name="Synthetic imported lab"
        )
        other_strain = self.make_strain(other_imported, number=3)
        other_box = self.make_box(1, strain=other_strain)
        self.observe_pair(self.box)
        ReconstructedMovementImport.objects.create(
            organization=other_imported,
            policy=projection.POLICY,
            fingerprint="c" * 64,
            counts={},
            actor=self.admin,
        )
        with patch.object(
            projection,
            "project_historical_transitions",
            wraps=projection.project_historical_transitions,
        ) as spy:
            result = read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk, other_imported.pk],
                boxes=[self.box, other_box],
            )
        self.assertEqual(set(result), {self.box.pk})
        # Projection ran only for self.org (no receipt), never for other_imported.
        self.assertEqual(
            [call.kwargs["organization_id"] for call in spy.call_args_list],
            [self.org.pk],
        )

    def test_empty_import_receipt_switches_off_live_projection(self):
        self.apply(self.command())
        self.observe_pair(self.box)
        with patch.object(
            projection,
            "project_historical_transitions",
            side_effect=AssertionError("projection must not run once imported"),
        ):
            self.assertEqual(
                read_reconstructed_movements(organization_id=self.org.pk), []
            )
            self.assertEqual(read_zone_history_rows(zone=self.zone15), [])

    def test_batch_reader_scopes_each_institution_and_uses_fixed_queries(self):
        self.observe_pair(self.box)
        other_box = self.make_box(1, strain=self.make_strain(self.other, number=2))
        self.observe_pair(other_box)
        merged = self.make_box(9)
        self.observe_pair(merged)
        merged.merged_into = self.box
        merged.save(update_fields=["merged_into"])

        before = read_reconstructed_movements_by_box(
            organization_ids=[self.org.pk, self.other.pk],
            boxes=[self.box, other_box, merged],
        )
        self.assertEqual(set(before), {self.box.pk})

        self.apply(self.command())
        self.assertFalse(
            ReconstructedMovementImport.objects.filter(organization=self.other).exists()
        )
        with self.assertNumQueries(2):
            after = read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk, self.other.pk],
                boxes=[self.box, other_box, merged],
            )
        self.assertEqual(after, before)

        more = [self.make_box(number) for number in range(10, 20)]
        with self.assertNumQueries(2):
            scaled = read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk, self.other.pk],
                boxes=[self.box, other_box, *more],
            )
        self.assertEqual(scaled, before)

        # A corrupted cross-institution zone pointer on a stored row is never disclosed.
        foreign_zone = ThermalZone.objects.create(
            organization=self.other, name="Synthetic secret zone"
        )
        ReconstructedBoxMovement.objects.filter(box=self.box).update(
            to_thermal_zone=foreign_zone
        )
        self.assertEqual(read_reconstructed_movements(organization_id=self.org.pk), [])
        self.assertEqual(
            read_reconstructed_movements_by_box(
                organization_ids=[self.org.pk], boxes=[self.box]
            ),
            {},
        )
        with self.assertNumQueries(0):
            self.assertEqual(
                read_reconstructed_movements(organization_id=self.org.pk, box_ids=[]),
                [],
            )
            self.assertEqual(
                read_reconstructed_movements_by_box(
                    organization_ids=[self.org.pk], boxes=[]
                ),
                {},
            )

    def test_reader_query_budgets_drop_after_import_and_stay_fixed_at_scale(self):
        """Measure before vs after import across readers and growing box counts."""

        def add_active_box(number):
            box = self.make_box(number)
            self.observe_pair(box)
            BoxLocation.objects.create(
                box=box, thermal_zone=self.zone15, starts_at=paris(1)
            )
            Box.objects.filter(pk=box.pk).update(
                status=Box.Status.ACTIVE, thermal_zone=self.zone15
            )
            box.refresh_from_db()
            return box

        root = add_active_box(10)
        child_1 = add_active_box(11)
        BoxLineage.objects.create(parent_box=root, child_box=child_1)

        def measure(family_boxes):
            with (
                patch(
                    "apps.cultures.api_views.institution_today",
                    return_value=REF_DATE,
                ),
                patch(
                    "apps.cultures.api_views.timezone.localdate",
                    return_value=REF_DATE,
                ),
                patch(
                    "apps.cultures.temperature_setpoints.timezone.localdate",
                    return_value=REF_DATE,
                ),
            ):
                # Warm up preferences outside the budget.
                self.api.get(reverse("api_overview_active_boxes"), **self._headers())
                counts = {}
                for label, url, params in (
                    ("box_history", reverse("api_box_history", args=[root.pk]), {}),
                    (
                        "setpoints",
                        reverse("api_box_temperature_setpoints", args=[root.pk]),
                        {},
                    ),
                    (
                        "zone_history",
                        reverse("api_thermal_zone_history", args=[self.zone15.pk]),
                        {},
                    ),
                    (
                        "zone_summary",
                        reverse(
                            "api_thermal_zone_history_summary", args=[self.zone15.pk]
                        ),
                        {},
                    ),
                    (
                        "overview_full",
                        reverse("api_overview_active_boxes"),
                        {"history": "full"},
                    ),
                    (
                        "family_charts",
                        reverse("api_box_lineage_charts", args=[root.pk]),
                        {"box_ids": ",".join(str(box.pk) for box in family_boxes)},
                    ),
                ):
                    with CaptureQueriesContext(connection) as ctx:
                        response = self.api.get(url, params, **self._headers())
                    self.assertEqual(response.status_code, 200, label)
                    counts[label] = len(ctx.captured_queries)
                return counts

        small_family = [root, child_1]
        before_small = measure(small_family)

        # Import and re-measure on the exact same small dataset: every reader
        # uses fewer queries once backed by stored rows instead of the 7-query projection.
        self.apply(self.command())
        after_small = measure(small_family)
        for label in before_small:
            self.assertLess(
                after_small[label],
                before_small[label],
                f"{label}: expected fewer queries after import "
                f"(before={before_small[label]}, after={after_small[label]})",
            )

        # Add 8 more active boxes with stored transitions and re-measure:
        # every reader keeps the exact same query count (no N+1 per box).
        extra = [add_active_box(number) for number in range(20, 28)]
        for child in extra:
            BoxLineage.objects.create(parent_box=root, child_box=child)
        # Materialize stored rows for the added boxes via a fresh import on the
        # updated dataset (replace receipt to simulate a larger imported org).
        ReconstructedBoxMovement.objects.all().delete()
        ReconstructedMovementImport.objects.all().delete()
        self.apply(self.command())

        after_large = measure([root, child_1, *extra])
        self.assertEqual(after_large, after_small)
