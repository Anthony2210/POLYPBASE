"""Exercise the local benchmark without opening any database connection."""

import gzip
from io import StringIO
import logging
import os
from unittest.mock import MagicMock, patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import SimpleTestCase, override_settings
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response

from apps.cultures.api_views import OverviewActiveBoxesAPIView
from apps.cultures.management.commands import benchmark_overview as benchmark


class BenchmarkOverviewTests(SimpleTestCase):
    databases = frozenset()

    def setUp(self):
        self.out = StringIO()
        self.db = MagicMock(vendor="postgresql", alias="default", connection=None)
        self.db.in_atomic_block = False
        self.db.force_debug_cursor = True
        self.db.settings_dict = {"HOST": "localhost", "AUTOCOMMIT": True, "OPTIONS": {}}
        self.db.get_connection_params.return_value = {
            "host": "localhost",
            "dbname": "synthetic",
        }
        self.enterContext(patch.object(benchmark, "connections", {"default": self.db}))
        self.enterContext(patch.dict(os.environ, {}, clear=True))

    def run_command(self, user_id=123, organization_id=456):
        return call_command(
            "benchmark_overview",
            user_id=user_id,
            organization_id=organization_id,
            stdout=self.out,
        )

    def test_progressive_option_forwards_visible_batch_model_to_read_only_runner(self):
        with (
            patch.object(benchmark, "_local_address", return_value="127.0.0.1"),
            patch.object(
                benchmark, "_run_local", return_value='{"chart_digest_match": true}'
            ) as run_local,
        ):
            call_command(
                "benchmark_overview",
                user_id=123,
                organization_id=456,
                progressive=True,
                visible_boxes=3,
                stdout=self.out,
            )
        run_local.assert_called_once_with(
            self.db, "127.0.0.1", 123, 456, False, True, 3
        )
        self.assertEqual(self.out.getvalue(), '{"chart_digest_match": true}\n')

    def test_progressive_digest_detects_changes_to_all_temperature_metadata(self):
        point = {
            "date": "2026-09-30",
            "average_temperature_c": 0,
            "min_temperature_c": None,
            "max_temperature_c": 1,
            "computed_from_probes": False,
            "probe_started": False,
        }
        zone = {"id": 7}
        payload = {
            "results": [{"id": 1, "thermal_zone": zone}],
            "temperatures_by_zone": {"7": [point]},
        }
        digest = benchmark._chart_digest(payload)
        for field, value in (
            ("min_temperature_c", 0),
            ("max_temperature_c", 2),
            ("computed_from_probes", True),
            ("probe_started", True),
        ):
            with self.subTest(field=field):
                self.assertNotEqual(
                    digest,
                    benchmark._chart_digest(
                        {
                            **payload,
                            "temperatures_by_zone": {"7": [{**point, field: value}]},
                        }
                    ),
                )

    def test_progressive_mode_rejects_an_invalid_visible_box_count(self):
        with patch.object(benchmark, "_run_local") as run_local:
            with self.assertRaisesMessage(
                CommandError,
                "--visible-boxes must be between 1 and the chart batch size.",
            ):
                call_command(
                    "benchmark_overview",
                    user_id=123,
                    organization_id=456,
                    progressive=True,
                    visible_boxes=0,
                    stdout=self.out,
                )
        run_local.assert_not_called()

    def test_accepts_only_the_marked_synthetic_database_and_cluster(self):
        cursor = MagicMock()
        cursor.fetchone.return_value = (
            benchmark.SYNTHETIC_DATABASE_NAME,
            benchmark.SYNTHETIC_DATABASE_MARKER,
        )
        with patch.object(benchmark, "require_local_prodcopy_server") as prodcopy:
            benchmark._require_allowed_target(cursor)
        cursor.execute.assert_called_once()
        self.assertIn("current_database()", cursor.execute.call_args.args[0])
        prodcopy.assert_not_called()

    def test_accepts_a_marked_local_copy_through_the_existing_check(self):
        cursor = MagicMock()
        cursor.fetchone.return_value = ("polypbase_prodcopy", None)
        with patch.object(benchmark, "require_local_prodcopy_server") as prodcopy:
            benchmark._require_allowed_target(cursor)
        prodcopy.assert_called_once_with()

    def test_refuses_unmarked_local_database_before_measuring(self):
        cursor = self.db.cursor.return_value.__enter__.return_value
        cursor.fetchone.return_value = ("subculture_qa", None)
        with (
            patch.object(benchmark.transaction, "atomic"),
            patch.object(benchmark, "refuse_production_signs"),
            patch.object(
                benchmark, "server_facts", return_value={"data_directory": "unused"}
            ),
            patch.object(benchmark, "prove_local_server"),
            patch.object(benchmark, "_measure") as measure,
        ):
            with self.assertRaisesMessage(
                benchmark._BenchmarkRefusal, benchmark.TARGET_ERROR
            ):
                benchmark._run_local(self.db, "127.0.0.1", 123, 456, False)
        measure.assert_not_called()
        self.assertEqual(cursor.execute.call_count, 2)
        self.db.close.assert_called_once_with()

    def test_refuses_remote_or_redirectable_targets_before_connecting(self):
        with patch.object(benchmark, "_run_local") as run_local:
            with patch.dict(self.db.settings_dict, HOST="192.0.2.1"):
                with self.assertRaisesMessage(CommandError, benchmark.LOCAL_ERROR):
                    self.run_command()
            with patch.dict(os.environ, PGSERVICE="synthetic", PGHOSTADDR="192.0.2.1"):
                with self.assertRaisesMessage(CommandError, benchmark.LOCAL_ERROR):
                    self.run_command()
            with self.assertRaisesMessage(
                CommandError, "expected a positive numeric ID"
            ) as error:
                self.run_command(organization_id="not-an-id")
            self.assertNotIn("not-an-id", str(error.exception))
            run_local.assert_not_called()
        self.assertEqual(self.out.getvalue(), "")

    def test_failed_local_proof_stops_before_user_lookup(self):
        def reject(_facts):
            self.assertEqual(self.db.settings_dict["OPTIONS"]["hostaddr"], "127.0.0.1")
            raise CommandError("synthetic sensitive server details")

        with (
            patch.object(benchmark.transaction, "atomic"),
            patch.object(benchmark, "refuse_production_signs"),
            patch.object(benchmark, "server_facts"),
            patch.object(benchmark, "prove_local_server", side_effect=reject),
            patch.object(benchmark, "_measure") as measure,
        ):
            with self.assertRaisesMessage(CommandError, benchmark.LOCAL_ERROR) as error:
                self.run_command()
        self.assertNotIn("synthetic sensitive", str(error.exception))
        measure.assert_not_called()
        self.db.close.assert_called_once_with()
        self.assertEqual(self.out.getvalue(), "")

    @override_settings(DEBUG=True)
    def test_renders_drf_request_and_reports_only_metrics(self):
        user = get_user_model()(pk=123, is_active=True)
        manager = get_user_model()._default_manager
        cursor = self.db.cursor.return_value.__enter__.return_value
        body = b'{"example":"synthetic private content"}'

        def get(view, request):
            self.assertIs(request.user, user)
            self.assertFalse(hasattr(request, "session"))
            self.assertEqual(request.method, "GET")
            self.assertEqual(request.headers["X-Organization-Id"], "456")
            self.assertEqual(
                request.query_params.dict(),
                {
                    "months": "3",
                    "history": "full",
                    "temperature_format": "shared",
                },
            )
            self.assertFalse(settings.DEBUG)
            self.assertFalse(self.db.force_debug_cursor)
            cursor.execute.assert_called_once_with("SET TRANSACTION READ ONLY")
            wrap = self.db.execute_wrapper.call_args.args[0]
            wrap(lambda *args: None, "synthetic SQL", (), False, {})
            return Response({"example": "synthetic private content"})

        with (
            patch.object(benchmark.transaction, "atomic") as atomic,
            patch.object(benchmark.transaction, "set_rollback") as rollback,
            patch.object(benchmark, "refuse_production_signs"),
            patch.object(benchmark, "server_facts") as facts,
            patch.object(benchmark, "prove_local_server") as prove_local,
            patch.object(benchmark, "_require_allowed_target"),
            patch.object(manager, "filter") as users,
            patch.object(OverviewActiveBoxesAPIView, "get", get),
        ):
            users.return_value.first.return_value = user
            self.run_command()
        atomic.assert_called_once_with(using="default", durable=True)
        prove_local.assert_called_once_with(facts.return_value)
        users.assert_called_once_with(pk=123, is_active=True)
        rollback.assert_called_once_with(True, using="default")
        self.db.close.assert_called_once_with()
        self.assertEqual(self.db.settings_dict["OPTIONS"], {})
        self.assertTrue(self.db.force_debug_cursor)
        self.assertTrue(settings.DEBUG)
        metrics = dict(field.split("=") for field in self.out.getvalue().split())
        self.assertEqual(
            set(metrics),
            {
                "total_ms",
                "sql_ms",
                "dispatch_ms",
                "render_ms",
                "gzip_ms",
                "queries",
                "raw_bytes",
                "gzip_bytes",
            },
        )
        for field in ("total_ms", "sql_ms", "dispatch_ms", "render_ms", "gzip_ms"):
            self.assertGreaterEqual(float(metrics[field]), 0)
        self.assertEqual(metrics["queries"], "1")
        self.assertEqual(int(metrics["raw_bytes"]), len(body))
        self.assertEqual(
            int(metrics["gzip_bytes"]),
            len(gzip.compress(body, compresslevel=6, mtime=0)),
        )

    def test_organization_denial_uses_drf_and_prints_no_payload(self):
        user = get_user_model()(pk=123, is_active=True)
        with (
            patch.object(benchmark.transaction, "atomic"),
            patch.object(benchmark, "refuse_production_signs"),
            patch.object(benchmark, "server_facts"),
            patch.object(benchmark, "prove_local_server"),
            patch.object(benchmark, "_require_allowed_target"),
            patch.object(get_user_model()._default_manager, "filter") as users,
            patch(
                "apps.cultures.api_views.get_active_organization_from_request",
                side_effect=PermissionDenied("synthetic private denial"),
            ) as organization,
        ):
            users.return_value.first.return_value = user
            with self.assertRaisesMessage(CommandError, benchmark.ACCESS_ERROR):
                self.run_command()
        request = organization.call_args.args[0]
        self.assertEqual(request.headers["X-Organization-Id"], "456")
        self.assertIs(request.user, user)
        self.assertEqual(self.out.getvalue(), "")

    def test_unexpected_error_is_generic_and_logging_is_restored(self):
        level = logging.root.manager.disable

        def fail(*args):
            self.assertFalse(
                logging.getLogger("django.db.backends").isEnabledFor(logging.DEBUG)
            )
            raise CommandError("synthetic sensitive SQL")

        with patch.object(benchmark, "_run_local", side_effect=fail):
            with self.assertRaisesMessage(
                CommandError, benchmark.BENCHMARK_ERROR
            ) as error:
                self.run_command()
        self.assertTrue(error.exception.__suppress_context__)
        self.assertEqual(self.out.getvalue(), "")
        self.assertEqual(logging.root.manager.disable, level)
