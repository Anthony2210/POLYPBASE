"""Pre-project, or rebuild, existing audit history for one or all institutions."""

from django.core.management.base import BaseCommand, CommandError

from apps.audit.journal_projection import (
    ensure_journal_projections,
    rebuild_journal_projections,
)
from apps.organizations.models import Organization


class Command(BaseCommand):
    help = (
        "Pre-project existing audit journal rows in bounded batches. Run after "
        "the additive audit journal migration; journal requests still project "
        "new rows lazily. With --rebuild, recompute stored projections after a "
        "deployment that changed the audit catalogue or its legacy adapter."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--organization-id",
            type=int,
            help="Process one institution; default is every institution.",
        )
        parser.add_argument(
            "--rebuild",
            action="store_true",
            help=(
                "Recompute existing projections as well as missing ones. Audit "
                "rows are never modified; author and location snapshots are kept."
            ),
        )

    def handle(self, *args, **options):
        organization_id = options["organization_id"]
        organization_ids = Organization.objects.order_by("pk").values_list(
            "pk", flat=True
        )
        if organization_id is not None:
            if not Organization.objects.filter(pk=organization_id).exists():
                raise CommandError("The requested institution does not exist.")
            organization_ids = [organization_id]

        if options["rebuild"]:
            self._rebuild(organization_ids)
            return

        total = 0
        for scoped_organization_id in organization_ids:
            processed = ensure_journal_projections(
                organization_id=scoped_organization_id
            )
            total += processed
            self.stdout.write(
                f"Institution {scoped_organization_id}: {processed} rows processed."
            )
        self.stdout.write(self.style.SUCCESS(f"Total rows processed: {total}."))

    def _rebuild(self, organization_ids):
        totals = {"checked": 0, "updated": 0, "created": 0}
        for scoped_organization_id in organization_ids:
            counts = rebuild_journal_projections(organization_id=scoped_organization_id)
            for key in totals:
                totals[key] += counts[key]
            self.stdout.write(
                f"Institution {scoped_organization_id}: {counts['checked']} rows "
                f"checked, {counts['updated']} updated, {counts['created']} created."
            )
        self.stdout.write(
            self.style.SUCCESS(
                f"Rebuild total: {totals['checked']} rows checked, "
                f"{totals['updated']} updated, {totals['created']} created."
            )
        )
