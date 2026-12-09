"""Read-only nightly data health check; reports only when something is wrong.

Runs every durable data invariant check of ``apps.cultures.data_health`` and
``apps.taxonomy.data_health`` in one read-only transaction (on PostgreSQL a
REPEATABLE READ, READ ONLY transaction when this call owns it), so it can run
with a read-only database role. Output is a short summary of failing checks
plus ``--json`` for machines; each check reports a count and at most
``--examples`` example ids, never names or free text, so the output can be
emailed safely.

Warning checks (legacy rows, plausibility) are printed and included in --json
but never change the exit code. --breakdown adds category counts, never values,
names or notes, computed in the same read-only snapshot.

Exit codes: 0 when no error check fails (warnings included), 1 when any error
check fails, 2 on an internal error.
"""

import json

from django.core.management.base import BaseCommand, CommandError

from apps.cultures.data_health import DEFAULT_EXAMPLE_LIMIT, run_data_health
from apps.cultures.data_health_plausibility import DEFAULT_RECORD_GAP_WEEKS
from apps.organizations.models import Organization


class Command(BaseCommand):
    help = (
        "Read-only data health check over all institutions (or one with "
        "--organization-id). Prints failing and warning checks with counts and "
        "example ids, or a full JSON report with --json. Exit 0 when no check "
        "fails (warnings never change it), 1 on failures, 2 on internal error. "
        "Never writes."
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
        parser.add_argument(
            "--breakdown",
            action="store_true",
            help="Add category counts per check family (counts only, never values).",
        )
        parser.add_argument(
            "--record-gap-weeks",
            type=int,
            default=DEFAULT_RECORD_GAP_WEEKS,
            help=(
                "Missing weeks between two weekly records of an active box from "
                "which weekly_record_gap warns (default %(default)s)."
            ),
        )

    def handle(self, *args, **options):
        organization_id = options["organization_id"]
        example_limit = max(0, options["examples"])
        record_gap_weeks = max(1, options["record_gap_weeks"])
        try:
            if (
                organization_id is not None
                and not Organization.objects.filter(pk=organization_id).exists()
            ):
                raise CommandError(
                    f"Organization {organization_id} does not exist.", returncode=2
                )
            report = run_data_health(
                organization_id=organization_id,
                example_limit=example_limit,
                record_gap_weeks=record_gap_weeks,
                breakdown=options["breakdown"],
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
            label = "WARN" if check["severity"] == "warning" else "FAIL"
            self.stdout.write(
                f"{label} {check['name']}: count={check['count']}{suffix}"
            )
        identity_check = next(
            (
                check
                for check in report["checks"]
                if check["name"] == "unlinked_box_identity"
            ),
            None,
        )
        if identity_check is not None:
            active_without_global_id = identity_check.get(
                "active_boxes_without_global_id"
            )
            if active_without_global_id is not None:
                self.stdout.write(
                    f"active_boxes_without_global_id: count={active_without_global_id}"
                )
        for family, dimensions in report.get("breakdown", {}).items():
            for dimension, counts in dimensions.items():
                values = ", ".join(f"{key}={value}" for key, value in counts.items())
                self.stdout.write(f"BREAKDOWN {family}.{dimension}: {values or '-'}")
        summary = report["summary"]
        warnings = f", {summary['warnings']} warning(s)" if summary["warnings"] else ""
        if summary["status"] == "OK":
            self.stdout.write(
                f"check_data_health: OK ({summary['checks']} checks{warnings})"
            )
        else:
            self.stdout.write(
                f"check_data_health: {summary['failing']} failing of "
                f"{summary['checks']} checks{warnings}"
            )
