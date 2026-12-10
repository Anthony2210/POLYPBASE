"""Measure the rendered Overview response without exporting its contents."""

import argparse
import gzip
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


def _measure(db, user_id, organization_id, chart_projection):
    user = get_user_model()._default_manager.filter(pk=user_id, is_active=True).first()
    if user is None:
        raise _BenchmarkRefusal(ACCESS_ERROR)

    path = reverse("api_overview_active_boxes")
    view = resolve(path).func
    params = {"months": 3, "history": "full", "temperature_format": "shared"}
    if chart_projection:
        params["projection"] = "charts"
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
    return (
        f"total_ms={(rendered - start) * 1000:.3f} sql_ms={sql_seconds * 1000:.3f} "
        f"dispatch_ms={(dispatched - start) * 1000:.3f} "
        f"render_ms={(rendered - dispatched) * 1000:.3f} "
        f"gzip_ms={gzip_ms:.3f} queries={queries} "
        f"raw_bytes={len(raw)} gzip_bytes={gzip_bytes}"
    )


def _run_local(db, address, user_id, organization_id, chart_projection):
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
            result = _measure(db, user_id, organization_id, chart_projection)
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

    def handle(self, *args, **options):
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
