import json

from django.core.management.base import BaseCommand, CommandError
from django.db import DatabaseError

from apps.cultures.reconstructed_movement_import import (
    MovementImportRefused,
    apply_reconstructed_movements,
    preview_reconstructed_movements,
)


class Command(BaseCommand):
    help = (
        "Plan or apply the one-time import of reconstructed historical box movements."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--institution", type=int, required=True, help="Institution ID"
        )
        parser.add_argument(
            "--apply", action="store_true", help="Store the reviewed plan"
        )
        parser.add_argument(
            "--actor", type=int, help="Active institution Admin account ID"
        )
        parser.add_argument(
            "--fingerprint", help="Exact fingerprint from the reviewed plan"
        )

    def handle(self, *, institution, apply, actor, fingerprint, **options):
        if apply and (actor is None or not fingerprint):
            raise CommandError("--apply requires --actor and --fingerprint.")
        if not apply and (actor is not None or fingerprint is not None):
            raise CommandError("--actor and --fingerprint are only used with --apply.")
        try:
            if apply:
                summary = apply_reconstructed_movements(
                    organization_id=institution,
                    actor_id=actor,
                    expected_fingerprint=fingerprint,
                )
            else:
                summary = preview_reconstructed_movements(organization_id=institution)
        except MovementImportRefused as exc:
            raise CommandError(str(exc)) from exc
        except DatabaseError as exc:
            # Database error details can contain source records and snapshots.
            if getattr(exc.__cause__, "sqlstate", None) in {"55P03", "40P01"}:
                raise CommandError(
                    "Import locks are busy; retry after source writes finish."
                ) from None
            raise CommandError(
                "Database error; no import changes were committed."
            ) from None
        self.stdout.write(json.dumps(summary, sort_keys=True))
