from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError

from apps.organizations.institution_creation import (
    InstitutionCreationInvalid,
    create_institution,
    validate_institution_creation,
)


class Command(BaseCommand):
    help = (
        "Create one empty institution with an explicit IANA time zone and audit "
        "entry. Dry run by default; pass --apply to write. Do not use in "
        "production before box and strain codes are unique per institution (#236)."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--name",
            required=True,
            help="Unique institution name.",
        )
        parser.add_argument(
            "--city",
            required=True,
            help="Institution city.",
        )
        parser.add_argument(
            "--country",
            required=True,
            help="ISO 3166-1 alpha-2 country code from the provenance country list.",
        )
        parser.add_argument(
            "--time-zone",
            required=True,
            help="Explicit IANA time zone (locked after creation; no default).",
        )
        parser.add_argument(
            "--actor-user-id",
            type=int,
            required=True,
            help="Primary key of the active Django superuser recorded as actor.",
        )
        parser.add_argument(
            "--apply",
            action="store_true",
            help="Create the institution and its audit row. Without this flag, dry run only.",
        )

    def handle(self, *args, **options):
        actor = self._get_actor(options["actor_user_id"])

        if not options["apply"]:
            try:
                validated = validate_institution_creation(
                    name=options["name"],
                    city=options["city"],
                    country=options["country"],
                    time_zone=options["time_zone"],
                )
            except InstitutionCreationInvalid as error:
                raise CommandError(str(error)) from error
            self.stdout.write(
                f'DRY RUN: would create institution "{validated.name}" '
                f"({validated.city}, {validated.country}, {validated.time_zone})."
            )
            return

        try:
            organization = create_institution(
                name=options["name"],
                city=options["city"],
                country=options["country"],
                time_zone=options["time_zone"],
                actor=actor,
            )
        except InstitutionCreationInvalid as error:
            raise CommandError(str(error)) from error

        self.stdout.write(
            self.style.SUCCESS(
                f'Created institution {organization.id}: "{organization.name}" '
                f"({organization.city}, {organization.country}, "
                f"{organization.time_zone})."
            )
        )

    def _get_actor(self, actor_user_id):
        try:
            actor = get_user_model().objects.get(pk=actor_user_id)
        except get_user_model().DoesNotExist as error:
            raise CommandError(f"Actor user {actor_user_id} does not exist.") from error
        if not actor.is_superuser or not actor.is_active:
            raise CommandError("An active Django superuser actor is required.")
        return actor
