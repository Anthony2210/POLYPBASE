"""Measure the rendered Overview response without exporting its contents."""

import argparse
import gzip
import hashlib
import json
import logging
import os
import re
from time import perf_counter

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import DEFAULT_DB_ALIAS, connections, transaction
from django.test import override_settings
from django.urls import resolve, reverse
from rest_framework.test import APIRequestFactory, force_authenticate

from apps.accounts.prodcopy_server import (
    prove_local_server,
    refuse_production_signs,
    require_local_prodcopy_server,
    server_facts,
)
from apps.cultures.api_views import OverviewActiveBoxesAPIView


LOCAL_ADDRESSES = {"localhost": "127.0.0.1", "127.0.0.1": "127.0.0.1", "::1": "::1"}
LOCAL_ERROR = "The benchmark requires a direct, local PostgreSQL connection."
TARGET_ERROR = (
    "Refusing the database: use only the explicitly marked synthetic Overview "
    "benchmark database or the marked local *_prodcopy database."
)
PRODCOPY_ERROR = (
    "Refusing the database: the *_prodcopy target is not the marked local "
    "anonymized copy."
)
SYNTHETIC_DATABASE_NAME = "subculture_qa"
SYNTHETIC_DATABASE_MARKER = "polypbase-overview-benchmark:v1"
ACCESS_ERROR = "The selected user and organization could not be authorized."
BENCHMARK_ERROR = "The Overview benchmark could not complete safely."


class _BenchmarkRefusal(Exception):
    """A fixed message safe to show to the operator."""


def _positive_id(value):
    if not re.fullmatch(r"[0-9]{1,19}", str(value)):
        raise argparse.ArgumentTypeError("expected a positive numeric ID")
    number = int(value)
    if not 0 < number <= 2**63 - 1:
        raise argparse.ArgumentTypeError("expected a positive numeric ID")
    return number


def _local_address(db):
    config = db.settings_dict
    address = LOCAL_ADDRESSES.get(config["HOST"])
    if (
        db.vendor != "postgresql"
        or not address
        or set(connections) != {DEFAULT_DB_ALIAS}
        or settings.DATABASE_ROUTERS
        or db.connection is not None
        or db.in_atomic_block
        or not config["AUTOCOMMIT"]
        or config["OPTIONS"].get("pool")
        or "PGHOSTADDR" in os.environ
        or "PGSERVICE" in os.environ
    ):
        raise _BenchmarkRefusal(LOCAL_ERROR)

    params = db.get_connection_params()
    if (
        params.get("host") != config["HOST"]
        or "service" in params
        or "hostaddr" in params
        or not re.fullmatch(r"[\w.-]+", params.get("dbname") or "")
    ):
        raise _BenchmarkRefusal(LOCAL_ERROR)
    return address


def _require_allowed_target(cursor):
    """Allow only this PR's marked fixture or the established marked prod-copy."""
    cursor.execute(
        "SELECT current_database(), shobj_description(oid, 'pg_database') "
        "FROM pg_database WHERE datname = current_database()"
    )
    target = cursor.fetchone()
    if (
        target is not None
        and target[0] == SYNTHETIC_DATABASE_NAME
        and target[1] == SYNTHETIC_DATABASE_MARKER
    ):
        return

    if target is not None and target[0].endswith("_prodcopy"):
        try:
            # Reuse PR #90's fixed marker-file, server-comment and system-id proof.
            require_local_prodcopy_server()
        except Exception:
            raise _BenchmarkRefusal(PRODCOPY_ERROR) from None
        return

    raise _BenchmarkRefusal(TARGET_ERROR)


def _measure(db, user_id, organization_id, chart_projection, request_params=None):
    user = get_user_model()._default_manager.filter(pk=user_id, is_active=True).first()
    if user is None:
        raise _BenchmarkRefusal(ACCESS_ERROR)

    path = reverse("api_overview_active_boxes")
    view = resolve(path).func
    params = {"months": 3, "history": "full", "temperature_format": "shared"}
    if chart_projection:
        params["projection"] = "charts"
    params.update(request_params or {})
    request = APIRequestFactory().get(
        path,
        params,
        HTTP_ACCEPT="application/json",
        HTTP_X_ORGANIZATION_ID=str(organization_id),
    )
    # DRF still runs the view's permissions and organization lookup. No login,
    # client session, or middleware participates in this in-process request.
    force_authenticate(request, user=user)

    queries = 0
    sql_seconds = 0.0

    def count_query(execute, sql, params, many, context):
        nonlocal queries, sql_seconds
        queries += 1
        start = perf_counter()
        try:
            return execute(sql, params, many, context)
        finally:
            sql_seconds += perf_counter() - start

    with db.execute_wrapper(count_query):
        start = perf_counter()
        response = view(request)
        dispatched = perf_counter()
        if response.status_code in (401, 403):
            raise _BenchmarkRefusal(ACCESS_ERROR)
        if response.status_code != 200:
            raise _BenchmarkRefusal(BENCHMARK_ERROR)
        response.render()
        rendered = perf_counter()

    raw = response.content
    start_gzip = perf_counter()
    gzip_bytes = len(gzip.compress(raw, compresslevel=6, mtime=0))
    gzip_ms = (perf_counter() - start_gzip) * 1000
    return {
        "total_ms": (rendered - start) * 1000,
        "sql_ms": sql_seconds * 1000,
        "dispatch_ms": (dispatched - start) * 1000,
        "render_ms": (rendered - dispatched) * 1000,
        "gzip_ms": gzip_ms,
        "queries": queries,
        "raw_bytes": len(raw),
        "gzip_bytes": gzip_bytes,
        "payload": json.loads(raw),
    }


def _format_measurement(result):
    return (
        f"total_ms={result['total_ms']:.3f} sql_ms={result['sql_ms']:.3f} "
        f"dispatch_ms={result['dispatch_ms']:.3f} "
        f"render_ms={result['render_ms']:.3f} "
        f"gzip_ms={result['gzip_ms']:.3f} queries={result['queries']} "
        f"raw_bytes={result['raw_bytes']} gzip_bytes={result['gzip_bytes']}"
    )


def _chart_digest(payload):
    normalized = json.loads(json.dumps(payload))
    shared = normalized.pop("temperatures_by_zone", None)
    normalized.pop("planning", None)
    for box in normalized["results"]:
        for field in (
            "tracked_in_app",
            "current_polyp_state",
            "weekly_status",
            "recorded_current_week",
            "missed_weeks",
        ):
            box.pop(field, None)
        if shared is not None:
            if "temperature_periods" not in box:
                zone = box["thermal_zone"]
                box["temperatures"] = shared.get(str(zone["id"]), []) if zone else []
                continue
            daily = {}
            for period in box["temperature_periods"]:
                zone_id = period["zone_id"]
                for point in shared[str(zone_id)]:
                    if period["start"] <= point["date"] <= period["end"]:
                        daily[point["date"], zone_id] = {
                            **point,
                            "zone_id": zone_id,
                            "zone_name": period["zone_name"],
                        }
            box["temperatures"] = [daily[key] for key in sorted(daily)]
    normalized["results"].sort(key=lambda box: box["id"])
    return hashlib.sha256(json.dumps(normalized, sort_keys=True).encode()).hexdigest()


def _measure_progressive(db, user_id, organization_id, visible_boxes):
    page = _measure(
        db,
        user_id,
        organization_id,
        False,
        {"planning_only": "1", "projection": "page"},
    )
    page_payload = page["payload"]
    single = _measure(
        db,
        user_id,
        organization_id,
        True,
        {
            "temperature_format": "shared_chart",
            "reference_date": page_payload["history_end_date"],
        },
    )
    page_boxes = {box["id"]: box for box in page_payload["results"]}
    ordered_ids = list(page_boxes)
    visible_ids = ordered_ids[:visible_boxes]
    batch_ids = [visible_ids] if visible_ids else []
    remaining = ordered_ids[len(visible_ids) :]
    batch_size = OverviewActiveBoxesAPIView.chart_batch_size
    batch_ids.extend(
        remaining[offset : offset + batch_size]
        for offset in range(0, len(remaining), batch_size)
    )

    known_series = {}
    batches = []
    for ids in batch_ids:
        known_zone_ids = list(known_series)[
            -OverviewActiveBoxesAPIView.chart_known_zone_limit :
        ]
        batch = _measure(
            db,
            user_id,
            organization_id,
            False,
            {
                "projection": "charts",
                "chart_batch": "1",
                "reference_date": page_payload["history_end_date"],
                "box_ids": ",".join(str(box_id) for box_id in ids),
                "known_zone_ids": ",".join(str(zone_id) for zone_id in known_zone_ids),
            },
        )
        if any(
            batch["payload"][bound] != page_payload[bound]
            for bound in ("history_start_date", "history_end_date")
        ):
            raise _BenchmarkRefusal(BENCHMARK_ERROR)
        known_series.update(batch["payload"]["temperatures_by_zone"])
        batches.append(batch)

    charts_by_id = {
        box["id"]: box for batch in batches for box in batch["payload"]["results"]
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
    assembled = {
        "months": page_payload["months"],
        "history_start_date": page_payload["history_start_date"],
        "history_end_date": page_payload["history_end_date"],
        "complete_history": page_payload["complete_history"],
        "temperatures_by_zone": known_series,
        "results": [
            {
                **{field: page_boxes[box_id][field] for field in identity_fields},
                **charts_by_id[box_id],
            }
            for box_id in ordered_ids
        ],
    }
    baseline_digest = _chart_digest(single["payload"])
    progressive_digest = _chart_digest(assembled)
    if baseline_digest != progressive_digest:
        raise _BenchmarkRefusal(BENCHMARK_ERROR)

    measured = [page, *batches]
    first_batch = batches[0] if batches else None
    total_ms = sum(request["total_ms"] for request in measured)
    return json.dumps(
        {
            "single_request_ms": round(single["total_ms"], 3),
            "first_render_response_ms": round(page["total_ms"], 3),
            "first_visible_batch_with_temperature_ms": (
                round(first_batch["total_ms"], 3) if first_batch else None
            ),
            "time_to_first_visible_batch_with_temperature_ms": round(
                page["total_ms"] + (first_batch["total_ms"] if first_batch else 0),
                3,
            ),
            "all_batch_server_ms": round(
                sum(batch["total_ms"] for batch in batches), 3
            ),
            "total_progressive_server_ms": round(total_ms, 3),
            "server_time_ratio": round(total_ms / single["total_ms"], 3),
            "progressive_request_count": len(measured),
            "comparison_single_request_count": 1,
            "batch_count": len(batches),
            "visible_box_count": len(visible_ids),
            "query_count_total": sum(request["queries"] for request in measured),
            "comparison_single_queries": single["queries"],
            "planning_queries": page["queries"],
            "batch_queries": [batch["queries"] for batch in batches],
            "chart_digest_match": True,
        },
        sort_keys=True,
    )


def _run_local(
    db,
    address,
    user_id,
    organization_id,
    chart_projection,
    progressive=False,
    visible_boxes=4,
):
    config = db.settings_dict
    options = config["OPTIONS"]
    # Pin localhost to a numeric loopback address without depending on DNS.
    config["OPTIONS"] = {**options, "hostaddr": address}
    force_debug_cursor = db.force_debug_cursor
    db.force_debug_cursor = False
    try:
        with transaction.atomic(using=db.alias, durable=True):
            with db.cursor() as cursor:
                cursor.execute("SET TRANSACTION READ ONLY")
                try:
                    refuse_production_signs(cursor)
                    facts = server_facts(cursor)
                    prove_local_server(facts)
                    _require_allowed_target(cursor)
                except _BenchmarkRefusal:
                    raise
                except Exception:
                    raise _BenchmarkRefusal(LOCAL_ERROR) from None
            if progressive:
                result = _measure_progressive(
                    db, user_id, organization_id, visible_boxes
                )
            else:
                result = _format_measurement(
                    _measure(db, user_id, organization_id, chart_projection)
                )
            transaction.set_rollback(True, using=db.alias)
        return result
    finally:
        try:
            db.close()
        finally:
            config["OPTIONS"] = options
            db.force_debug_cursor = force_debug_cursor


class Command(BaseCommand):
    help = "Report timings, query count, and response sizes for a local Overview GET."
    requires_system_checks = []

    def add_arguments(self, parser):
        parser.add_argument("--user-id", required=True, type=_positive_id)
        parser.add_argument("--organization-id", required=True, type=_positive_id)
        parser.add_argument(
            "--chart-projection",
            action="store_true",
            help="Use the Overview page's chart projection.",
        )
        parser.add_argument(
            "--progressive",
            action="store_true",
            help="Measure planning, visible-first chart batches, and parity.",
        )
        parser.add_argument(
            "--visible-boxes",
            type=int,
            default=4,
            help="Model initially visible boxes (default: 4).",
        )

    def handle(self, *args, **options):
        visible_boxes = options["visible_boxes"]
        if not 1 <= visible_boxes <= OverviewActiveBoxesAPIView.chart_batch_size:
            raise CommandError(
                "--visible-boxes must be between 1 and the chart batch size."
            )
        previous_logging_level = logging.root.manager.disable
        logging.disable(max(previous_logging_level, logging.CRITICAL))
        try:
            with override_settings(DEBUG=False):
                user_id = _positive_id(options["user_id"])
                organization_id = _positive_id(options["organization_id"])
                db = connections[DEFAULT_DB_ALIAS]
                result = _run_local(
                    db,
                    _local_address(db),
                    user_id,
                    organization_id,
                    options["chart_projection"],
                    options["progressive"],
                    visible_boxes,
                )
        except _BenchmarkRefusal as error:
            raise CommandError(str(error)) from None
        except argparse.ArgumentTypeError as error:
            raise CommandError(str(error)) from None
        except Exception:
            # Driver and application exceptions can contain SQL or row values.
            raise CommandError(BENCHMARK_ERROR) from None
        finally:
            logging.disable(previous_logging_level)
        self.stdout.write(result)
