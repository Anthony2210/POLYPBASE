"""Serve the visual QA build and a fresh synthetic SQLite database on loopback."""

import io
import mimetypes
import os
import runpy
import sys
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from wsgiref.simple_server import WSGIRequestHandler, WSGIServer, make_server


class VisualQAServer(WSGIServer):
    # Keep SQLite access serialized while buffering parallel browser connections.
    request_queue_size = 64

    def handle_error(self, request, client_address):
        if isinstance(sys.exc_info()[1], TimeoutError):
            return
        super().handle_error(request, client_address)


class QuietHandler(WSGIRequestHandler):
    # Prevent idle browser preconnect sockets from blocking the single-threaded server.
    timeout = 2

    def log_request(self, *args):
        pass


def deny_outbound(event, args):
    if event == "socket.connect":
        raise RuntimeError("Visual QA cannot make outbound connections")


def main():
    # An optional fifth argument names a QA fixture run after the seed.
    build, port, instant, backend, *fixture = sys.argv[1:]
    build = Path(build).resolve(strict=True)
    port = int(port)
    now = datetime.fromisoformat(instant)
    sys.path.insert(0, str(Path(backend).resolve(strict=True)))
    os.environ.update(
        DJANGO_SETTINGS_MODULE="config.preflight_settings",
        DJANGO_DEBUG="1",
        PYTHON_DOTENV_DISABLED="1",
        POLYPBASE_TEST_POSTGRES="0",
    )
    sys.addaudithook(deny_outbound)

    from django.conf import settings
    from django.core.management import call_command
    from django.core.wsgi import get_wsgi_application
    from django.db.models import DateField, DateTimeField
    from django.urls import re_path
    from django.views.static import serve

    settings.PUBLIC_BASE_URL = f"http://127.0.0.1:{port}"
    settings.EMAIL_BACKEND = "django.core.mail.backends.dummy.EmailBackend"
    settings.EMAIL_DELIVERY_ENABLED = False
    assert settings.DATABASES == {
        "default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}
    }
    settings.ROOT_URLCONF = __name__
    mimetypes.add_type("text/javascript", ".js")

    def frontend(request, resource):
        # Box codes can contain dots; only assets and root-level files are static.
        is_asset = resource.startswith("assets/") or (
            "/" not in resource and Path(resource).suffix
        )
        asset = resource if is_asset else "index.html"
        return serve(request, asset, document_root=build)

    real_date_pre_save = DateField.pre_save

    def fixture_date_pre_save(field, instance, add):
        # DateField(auto_now_add=True) uses datetime.date.today directly.
        if not isinstance(field, DateTimeField) and (
            field.auto_now or (field.auto_now_add and add)
        ):
            value = now.date()
            setattr(instance, field.attname, value)
            return value
        return real_date_pre_save(field, instance, add)

    with (
        patch("django.utils.timezone.now", return_value=now),
        patch.object(DateField, "pre_save", fixture_date_pre_save),
        make_server(
            "127.0.0.1",
            port,
            get_wsgi_application(),
            server_class=VisualQAServer,
            handler_class=QuietHandler,
        ) as server,
    ):
        from config.urls import urlpatterns as backend_urls

        globals()["urlpatterns"] = [
            *backend_urls,
            re_path(r"^(?P<resource>.*)$", frontend),
        ]
        call_command("migrate", verbosity=0, interactive=False)
        call_command("seed_demo_data", volume=2, stdout=io.StringIO())
        from apps.audit.models import AuditLog
        from apps.cultures.models import Box
        from apps.measurements.models import BiologicalMeasurement

        chart_box = Box.objects.get(global_code="DEMO-VOL-0001")
        chart_measurement = (
            BiologicalMeasurement.objects.canonical()
            .filter(box=chart_box)
            .order_by("-measured_on", "-pk")
            .first()
        )
        chart_measurement.polyp_count_estimated = True
        chart_measurement.save(update_fields=["polyp_count_estimated"])

        record_log = AuditLog.objects.filter(action=AuditLog.Action.ENTRY).first()
        journal_measurement = (
            BiologicalMeasurement.objects.canonical()
            .filter(box__global_code=record_log.object_id)
            .order_by("-measured_on", "-pk")
            .first()
        )
        journal_measurement.polyp_count_estimated = True
        journal_measurement.save(update_fields=["polyp_count_estimated"])
        record_log.metadata = {
            **record_log.metadata,
            "measurement_id": journal_measurement.pk,
            "valeurs": {
                "date": journal_measurement.measured_on.isoformat(),
                "polypes": journal_measurement.polyp_count,
                "polypes_estime": True,
                "ephyrules": journal_measurement.ephyrae_count,
                "ephyrules_estime": journal_measurement.ephyrae_count_estimated,
            },
        }
        record_log.save(update_fields=["metadata"])

        new_record_box = Box.objects.get(global_code="DEMO-VOL-0002")
        BiologicalMeasurement.objects.canonical().filter(
            box=new_record_box,
            week_start=now.date() - timedelta(days=now.date().weekday()),
        ).delete()
        if fixture:
            runpy.run_path(fixture[0], run_name="visual_qa_fixture")
        print("visual QA ready", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
