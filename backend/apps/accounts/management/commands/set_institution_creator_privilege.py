from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.utils import timezone

from apps.accounts.models import InstitutionCreatorPrivilege
from apps.audit.writer import write_institution_creator_privilege_action


class Command(BaseCommand):
    help = (
        "Grant or revoke the invisible platform privilege that allows creating "
        "institutions. Dry run by default; pass --apply to write."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--user-id",
            type=int,
            required=True,
            help="Primary key of the account to grant or revoke the privilege for.",
        )
        parser.add_argument(
            "--actor-user-id",
            type=int,
            required=True,
            help="Primary key of the active Django superuser recorded as actor.",
        )
        action = parser.add_mutually_exclusive_group(required=True)
        action.add_argument("--grant", action="store_true")
        action.add_argument("--revoke", action="store_true")
        parser.add_argument(
            "--apply",
            action="store_true",
            help="Apply the privilege change and write its audit entry. Without this flag, dry run only.",
        )

    def handle(self, *args, **options):
        user_id = options["user_id"]
        actor_user_id = options["actor_user_id"]
        grant = options["grant"]

        if options["apply"]:
            self._apply(user_id=user_id, actor_user_id=actor_user_id, grant=grant)
            return

        actor = self._get_user(actor_user_id, label="Actor user")
        self._validate_actor(actor)
        target = self._get_user(user_id, label="Target user")
        self._validate_target(target, grant=grant)
        current = InstitutionCreatorPrivilege.objects.filter(
            user_id=target.pk, is_active=True
        ).exists()
        if current == grant:
            self.stdout.write("DRY RUN: no change required.")
            return
        action = "grant" if grant else "revoke"
        self.stdout.write(
            f"DRY RUN: would {action} institution creation privilege for user {target.pk}."
        )

    def _apply(self, *, user_id, actor_user_id, grant):
        user_model = get_user_model()
        with transaction.atomic():
            # Lock users in primary-key order so concurrent runs cannot deadlock.
            locked_ids = sorted({user_id, actor_user_id})
            locked_users = {
                user.pk: user
                for user in user_model.objects.select_for_update().filter(
                    pk__in=locked_ids
                )
            }
            actor = locked_users.get(actor_user_id)
            if actor is None:
                raise CommandError(f"Actor user {actor_user_id} does not exist.")
            self._validate_actor(actor)

            target = locked_users.get(user_id)
            if target is None:
                raise CommandError(f"Target user {user_id} does not exist.")
            self._validate_target(target, grant=grant)

            privilege = (
                InstitutionCreatorPrivilege.objects.select_for_update()
                .filter(user_id=target.pk)
                .first()
            )
            now = timezone.now()
            if grant:
                if privilege is not None and privilege.is_active:
                    self.stdout.write("No change required.")
                    return
                if privilege is None:
                    InstitutionCreatorPrivilege.objects.create(
                        user=target,
                        is_active=True,
                        granted_at=now,
                        granted_by=actor,
                        revoked_at=None,
                        revoked_by=None,
                    )
                else:
                    privilege.is_active = True
                    privilege.granted_at = now
                    privilege.granted_by = actor
                    privilege.revoked_at = None
                    privilege.revoked_by = None
                    privilege.save(
                        update_fields=[
                            "is_active",
                            "granted_at",
                            "granted_by",
                            "revoked_at",
                            "revoked_by",
                            "updated_at",
                        ]
                    )
            else:
                if privilege is None or not privilege.is_active:
                    self.stdout.write("No change required.")
                    return
                privilege.is_active = False
                privilege.revoked_at = now
                privilege.revoked_by = actor
                privilege.save(
                    update_fields=[
                        "is_active",
                        "revoked_at",
                        "revoked_by",
                        "updated_at",
                    ]
                )

            write_institution_creator_privilege_action(
                granted=grant,
                target_user=target,
                actor=actor,
            )

        action = "granted" if grant else "revoked"
        self.stdout.write(
            self.style.SUCCESS(
                f"Institution creation privilege {action} for user {target.pk}."
            )
        )

    def _validate_actor(self, actor):
        if not actor.is_superuser or not actor.is_active:
            raise CommandError("An active Django superuser actor is required.")

    def _validate_target(self, target, *, grant):
        if grant and not target.is_active:
            raise CommandError(
                "Institution creation privilege can only be granted to an active account."
            )

    def _get_user(self, user_id, *, label):
        user_model = get_user_model()
        try:
            return user_model.objects.get(pk=user_id)
        except user_model.DoesNotExist as error:
            raise CommandError(f"{label} {user_id} does not exist.") from error
