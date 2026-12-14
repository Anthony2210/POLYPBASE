from django.contrib.postgres.constraints import ExclusionConstraint


class PortableExclusionConstraint(ExclusionConstraint):
    """Use a PostgreSQL exclusion constraint while allowing SQLite schema tests."""

    def constraint_sql(self, model, schema_editor):
        if schema_editor.connection.vendor != "postgresql":
            return None

        quote = schema_editor.quote_name
        fields = {
            name: quote(model._meta.get_field(name).column)
            for name in ("probe", "thermal_zone", "valid_from", "valid_to")
        }
        name = quote(self.name)
        return (
            f"CONSTRAINT {name} EXCLUDE USING GIST "
            f"({fields['probe']} polypbase_extensions.gist_int8_ops WITH =, "
            f"{fields['thermal_zone']} polypbase_extensions.gist_int8_ops WITH =, "
            f"TSTZRANGE({fields['valid_from']}, {fields['valid_to']}, '[)') WITH &&)"
        )
