"""Plan an operator-reviewed removal of one Box's erroneous round trip."""

import json

from django.core.management.base import BaseCommand, CommandError

from apps.cultures.movement_removals import (
    MovementRemovalRefused,
    build_movement_removal_plan,
    parse_movement_ids,
)


class Command(BaseCommand):
    help = (
        "Print a read-only plan for removing consecutive round-trip movements. "
        "Apply mode is not available until the plan is explicitly reviewed."
    )

    def add_arguments(self, parser):
        parser.add_argument("--box", type=int, required=True, help="Box primary key.")
        parser.add_argument(
            "--movements",
            nargs="+",
            required=True,
            help="Movement IDs as comma-separated values or separate arguments.",
        )
        parser.add_argument(
            "--reason", required=True, help="Operator reason, maximum 500 characters."
        )
        parser.add_argument(
            "--actor", type=int, required=True, help="Existing user primary key."
        )

    def handle(self, *args, **options):
        try:
            movement_ids = parse_movement_ids(options["movements"])
            plan = build_movement_removal_plan(
                box_id=options["box"],
                movement_ids=movement_ids,
                reason=options["reason"],
                actor_id=options["actor"],
            )
        except MovementRemovalRefused as exc:
            raise CommandError(str(exc)) from exc

        self.stdout.write(f"Box id: {plan['box_id']}")
        self.stdout.write(f"Institution id: {plan['organization_id']}")
        self.stdout.write(f"Actor id: {plan['actor_id']}")
        self.stdout.write(f"Reason: {plan['reason']}")
        self.stdout.write("Movements:")
        self.stdout.write(json.dumps(plan["movements"], indent=2, ensure_ascii=False))
        self.stdout.write("Periods before:")
        self.stdout.write(
            json.dumps(plan["periods_before"], indent=2, ensure_ascii=False)
        )
        self.stdout.write("Periods after:")
        self.stdout.write(
            json.dumps(plan["periods_after"], indent=2, ensure_ascii=False)
        )
        self.stdout.write("Referencing audit IDs:")
        self.stdout.write(json.dumps(plan["referencing_audit_ids"]))
        self.stdout.write(f"Plan fingerprint: {plan['fingerprint']}")
        self.stdout.write(
            self.style.WARNING("Read-only plan only. No database rows were changed.")
        )
