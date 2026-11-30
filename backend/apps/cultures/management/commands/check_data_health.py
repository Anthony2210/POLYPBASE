"""Read-only nightly data health check; reports only when something is wrong.

Runs every durable data invariant check of ``apps.cultures.data_health`` and
``apps.taxonomy.data_health`` in one read-only transaction (on PostgreSQL a
REPEATABLE READ, READ ONLY transaction when this call owns it), so it can run
with a read-only database role. Output is a short summary of failing checks
plus ``--json`` for machines; each check reports a count and at most
``--examples`` example ids, never names or free text, so the output can be
emailed safely.

Exit codes: 0 when clean, 1 when any check fails, 2 on an internal error.
"""

import json

from django.core.management.base import BaseCommand, CommandError

from apps.cultures.data_health import DEFAULT_EXAMPLE_LIMIT, run_data_health
from apps.organizations.models import Organization


class Command(BaseCommand):
    help = (
        "Read-only data health check over all institutions (or one with "
        "--organization-id). Prints failing checks with counts and example ids, "
        "or a full JSON report with --json. Exit 0 when clean, 1 on failures, "
        "2 on internal error. Never writes."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--organization-id",
            type=int,
            default=None,
            help="Scope the institution-dimensioned checks to this institution.",
        )
        parser.add_argument(
            "--json",
            action="store_true",
            dest="as_json",
            help="Print the full JSON report.",
        )
        parser.add_argument(
            "--examples",
            type=int,
            default=DEFAULT_EXAMPLE_LIMIT,
            help="Maximum number of example ids reported per check (default %(default)s).",
        )

    def handle(self, *args, **options):
        organization_id = options["organization_id"]
        example_limit = max(0, options["examples"])
        try:
            if (
                organization_id is not None
                and not Organization.objects.filter(pk=organization_id).exists()
            ):
                raise CommandError(
                    f"Organization {organization_id} does not exist.", returncode=2
                )
            report = run_data_health(
                organization_id=organization_id, example_limit=example_limit
            )
        except CommandError:
            raise
        except Exception:
            # Error details can contain operational or private data; keep the
            # machine-readable output generic as well.
            if options["as_json"]:
                self.stdout.write(
                    json.dumps(
                        {"schema_version": 1, "read_only": True, "status": "ERROR"},
                        sort_keys=True,
                    )
                )
            raise CommandError(
                "check_data_health internal error", returncode=2
            ) from None

        if options["as_json"]:
            self.stdout.write(
                json.dumps(
                    report, indent=2, sort_keys=True, ensure_ascii=True, default=str
                )
            )
        else:
            self._render_text(report, organization_id)

        failing = report["summary"]["failing"]
        if failing:
            raise CommandError(
                f"{failing} of {report['summary']['checks']} data health checks failing",
                returncode=1,
            )

    def _render_text(self, report, organization_id):
        scope = (
            f"organization #{organization_id}"
            if organization_id is not None
            else "all institutions"
        )
        self.stdout.write(f"check_data_health: scope={scope}")
        for check in report["checks"]:
            if check["ok"]:
                continue
            examples = ", ".join(
                json.dumps(example, sort_keys=True) for example in check["examples"]
            )
            suffix = f" examples={examples}" if examples else ""
            self.stdout.write(f"FAIL {check['name']}: count={check['count']}{suffix}")
        summary = report["summary"]
        if summary["status"] == "OK":
            self.stdout.write(f"check_data_health: OK ({summary['checks']} checks)")
        else:
            self.stdout.write(
                f"check_data_health: {summary['failing']} failing of {summary['checks']} checks"
            )
