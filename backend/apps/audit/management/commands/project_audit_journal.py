"""Pre-project existing audit history for one or all institutions."""

from django.core.management.base import BaseCommand, CommandError

from apps.audit.journal_projection import ensure_journal_projections
from apps.organizations.models import Organization


class Command(BaseCommand):
    help = (
        "Pre-project existing audit journal rows in bounded batches. Run after "
        "the additive audit journal migration; journal requests still project "
        "new rows lazily."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--organization-id",
            type=int,
            help="Pre-project one institution; default is every institution.",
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
