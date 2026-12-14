from django.contrib.postgres.constraints import ExclusionConstraint


class PortableExclusionConstraint(ExclusionConstraint):
    """Use a PostgreSQL exclusion constraint while allowing SQLite schema tests."""

    def constraint_sql(self, model, schema_editor):
        if schema_editor.connection.vendor != "postgresql":
            return None
        return super().constraint_sql(model, schema_editor)
