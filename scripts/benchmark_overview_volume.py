"""Synthetic PostgreSQL Overview sweep; see docs/reference/overview.md."""

import argparse
import cProfile
import gzip
import hashlib
import json
import os
import pstats
import re
import sys
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from time import perf_counter
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
FIRST = date(2022, 1, 3)
TODAY = date(2026, 12, 7)
RECENT = TODAY - timedelta(days=91)
MINUTE = timedelta(minutes=1)


def migrate_synthetic_database():
    from django.core.management import call_command
    from django.db import connection
    from django.db.migrations.executor import MigrationExecutor
    from django.db.migrations.recorder import MigrationRecorder

    from apps.measurements import box_1902_sql as contract
    from apps.cultures.management.commands.benchmark_overview import (
        SYNTHETIC_DATABASE_MARKER,
    )
    from config.migration_test_utils import historical_targets

    if MigrationRecorder(connection).has_table():
        executor = MigrationExecutor(connection)
        if executor.migration_plan(executor.loader.graph.leaf_nodes()):
            raise SystemExit("Use a fresh benchmark database for --seed.")
        return
    with connection.cursor() as cursor:
        cursor.execute("CREATE ROLE polypbase LOGIN NOINHERIT")
        cursor.execute("ALTER DATABASE subculture_qa OWNER TO polypbase")
        cursor.execute(
            f"COMMENT ON DATABASE subculture_qa IS '{SYNTHETIC_DATABASE_MARKER}'"
        )
    admin_config = connection.settings_dict.copy()
    try:
        connection.close()
        connection.settings_dict.update(USER=contract.RUNTIME)
        executor = MigrationExecutor(connection)
        executor.migrate(
            historical_targets(
                executor.loader,
                {"measurements"},
                [("measurements", "0017_bucket_probe_last_measured_index")],
            )
        )
        connection.close()
        connection.settings_dict.update(admin_config)
        with connection.cursor() as cursor:
            cursor.execute(contract.provision_sql())
        connection.close()
        connection.settings_dict.update(
            USER=contract.MIGRATOR,
            OPTIONS={**admin_config["OPTIONS"], "options": "-c role=box1902_owner"},
        )
        call_command("migrate", interactive=False, verbosity=0)
    finally:
        connection.close()
        connection.settings_dict.update(admin_config)


def seed():
    from django.contrib.auth import get_user_model
    from django.db import connection, transaction

    from apps.accounts.models import OrganizationMembership
    from apps.cultures.models import Box, BoxLocation, ThermalZone
    from apps.measurements.models import (
        BiologicalMeasurement,
        DailyTemperature,
        HistoricalTemperatureEvidence,
        HistoricalTemperatureReading,
        Probe,
        ProbeTemperatureBucket,
        TemperatureMeasurement,
    )
    from apps.organizations.models import Organization
    from apps.taxonomy.models import Species, Strain

    with transaction.atomic():
        if Organization.objects.exists():
            raise SystemExit("Seed requires an empty, migrated benchmark database.")
        org = Organization.objects.create(name="Synthetic Overview")
        user = get_user_model().objects.create_user(
            username="synthetic_overview",
            email="synthetic-overview@example.org",
        )
        OrganizationMembership.objects.create(
            organization=org,
            user=user,
            role=OrganizationMembership.Role.VIEWER,
        )
        species = Species.objects.create(
            scientific_name="Aurelia synthetic", genus_species_code="ASV"
        )
        strain = Strain.objects.create(organization=org, species=species, code="ASV-1")
        zones = ThermalZone.objects.bulk_create(
            [
                ThermalZone(
                    organization=org,
                    name=f"Synthetic zone {i}",
                    target_temperature_c=15 + i,
                )
                for i in range(5)
            ]
        )
        boxes = Box.objects.bulk_create(
            [
                Box(
                    organization=org,
                    strain=strain,
                    global_code=f"ASV-SYN-1.{i:03}",
                    box_number=f"{i:03}",
                    thermal_zone=zones[i % 5],
                    planned_weekday=i % 7 + 1,
                )
                for i in range(1, 101)
            ]
        )
        Box.objects.filter(organization=org).update(created_on=FIRST)
        BoxLocation.objects.bulk_create(
            [
                BoxLocation(
                    box=box,
                    thermal_zone=box.thermal_zone,
                    starts_at=datetime.combine(FIRST, datetime.min.time(), UTC),
                )
                for box in boxes
            ]
        )
        weeks = (TODAY - FIRST).days // 7 + 1
        days = [FIRST + timedelta(weeks=week) for week in range(weeks)]
        records = BiologicalMeasurement.objects.bulk_create(
            [
                BiologicalMeasurement(
                    box=box,
                    measured_on=day,
                    week_start=day,
                    polyp_count=(week + i) % 29,
                    ephyrae_count=i % 5,
                    salinity_psu=None if week % 3 == 0 else (i % 3) * 15,
                    user=user if day >= RECENT else None,
                )
                for week, day in enumerate(days)
                for i, box in enumerate(boxes)
            ],
            batch_size=1000,
        )
        # The synthetic rows below meet the confirmed-association rules by construction.
        historical = HistoricalTemperatureReading._base_manager.bulk_create(
            [
                HistoricalTemperatureReading(
                    biological_measurement=record,
                    iso_year=record.week_start.isocalendar().year,
                    iso_week=record.week_start.isocalendar().week,
                    temperature_c=str(
                        15 + (record.box_id + (record.measured_on.year - 2022)) % 5
                    ),
                )
                for record in records
                if record.measured_on < RECENT and record.measured_on.day != 1
            ],
            batch_size=1000,
        )
        HistoricalTemperatureEvidence._base_manager.bulk_create(
            [
                HistoricalTemperatureEvidence(
                    reading=reading,
                    source_file="synthetic.xlsx",
                    source_sha256="0" * 64,
                    sheet=f"{reading.iso_year}-W{reading.iso_week:02}",
                    temperature_cell="C3",
                    source_value=reading.temperature_c,
                    source_box=reading.biological_measurement.box.global_code,
                    polyp_cell="D3",
                    polyp_value=str(reading.biological_measurement.polyp_count),
                    ephyrae_cell="D4",
                    ephyrae_value=str(reading.biological_measurement.ephyrae_count),
                    week_cell="D2",
                    week_value=str(reading.iso_week),
                    source_iso_year=reading.iso_year,
                    source_iso_week=reading.iso_week,
                )
                for reading in historical
            ],
            batch_size=1000,
        )
        for i, zone in enumerate(zones):
            probe = Probe.objects.create(
                organization=org, thermal_zone=zone, code=f"synthetic-{i}"
            )
            start = datetime.combine(RECENT, datetime.min.time(), UTC)
            raw_start = datetime.combine(
                TODAY - timedelta(days=13), datetime.min.time(), UTC
            )
            end = datetime.combine(TODAY + timedelta(days=1), datetime.min.time(), UTC)
            value = 15 + i
            # Use server-side generate_series to seed the collector's steady-state
            # volume without burning the benchmark setup time on Python inserts.
            with connection.cursor() as cursor:
                cursor.execute(
                    f"""
                    INSERT INTO {TemperatureMeasurement._meta.db_table}
                        (probe_id, measured_at, temperature_c, source, raw_data, imported_at)
                    SELECT %s, stamp, %s, 'synthetic', '{{}}', stamp
                    FROM generate_series(%s, %s, interval '1 minute') AS stamp
                """,
                    [probe.pk, value, raw_start, end - MINUTE],
                )
                cursor.execute(
                    f"""
                    INSERT INTO {ProbeTemperatureBucket._meta.db_table}
                        (probe_id, period_start, period_minutes, last_measured_at,
                         last_temperature_c, min_temperature_c, average_temperature_c,
                         max_temperature_c, measurement_count, temperature_sum_c, created_at)
                    SELECT %s, stamp, 15, stamp + interval '14 minutes', %s, %s, %s, %s,
                           15, %s, stamp
                    FROM generate_series(%s, %s, interval '15 minutes') AS stamp
                """,
                    [
                        probe.pk,
                        value,
                        value,
                        value,
                        value,
                        value * 15,
                        start,
                        raw_start - 15 * MINUTE,
                    ],
                )
            DailyTemperature.objects.bulk_create(
                [
                    DailyTemperature(
                        thermal_zone=zone,
                        date=RECENT + timedelta(days=day),
                        average_temperature_c=value,
                        min_temperature_c=value,
                        max_temperature_c=value,
                        measurement_count=1440,
                        computed_from_probes=True,
                    )
                    for day in range((TODAY - RECENT).days + 1)
                ]
            )
    with connection.cursor() as cursor:
        cursor.execute("ANALYZE")
    print(f"Seeded {len(boxes)} boxes and {len(records)} records.")


def sweep(args):
    from django.contrib.auth import get_user_model
    from django.db import connection
    from rest_framework.test import APIRequestFactory, force_authenticate

    from apps.cultures.api_views import OverviewActiveBoxesAPIView
    from apps.organizations.models import Organization

    user = get_user_model().objects.get(username="synthetic_overview")
    org = Organization.objects.get(name="Synthetic Overview")
    factory = APIRequestFactory()
    view = OverviewActiveBoxesAPIView.as_view()
    params = {"months": args.months, "temperature_format": "shared"}
    if not args.windowed:
        params["history"] = "full"
    if args.chart_projection:
        params["projection"] = "charts"
    if args.planning_only:
        params["planning_only"] = "1"

    def measure():
        queries = []

        def timed(execute, sql, params, many, context):
            start = perf_counter()
            try:
                return execute(sql, params, many, context)
            finally:
                queries.append((perf_counter() - start, sql, params))

        request = factory.get(
            "/api/overview/active-boxes/", params, HTTP_X_ORGANIZATION_ID=str(org.pk)
        )
        force_authenticate(request, user=user)
        # Exercise the institution-specific reconstruction path with synthetic evidence.
        with (
            patch("apps.cultures.api_views.timezone.localdate", return_value=TODAY),
            patch(
                "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
                org.pk,
            ),
            patch.dict(
                "apps.cultures.historical_location_transitions.SOURCES",
                {"synthetic.xlsx": (None, "0" * 64)},
            ),
        ):
            start = perf_counter()
            with connection.execute_wrapper(timed):
                response = view(request)
                dispatched = perf_counter()
                response.render()
            end = perf_counter()
        if response.status_code != 200:
            raise SystemExit(f"Overview returned HTTP {response.status_code}.")
        if args.max_queries is not None and len(queries) > args.max_queries:
            raise SystemExit(
                f"Overview used {len(queries)} queries; budget is {args.max_queries}."
            )
        sql_time = sum(duration for duration, _, _ in queries)
        raw = response.content
        # Stable across revisions, regardless of key order in the JSON renderer.
        payload = json.loads(raw)
        digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True).encode()
        ).hexdigest()
        shared = payload.pop("temperatures_by_zone", None)
        for box in payload["results"]:
            box.pop("tracked_in_app", None)
            box.pop("current_polyp_state", None)
            if shared is not None:
                zone = box["thermal_zone"]
                box["temperatures"] = shared.get(str(zone["id"]), []) if zone else []
        chart_digest = hashlib.sha256(
            json.dumps(payload, sort_keys=True).encode()
        ).hexdigest()
        print(
            json.dumps(
                {
                    "total_ms": round(1000 * (end - start), 1),
                    "queries": len(queries),
                    "sql_ms": round(1000 * sql_time, 1),
                    "dispatch_non_sql_ms": round(
                        1000 * (dispatched - start - sql_time), 1
                    ),
                    "json_render_ms": round(1000 * (end - dispatched), 1),
                    "raw_bytes": len(raw),
                    "gzip_bytes": len(gzip.compress(raw, compresslevel=6)),
                    "digest": digest,
                    "chart_digest": chart_digest,
                }
            )
        )
        return queries

    for _ in range(args.runs):
        queries = measure()
    if args.profile:
        profiler = cProfile.Profile()
        profiler.runcall(measure)
        pstats.Stats(profiler).strip_dirs().sort_stats("cumulative").print_stats(40)
    if args.explain:
        with connection.cursor() as cursor:
            for duration, sql, params in sorted(queries, key=lambda query: -query[0])[
                :3
            ]:
                cursor.execute("EXPLAIN (ANALYZE, BUFFERS) " + sql, params)
                print(f"Slow query ({duration * 1000:.1f} ms):")
                print("\n".join(row[0] for row in cursor))


def progressive_sweep(args):
    from django.contrib.auth import get_user_model
    from django.db import connection
    from rest_framework.test import APIRequestFactory, force_authenticate

    from apps.cultures.api_views import OverviewActiveBoxesAPIView
    from apps.organizations.models import Organization

    user = get_user_model().objects.get(username="synthetic_overview")
    org = Organization.objects.get(name="Synthetic Overview")
    factory = APIRequestFactory()
    view = OverviewActiveBoxesAPIView.as_view()
    batch_size = OverviewActiveBoxesAPIView.chart_batch_size

    def execute(params):
        query_times = []

        def timed(execute_query, sql, query_params, many, context):
            started = perf_counter()
            try:
                return execute_query(sql, query_params, many, context)
            finally:
                query_times.append(perf_counter() - started)

        request = factory.get(
            "/api/overview/active-boxes/",
            params,
            HTTP_X_ORGANIZATION_ID=str(org.pk),
        )
        force_authenticate(request, user=user)
        with (
            patch("apps.cultures.api_views.timezone.localdate", return_value=TODAY),
            patch(
                "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
                org.pk,
            ),
            patch.dict(
                "apps.cultures.historical_location_transitions.SOURCES",
                {"synthetic.xlsx": (None, "0" * 64)},
            ),
        ):
            started = perf_counter()
            with connection.execute_wrapper(timed):
                response = view(request)
                response.render()
            elapsed = perf_counter() - started
        if response.status_code != 200:
            raise SystemExit(f"Overview returned HTTP {response.status_code}.")
        if args.max_queries is not None and len(query_times) > args.max_queries:
            raise SystemExit(
                f"Overview request used {len(query_times)} queries; "
                f"budget is {args.max_queries}."
            )
        raw = response.content
        return {
            "payload": json.loads(raw),
            "total_ms": elapsed * 1000,
            "queries": len(query_times),
            "sql_ms": sum(query_times) * 1000,
            "raw_bytes": len(raw),
            "gzip_bytes": len(gzip.compress(raw, compresslevel=6)),
        }

    def field_differences(single, progressive):
        differences = {}

        def record(path, left, right):
            summary_path = re.sub(r"\[(?:id|date|zone)=[^]]+\]", "[*]", path)
            difference = differences.setdefault(
                summary_path, {"count": 0, "examples": []}
            )
            difference["count"] += 1
            if len(difference["examples"]) < 2:
                difference["examples"].append(
                    {"path": path, "single": left, "merged": right}
                )

        def walk(left, right, path):
            if isinstance(left, dict) and isinstance(right, dict):
                for key in sorted(left.keys() | right.keys()):
                    child_path = f"{path}.{key}"
                    if key not in right:
                        record(child_path, "present", "missing")
                    elif key not in left:
                        record(child_path, "missing", "present")
                    else:
                        walk(left[key], right[key], child_path)
                return
            if isinstance(left, list) and isinstance(right, list):
                if all(
                    isinstance(item, dict) and "id" in item for item in left + right
                ):
                    key = "id"
                elif all(
                    isinstance(item, dict) and "date" in item for item in left + right
                ):
                    key = "date"
                else:
                    key = None
                if key:
                    left_by_key = {item[key]: item for item in left}
                    right_by_key = {item[key]: item for item in right}
                    for value in sorted(left_by_key.keys() | right_by_key.keys()):
                        item_path = f"{path}[{key}={value}]"
                        if value not in right_by_key:
                            record(item_path, "present", "missing")
                        elif value not in left_by_key:
                            record(item_path, "missing", "present")
                        else:
                            walk(left_by_key[value], right_by_key[value], item_path)
                    return
                if len(left) != len(right):
                    record(f"{path}.length", len(left), len(right))
                for index, (left_item, right_item) in enumerate(zip(left, right)):
                    walk(left_item, right_item, f"{path}[{index}]")
                return
            if left != right:
                record(path, left, right)

        walk(single, progressive, "$")
        return [{"field": path, **differences[path]} for path in sorted(differences)]

    def chart_digest(payload):
        result = json.loads(json.dumps(payload))
        shared = result.pop("temperatures_by_zone", None)
        result.pop("planning", None)
        planning_fields = (
            "weekly_status",
            "recorded_current_week",
            "missed_weeks",
        )
        for box in result["results"]:
            box.pop("tracked_in_app", None)
            box.pop("current_polyp_state", None)
            for field in planning_fields:
                box.pop(field, None)
            if shared is not None:
                zone = box["thermal_zone"]
                box["temperatures"] = shared.get(str(zone["id"]), []) if zone else []
        result["results"].sort(key=lambda box: box["id"])
        return hashlib.sha256(json.dumps(result, sort_keys=True).encode()).hexdigest()

    base_params = {"months": args.months, "temperature_format": "shared"}
    if not args.windowed:
        base_params["history"] = "full"
    single = {
        **base_params,
        "temperature_format": "shared_chart",
        "projection": "charts",
    }
    planning = {
        "months": args.months,
        "planning_only": "1",
        "projection": "page",
    }
    if not args.windowed:
        planning["history"] = "full"

    for _ in range(args.runs):
        baseline = execute(single)
        page = execute(planning)
        page_payload = page["payload"]
        ids = [box["id"] for box in page_payload["results"]]
        visible_ids = ids[: args.visible_boxes]
        batch_ids = [visible_ids]
        remaining_ids = ids[len(visible_ids) :]
        batch_ids.extend(
            remaining_ids[offset : offset + batch_size]
            for offset in range(0, len(remaining_ids), batch_size)
        )
        batches = []
        temperature_series = {}
        planning_boxes = {box["id"]: box for box in page["payload"]["results"]}
        for box_ids in batch_ids:
            batch_zone_ids = {
                planning_boxes[box_id]["thermal_zone"]["id"]
                for box_id in box_ids
                if planning_boxes[box_id]["thermal_zone"] is not None
            }
            known_zone_ids = sorted(batch_zone_ids & temperature_series.keys())
            batch_params = {
                **base_params,
                "projection": "charts",
                "chart_batch": "1",
                "reference_date": page_payload["history_end_date"],
                "box_ids": ",".join(str(box_id) for box_id in box_ids),
                "known_zone_ids": ",".join(str(zone_id) for zone_id in known_zone_ids),
            }
            result = execute(batch_params)
            if any(
                result["payload"][bound] != page_payload[bound]
                for bound in ("history_start_date", "history_end_date")
            ):
                raise SystemExit("Chart batch history bounds differ from planning.")
            temperature_series.update(result["payload"]["temperatures_by_zone"])
            batches.append(result)

        chart_by_id = {
            box["id"]: box for batch in batches for box in batch["payload"]["results"]
        }
        assembled = {
            "months": page_payload["months"],
            "history_start_date": page_payload["history_start_date"],
            "history_end_date": page_payload["history_end_date"],
            "complete_history": page_payload["complete_history"],
            "temperatures_by_zone": temperature_series,
            "results": [],
        }
        identity_fields = (
            "id",
            "global_code",
            "species_id",
            "species_name",
            "strain_code",
            "planned_weekday",
            "thermal_zone",
        )
        for planning_box in page_payload["results"]:
            identity = {field: planning_box[field] for field in identity_fields}
            assembled["results"].append({**identity, **chart_by_id[planning_box["id"]]})
        progressive_chart_digest = chart_digest(assembled)
        baseline_chart_digest = chart_digest(baseline["payload"])
        digest_match = baseline_chart_digest == progressive_chart_digest
        timings = [page, *batches]
        total_ms = sum(request["total_ms"] for request in timings)
        first_batch = batches[0] if batches else None
        print(
            json.dumps(
                {
                    "single_request_ms": round(baseline["total_ms"], 1),
                    "first_render_response_ms": round(page["total_ms"], 1),
                    "first_visible_batch_with_temperature_ms": (
                        round(first_batch["total_ms"], 1) if first_batch else None
                    ),
                    "time_to_first_visible_batch_with_temperature_ms": round(
                        page["total_ms"]
                        + (first_batch["total_ms"] if first_batch else 0),
                        1,
                    ),
                    "all_batch_server_ms": round(
                        sum(batch["total_ms"] for batch in batches), 1
                    ),
                    "total_progressive_server_ms": round(total_ms, 1),
                    "server_time_ratio": round(total_ms / baseline["total_ms"], 3),
                    "progressive_request_count": len(timings),
                    "comparison_single_request_count": 1,
                    "batch_count": len(batches),
                    "visible_box_count": len(visible_ids),
                    "query_count_total": sum(request["queries"] for request in timings),
                    "comparison_single_queries": baseline["queries"],
                    "planning_queries": page["queries"],
                    "batch_queries": [batch["queries"] for batch in batches],
                    "chart_digest_match": digest_match,
                    "baseline_chart_digest": baseline_chart_digest,
                    "progressive_chart_digest": progressive_chart_digest,
                    "response_field_differences": (
                        field_differences(baseline["payload"], assembled)
                        if not digest_match
                        else []
                    ),
                }
            )
        )
        if not digest_match:
            raise SystemExit(
                "Progressive chart inputs differ from the single response."
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkout", type=Path, default=ROOT)
    parser.add_argument(
        "--seed",
        action="store_true",
        help="Migrate and seed the empty synthetic database",
    )
    parser.add_argument("--runs", type=int, default=3, choices=range(1, 11))
    parser.add_argument("--max-queries", type=int)
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--explain", action="store_true")
    parser.add_argument("--windowed", action="store_true")
    parser.add_argument("--planning-only", action="store_true")
    parser.add_argument("--chart-projection", action="store_true")
    parser.add_argument(
        "--progressive",
        action="store_true",
        help="Measure planning first, then chart batches and compare parity.",
    )
    parser.add_argument(
        "--visible-boxes",
        type=int,
        default=4,
        help="Model the number of initially visible cards (default: 4).",
    )
    parser.add_argument("--months", type=int, default=3, choices=range(1, 13))
    args = parser.parse_args()
    if args.progressive and args.planning_only:
        parser.error("--progressive cannot be combined with --planning-only")
    if not 1 <= args.visible_boxes <= 25:
        parser.error("--visible-boxes must be between 1 and 25")

    if any(key.upper().startswith("PG") for key in os.environ):
        raise SystemExit(
            "Unset inherited libpq settings before running the synthetic sweep."
        )
    os.environ.update(
        PYTHON_DOTENV_DISABLED="1",
        POLYPBASE_TEST_POSTGRES="1",
        DJANGO_DEBUG="1",
        DJANGO_SETTINGS_MODULE="config.test_settings",
    )
    sys.path.insert(0, str(args.checkout.resolve() / "backend"))
    import django
    from django.db import connection
    from django.test.utils import override_settings

    django.setup()
    # Do not even connect unless the disposable cluster's pid file identifies
    # the fixed QA port. Then verify the server's actual directory before writes.
    data_dir = ROOT / ".venv" / "overview-pg"
    pid_file = data_dir / "postmaster.pid"
    if (
        not pid_file.is_file()
        or pid_file.read_text().splitlines()[3] != "55439"
        or connection.settings_dict["HOST"] != "127.0.0.1"
        or str(connection.settings_dict["PORT"]) != "55439"
        or connection.settings_dict["NAME"] != "subculture_qa"
    ):
        raise SystemExit(
            "Start the isolated Overview cluster first; see the benchmark guide."
        )
    with override_settings(DEBUG=False):
        with connection.cursor() as cursor:
            cursor.execute("SHOW data_directory")
            if Path(cursor.fetchone()[0]).resolve() != data_dir.resolve():
                raise SystemExit("Refusing to benchmark a different database cluster.")
        if args.seed:
            migrate_synthetic_database()
            seed()
        if args.progressive:
            progressive_sweep(args)
        else:
            sweep(args)


if __name__ == "__main__":
    main()
