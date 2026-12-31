import os

from django.contrib.auth.management.commands.createsuperuser import (
    Command as DjangoCreateSuperuser,
)
from django.core.management.base import CommandError

NAME_FIELDS = ("first_name", "last_name")


class _SuperuserCommandModel:
    """Extend Django's required fields for this command, not the user model."""

    def __init__(self, model):
        self.model = model
        self.REQUIRED_FIELDS = [*model.REQUIRED_FIELDS, *NAME_FIELDS]

    def __getattr__(self, name):
        return getattr(self.model, name)

    def __call__(self, **kwargs):
        return self.model(**kwargs)


class Command(DjangoCreateSuperuser):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.UserModel = _SuperuserCommandModel(self.UserModel)

    def handle(self, *args, **options):
        for field in NAME_FIELDS:
            value = options[field]
            if value is None and not options["interactive"]:
                value = os.environ.get(f"DJANGO_SUPERUSER_{field.upper()}")
            if value is not None:
                value = value.strip()
                if not value:
                    raise CommandError(f"--{field} cannot be blank.")
                options[field] = value
        return super().handle(*args, **options)

    def get_input_data(self, field, message, default=None):
        value = super().get_input_data(field, message, default)
        if field.name in NAME_FIELDS and value is not None:
            value = value.strip()
            if not value:
                self.stderr.write(f"Error: {field.verbose_name} cannot be blank.")
                return None
        return value
