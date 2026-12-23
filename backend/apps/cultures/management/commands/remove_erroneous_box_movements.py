"""Plan an operator-reviewed removal of one Box's erroneous round trip."""

import json

from django.core.management.base import BaseCommand, CommandError

from apps.cultures.movement_removal_history import MAX_MOVEMENT_REMOVAL_REASON_LENGTH
from apps.cultures.movement_removals import (
    MovementRemovalRefused,
    apply_movement_removal_plan,
    build_movement_removal_plan,
    parse_movement_ids,
)
from apps.cultures.transferred_boxes import BOX_TRANSFERRED, BoxTransferredError


class Command(BaseCommand):
    help = (
        "Plan or apply removal of consecutive round-trip movements. Apply mode "
        "requires the fingerprint from a reviewed read-only plan."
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
            "--reason",
            required=True,
            help=(
                "Operator reason, maximum "
                f"{MAX_MOVEMENT_REMOVAL_REASON_LENGTH} characters."
            ),
        )
        parser.add_argument(
            "--actor", type=int, required=True, help="Existing user primary key."
        )

        parser.add_argument(
            "--apply", action="store_true", help="Apply the revalidated plan."
        )
        parser.add_argument(
            "--plan-fingerprint",
            help="Fingerprint printed by the reviewed read-only plan.",
        )

    def handle(self, *args, **options):
        if options["apply"] and not options["plan_fingerprint"]:
            raise CommandError("--plan-fingerprint is required with --apply.")
        if not options["apply"] and options["plan_fingerprint"]:
            raise CommandError("--plan-fingerprint is only valid with --apply.")
        try:
            movement_ids = parse_movement_ids(options["movements"])
            if options["apply"]:
                result = apply_movement_removal_plan(
                    box_id=options["box"],
                    movement_ids=movement_ids,
                    reason=options["reason"],
                    actor_id=options["actor"],
                    expected_fingerprint=options["plan_fingerprint"],
                )
                self.stdout.write(
                    self.style.SUCCESS(
                        f"Removed {len(result['movement_ids'])} movement(s); "
                        f"audit entries {result['audit_ids']}; journal projections "
                        f"refreshed: {result['projected_count']}."
                    )
                )
                return
            plan = build_movement_removal_plan(
                box_id=options["box"],
                movement_ids=movement_ids,
                reason=options["reason"],
                actor_id=options["actor"],
            )
        except MovementRemovalRefused as exc:
            raise CommandError(str(exc)) from exc
        except BoxTransferredError as exc:
            raise CommandError(f"{BOX_TRANSFERRED}: {exc.detail['detail']}") from exc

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
