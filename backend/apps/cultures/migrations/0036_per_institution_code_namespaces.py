"""Scope Box Local IDs, aliases, code namespaces, and tags per institution.

Replaces the global unique constraints on:
- cultures_box.global_code -> (organization_id, global_code)
- cultures_boxlocalidalias.code -> (organization_id, code)
- cultures_boxcodenamespace.namespace -> (organization_id, namespace)
- cultures_identificationtag.code -> (organization_id, code)

Updates the PostgreSQL/SQLite Local ID validation triggers installed in
cultures.0023/0024 so claims are checked per institution while still rejecting
cross-institution merges, cycles, and mismatched alias institutions.

PostgreSQL runs non-atomically (atomic = False) to build all four unique
indexes with CREATE UNIQUE INDEX CONCURRENTLY and attach them via ADD
CONSTRAINT ... UNIQUE USING INDEX, avoiding long table write locks.
"""

from importlib import import_module

import django.db.models.deletion
from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError


FUNCTION_CONFIG = "SET search_path = pg_catalog, pg_temp"


def _graph_sql(*, qualified):
    box = "public.cultures_box" if qualified else "cultures_box"
    alias = (
        "public.cultures_boxlocalidalias" if qualified else "cultures_boxlocalidalias"
    )
    return f"""
WITH RECURSIVE ancestry(root, id) AS (
    SELECT id, id FROM {box}
    UNION
    SELECT a.root, b.merged_into_id FROM ancestry a JOIN {box} b ON b.id = a.id
    WHERE b.merged_into_id IS NOT NULL
), paths(root, id, organization_id) AS (
    SELECT id, id, organization_id FROM {box}
    UNION
    SELECT p.root, b.merged_into_id, p.organization_id
    FROM paths p JOIN {box} b ON b.id = p.id
    JOIN {box} target ON target.id = b.merged_into_id
    WHERE target.organization_id = p.organization_id
), canonical(root, terminal) AS (
    SELECT p.root, p.id FROM paths p JOIN {box} b ON b.id = p.id
    WHERE b.merged_into_id IS NULL
), claims(code, box_id, organization_id) AS (
    SELECT global_code, id, organization_id FROM {box}
    UNION SELECT previous_global_code, id, organization_id FROM {box} WHERE previous_global_code <> ''
    UNION SELECT a.code, a.box_id, b.organization_id FROM {alias} a JOIN {box} b ON b.id = a.box_id
)
"""


def _alias_invalid(*, qualified):
    box = "public.cultures_box" if qualified else "cultures_box"
    return (
        _graph_sql(qualified=qualified)
        + f"""
    SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM canonical WHERE root = NEW.box_id)
       OR NOT EXISTS (
           SELECT 1 FROM {box} source
           WHERE source.id = NEW.box_id AND source.organization_id = NEW.organization_id
       )
       OR trim(NEW.code) = '' OR trim(NEW.code) <> NEW.code OR length(NEW.code) > 100
       OR EXISTS (
        SELECT 1 FROM claims c
        LEFT JOIN canonical a ON a.root = NEW.box_id
        LEFT JOIN canonical b ON b.root = c.box_id
        JOIN {box} source ON source.id = NEW.box_id
        WHERE c.code = NEW.code AND c.organization_id = source.organization_id
          AND (a.terminal IS NULL OR b.terminal IS NULL OR a.terminal <> b.terminal)
       )
    """
    )


def _box_invalid(*, insert, qualified):
    alias = (
        "public.cultures_boxlocalidalias" if qualified else "cultures_boxlocalidalias"
    )
    changed = "1 = 1" if insert else "NEW.global_code IS DISTINCT FROM OLD.global_code"
    previous_changed = (
        "1 = 1"
        if insert
        else "NEW.previous_global_code IS DISTINCT FROM OLD.previous_global_code"
    )
    graph_changed = (
        "1 = 1"
        if insert
        else (
            "(NEW.merged_into_id IS DISTINCT FROM OLD.merged_into_id "
            "OR NEW.organization_id IS DISTINCT FROM OLD.organization_id)"
        )
    )
    return (
        _graph_sql(qualified=qualified)
        + f"""
    SELECT 1 WHERE EXISTS (
            SELECT 1 FROM claims a JOIN claims b
              ON a.code = b.code
             AND a.organization_id = b.organization_id
             AND a.box_id <> b.box_id
            LEFT JOIN canonical ca ON ca.root = a.box_id
            LEFT JOIN canonical cb ON cb.root = b.box_id
            WHERE (ca.terminal IS NULL OR cb.terminal IS NULL OR ca.terminal <> cb.terminal)
            AND ((a.box_id = NEW.id AND (
                ({changed} AND a.code = NEW.global_code)
                OR ({previous_changed} AND a.code = NEW.previous_global_code)))
                OR ({graph_changed} AND EXISTS (
                    SELECT 1 FROM ancestry WHERE root = a.box_id AND id = NEW.id)))
        )
        OR ({graph_changed} AND EXISTS (
            SELECT 1 FROM {alias} a JOIN ancestry p ON p.root = a.box_id
            LEFT JOIN canonical c ON c.root = a.box_id
            WHERE p.id = NEW.id AND c.terminal IS NULL
        ))
    """
    )


def _box_needs_check(*, insert, qualified):
    box = "public.cultures_box" if qualified else "cultures_box"
    alias = (
        "public.cultures_boxlocalidalias" if qualified else "cultures_boxlocalidalias"
    )
    current = "1 = 1" if insert else "NEW.global_code IS DISTINCT FROM OLD.global_code"
    previous = (
        "1 = 1"
        if insert
        else "NEW.previous_global_code IS DISTINCT FROM OLD.previous_global_code"
    )
    graph = (
        "0 = 1"
        if insert
        else (
            "(NEW.merged_into_id IS DISTINCT FROM OLD.merged_into_id "
            "OR NEW.organization_id IS DISTINCT FROM OLD.organization_id)"
        )
    )
    return f"""(({current}) AND (
        EXISTS (SELECT 1 FROM {box} WHERE organization_id = NEW.organization_id
                AND previous_global_code = NEW.global_code AND id <> NEW.id)
        OR EXISTS (SELECT 1 FROM {alias} WHERE organization_id = NEW.organization_id
                   AND code = NEW.global_code)
    )) OR (({previous}) AND NEW.previous_global_code <> '') OR ({graph})"""


def _pg_function(name, body):
    return (
        f"CREATE OR REPLACE FUNCTION public.{name}() RETURNS trigger "
        f"LANGUAGE plpgsql {FUNCTION_CONFIG} AS $$\n{body}\n$$;"
    )


def _install_scoped_guards(apps, schema_editor):
    vendor = schema_editor.connection.vendor
    if vendor == "postgresql":
        for name, table, event, query in (
            (
                "validate_box_local_id_alias",
                "cultures_boxlocalidalias",
                "INSERT",
                _alias_invalid(qualified=True),
            ),
            (
                "validate_box_local_id_insert",
                "cultures_box",
                "INSERT",
                _box_invalid(insert=True, qualified=True),
            ),
            (
                "validate_box_local_id_update",
                "cultures_box",
                "UPDATE",
                _box_invalid(insert=False, qualified=True),
            ),
        ):
            needs_check = (
                "TRUE"
                if table == "cultures_boxlocalidalias"
                else _box_needs_check(insert=event == "INSERT", qualified=True)
            )
            body = f"""
            BEGIN
                IF {needs_check} THEN
                    IF EXISTS ({query}) THEN
                        RAISE EXCEPTION 'Local ID is reserved or its source identity is unresolved'
                            USING ERRCODE = '23514';
                    END IF;
                END IF;
                RETURN NEW;
            END;"""
            schema_editor.execute(_pg_function(name, body), params=None)
    elif vendor == "sqlite":
        original = import_module("apps.cultures.migrations.0023_box_local_id_alias")
        original.remove_guards(apps, schema_editor)
        for event in ("UPDATE", "DELETE"):
            schema_editor.execute(
                f"""CREATE TRIGGER immutable_box_local_id_alias_{event.lower()}
                BEFORE {event} ON cultures_boxlocalidalias
                BEGIN SELECT RAISE(ABORT, 'Box Local ID aliases are immutable'); END;"""
            )
        for name, table, event, query in (
            (
                "validate_box_local_id_alias",
                "cultures_boxlocalidalias",
                "INSERT",
                _alias_invalid(qualified=False),
            ),
            (
                "validate_box_local_id_insert",
                "cultures_box",
                "INSERT",
                _box_invalid(insert=True, qualified=False),
            ),
            (
                "validate_box_local_id_update",
                "cultures_box",
                "UPDATE OF global_code, previous_global_code, merged_into_id, organization_id",
                _box_invalid(insert=False, qualified=False),
            ),
        ):
            needs_check = (
                "1 = 1"
                if table == "cultures_boxlocalidalias"
                else _box_needs_check(insert=event == "INSERT", qualified=False)
            )
            schema_editor.execute(
                f"""CREATE TRIGGER {name} AFTER {event} ON {table}
                WHEN CASE WHEN {needs_check} THEN EXISTS ({query}) ELSE 0 END
                BEGIN SELECT RAISE(ABORT, 'Local ID is reserved or its source identity is unresolved'); END;"""
            )
        schema_editor.execute(
            f"""CREATE TRIGGER protect_box_alias_organization BEFORE UPDATE OF organization_id
            ON cultures_box WHEN NEW.organization_id IS NOT OLD.organization_id
            AND EXISTS ({original.INCOMING_ALIAS})
            BEGIN SELECT RAISE(ABORT, 'An alias source organization is permanent'); END;"""
        )
    else:
        raise RuntimeError(
            "Per-institution Local ID guards require PostgreSQL or SQLite."
        )


def _restore_global_guards(apps, schema_editor):
    vendor = schema_editor.connection.vendor
    if vendor == "postgresql":
        hardening = import_module(
            "apps.cultures.migrations.0024_local_id_guard_search_path"
        )
        definitions = hardening.hardened_definitions()
        for name in (
            "validate_box_local_id_alias",
            "validate_box_local_id_insert",
            "validate_box_local_id_update",
        ):
            schema_editor.execute(
                hardening._function(name, definitions[name]), params=None
            )
    elif vendor == "sqlite":
        original = import_module("apps.cultures.migrations.0023_box_local_id_alias")
        original.remove_guards(apps, schema_editor)
        original.install_guards(apps, schema_editor)


def _sync_box_1902_apply_if_present(apps, schema_editor):
    """If the one-off Box 1902 apply function is still installed, update its SQL."""
    if schema_editor.connection.vendor != "postgresql":
        return
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            "SELECT to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
        )
        oid = cursor.fetchone()[0]
        if oid is None:
            return
        cursor.execute("SELECT prosrc FROM pg_catalog.pg_proc WHERE oid = %s", [oid])
        current_src = cursor.fetchone()[0]
    from apps.measurements import box_1902_sql

    if current_src != box_1902_sql.EXPECTED_DEFINITIONS["public.box_1902_apply_v2"]:
        schema_editor.execute(box_1902_sql.APPLY_SQL, params=None)


def _drop_sqlite_triggers_before_rebuild(apps, schema_editor):
    if schema_editor.connection.vendor != "sqlite":
        return
    original = import_module("apps.cultures.migrations.0023_box_local_id_alias")
    original.remove_guards(apps, schema_editor)


def _pg_single_column_unique_constraints(cursor, table, column):
    cursor.execute(
        """
        SELECT con.conname
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
        JOIN pg_catalog.pg_namespace nsp ON nsp.oid = rel.relnamespace
        WHERE nsp.nspname = 'public'
          AND rel.relname = %s
          AND con.contype = 'u'
          AND array_length(con.conkey, 1) = 1
          AND (
              SELECT attname FROM pg_catalog.pg_attribute
              WHERE attrelid = rel.oid AND attnum = con.conkey[1]
          ) = %s
        """,
        [table, column],
    )
    return [row[0] for row in cursor.fetchall()]


def _pg_drop_like_indexes(schema_editor, table, column):
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            """
            SELECT idx.relname
            FROM pg_catalog.pg_index i
            JOIN pg_catalog.pg_class tbl ON tbl.oid = i.indrelid
            JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
            JOIN pg_catalog.pg_namespace nsp ON nsp.oid = tbl.relnamespace
            WHERE nsp.nspname = 'public'
              AND tbl.relname = %s
              AND idx.relname LIKE %s
            """,
            [table, f"{table}_{column}_%_like"],
        )
        names = [row[0] for row in cursor.fetchall()]
    for name in names:
        schema_editor.execute(
            f"DROP INDEX CONCURRENTLY IF EXISTS {schema_editor.quote_name(name)}"
        )


def _pg_add_unique_concurrently(schema_editor, table, name, columns):
    cols = ", ".join(schema_editor.quote_name(col) for col in columns)
    q_table = schema_editor.quote_name(table)
    q_name = schema_editor.quote_name(name)
    schema_editor.execute(
        f"CREATE UNIQUE INDEX CONCURRENTLY {q_name} ON {q_table} ({cols})"
    )
    schema_editor.execute(
        f"ALTER TABLE {q_table} ADD CONSTRAINT {q_name} UNIQUE USING INDEX {q_name}"
    )


def _pg_drop_unique_constraint(schema_editor, table, name):
    q_table = schema_editor.quote_name(table)
    q_name = schema_editor.quote_name(name)
    schema_editor.execute(f"ALTER TABLE {q_table} DROP CONSTRAINT IF EXISTS {q_name}")


def _pg_add_fk_not_valid(schema_editor, table, column, constraint_name):
    q_table = schema_editor.quote_name(table)
    q_col = schema_editor.quote_name(column)
    q_name = schema_editor.quote_name(constraint_name)
    schema_editor.execute(f"ALTER TABLE {q_table} ADD COLUMN {q_col} bigint NULL")
    schema_editor.execute(
        f"ALTER TABLE {q_table} ADD CONSTRAINT {q_name} "
        f'FOREIGN KEY ({q_col}) REFERENCES "organizations_organization" ("id") '
        "DEFERRABLE INITIALLY DEFERRED NOT VALID"
    )


def _pg_validate_and_set_not_null(schema_editor, table, column, constraint_name):
    q_table = schema_editor.quote_name(table)
    q_col = schema_editor.quote_name(column)
    q_name = schema_editor.quote_name(constraint_name)
    check_name = schema_editor.quote_name(f"{table}_{column}_not_null_check")
    schema_editor.execute(f"ALTER TABLE {q_table} VALIDATE CONSTRAINT {q_name}")
    schema_editor.execute(
        f"ALTER TABLE {q_table} ADD CONSTRAINT {check_name} "
        f"CHECK ({q_col} IS NOT NULL) NOT VALID"
    )
    schema_editor.execute(f"ALTER TABLE {q_table} VALIDATE CONSTRAINT {check_name}")
    schema_editor.execute(f"ALTER TABLE {q_table} ALTER COLUMN {q_col} SET NOT NULL")
    schema_editor.execute(f"ALTER TABLE {q_table} DROP CONSTRAINT {check_name}")


# --- Box.global_code ---


def _box_constraint():
    return models.UniqueConstraint(
        fields=["organization", "global_code"],
        name="unique_box_global_code_per_organization",
    )


def migrate_box_global_code_forward(apps, schema_editor):
    alias = schema_editor.connection.alias
    Box = apps.get_model("cultures", "Box")
    dup = (
        Box.objects.using(alias)
        .values("organization_id", "global_code")
        .annotate(row_count=models.Count("pk"))
        .filter(row_count__gt=1)
        .order_by("organization_id", "global_code")
        .first()
    )
    if dup is not None:
        raise RuntimeError(
            "Cannot add unique_box_global_code_per_organization: "
            f"organization_id={dup['organization_id']}, global_code={dup['global_code']!r} "
            f"has {dup['row_count']} rows."
        )
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_box",
            "unique_box_global_code_per_organization",
            ("organization_id", "global_code"),
        )
        with schema_editor.connection.cursor() as cursor:
            old_constraints = _pg_single_column_unique_constraints(
                cursor, "cultures_box", "global_code"
            )
        for name in old_constraints:
            _pg_drop_unique_constraint(schema_editor, "cultures_box", name)
        _pg_drop_like_indexes(schema_editor, "cultures_box", "global_code")
    else:
        old_field = models.CharField(max_length=100, unique=True)
        old_field.set_attributes_from_name("global_code")
        old_field.model = Box
        new_field = models.CharField(max_length=100)
        new_field.set_attributes_from_name("global_code")
        new_field.model = Box
        schema_editor.alter_field(Box, old_field, new_field)
        schema_editor.add_constraint(Box, _box_constraint())


def migrate_box_global_code_reverse(apps, schema_editor):
    Box = apps.get_model("cultures", "Box")
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_box",
            "cultures_box_global_code_key",
            ("global_code",),
        )
        _pg_drop_unique_constraint(
            schema_editor, "cultures_box", "unique_box_global_code_per_organization"
        )
    else:
        schema_editor.remove_constraint(Box, _box_constraint())
        old_field = models.CharField(max_length=100)
        old_field.set_attributes_from_name("global_code")
        old_field.model = Box
        new_field = models.CharField(max_length=100, unique=True)
        new_field.set_attributes_from_name("global_code")
        new_field.model = Box
        schema_editor.alter_field(Box, old_field, new_field)


# --- BoxLocalIdAlias ---


def _alias_constraint():
    return models.UniqueConstraint(
        fields=["organization", "code"],
        name="unique_box_local_id_alias_per_organization",
    )


def migrate_box_local_id_alias_forward(apps, schema_editor):
    Alias = apps.get_model("cultures", "BoxLocalIdAlias")
    Organization = apps.get_model("organizations", "Organization")
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_fk_not_valid(
            schema_editor,
            "cultures_boxlocalidalias",
            "organization_id",
            "cultures_boxlocalidalias_organization_id_fk",
        )
        # Temporarily drop the immutability trigger for the deterministic backfill
        # from cultures_box.organization_id, then restore it immediately.
        schema_editor.execute(
            "DROP TRIGGER immutable_box_local_id_aliases ON public.cultures_boxlocalidalias"
        )
        try:
            schema_editor.execute(
                """
                UPDATE public.cultures_boxlocalidalias a
                SET organization_id = b.organization_id
                FROM public.cultures_box b
                WHERE b.id = a.box_id
                """
            )
        finally:
            schema_editor.execute(
                """
                CREATE TRIGGER immutable_box_local_id_aliases
                BEFORE UPDATE OR DELETE ON public.cultures_boxlocalidalias
                FOR EACH ROW EXECUTE FUNCTION public.immutable_box_local_id_aliases()
                """
            )
        with schema_editor.connection.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM public.cultures_boxlocalidalias WHERE organization_id IS NULL LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise RuntimeError(
                    "BoxLocalIdAlias backfill left a NULL organization_id."
                )
            cursor.execute(
                """
                SELECT organization_id, code, count(*)
                FROM public.cultures_boxlocalidalias
                GROUP BY organization_id, code
                HAVING count(*) > 1
                LIMIT 1
                """
            )
            dup = cursor.fetchone()
            if dup is not None:
                raise RuntimeError(
                    "Cannot add unique_box_local_id_alias_per_organization: "
                    f"organization_id={dup[0]}, code={dup[1]!r} has {dup[2]} rows."
                )
        _pg_validate_and_set_not_null(
            schema_editor,
            "cultures_boxlocalidalias",
            "organization_id",
            "cultures_boxlocalidalias_organization_id_fk",
        )
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_boxlocalidalias",
            "unique_box_local_id_alias_per_organization",
            ("organization_id", "code"),
        )
        with schema_editor.connection.cursor() as cursor:
            old_constraints = _pg_single_column_unique_constraints(
                cursor, "cultures_boxlocalidalias", "code"
            )
        for name in old_constraints:
            _pg_drop_unique_constraint(schema_editor, "cultures_boxlocalidalias", name)
        _pg_drop_like_indexes(schema_editor, "cultures_boxlocalidalias", "code")
    else:
        nullable_org = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            null=True,
            editable=False,
            db_index=False,
            related_name="box_local_id_aliases",
        )
        nullable_org.set_attributes_from_name("organization")
        nullable_org.model = Alias
        schema_editor.add_field(Alias, nullable_org)
        schema_editor.execute(
            """
            UPDATE cultures_boxlocalidalias
            SET organization_id = (
                SELECT organization_id FROM cultures_box
                WHERE cultures_box.id = cultures_boxlocalidalias.box_id
            )
            """
        )
        with schema_editor.connection.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM cultures_boxlocalidalias WHERE organization_id IS NULL LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise RuntimeError(
                    "BoxLocalIdAlias backfill left a NULL organization_id."
                )
        non_null_org = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            editable=False,
            db_index=False,
            related_name="box_local_id_aliases",
        )
        non_null_org.set_attributes_from_name("organization")
        non_null_org.model = Alias
        schema_editor.alter_field(Alias, nullable_org, non_null_org)
        old_code = models.CharField(max_length=100, unique=True, editable=False)
        old_code.set_attributes_from_name("code")
        old_code.model = Alias
        new_code = models.CharField(max_length=100, editable=False)
        new_code.set_attributes_from_name("code")
        new_code.model = Alias
        schema_editor.alter_field(Alias, old_code, new_code)
        schema_editor.add_constraint(Alias, _alias_constraint())


def migrate_box_local_id_alias_reverse(apps, schema_editor):
    Alias = apps.get_model("cultures", "BoxLocalIdAlias")
    Organization = apps.get_model("organizations", "Organization")
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_boxlocalidalias",
            "cultures_boxlocalidalias_code_key",
            ("code",),
        )
        _pg_drop_unique_constraint(
            schema_editor,
            "cultures_boxlocalidalias",
            "unique_box_local_id_alias_per_organization",
        )
        schema_editor.execute(
            'ALTER TABLE "cultures_boxlocalidalias" '
            'DROP CONSTRAINT IF EXISTS "cultures_boxlocalidalias_organization_id_fk"'
        )
        schema_editor.execute(
            'ALTER TABLE "cultures_boxlocalidalias" DROP COLUMN "organization_id"'
        )
    else:
        schema_editor.remove_constraint(Alias, _alias_constraint())
        old_code = models.CharField(max_length=100, editable=False)
        old_code.set_attributes_from_name("code")
        old_code.model = Alias
        new_code = models.CharField(max_length=100, unique=True, editable=False)
        new_code.set_attributes_from_name("code")
        new_code.model = Alias
        schema_editor.alter_field(Alias, old_code, new_code)
        org_field = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            editable=False,
            db_index=False,
            related_name="box_local_id_aliases",
        )
        org_field.set_attributes_from_name("organization")
        org_field.model = Alias
        schema_editor.remove_field(Alias, org_field)


# --- BoxCodeNamespace ---


def _namespace_constraint():
    return models.UniqueConstraint(
        fields=["organization", "namespace"],
        name="unique_box_code_namespace_per_organization",
    )


def _namespace_owner_map(apps, alias):
    """Map each existing BoxCodeNamespace row to its owning organization_id(s)."""
    Organization = apps.get_model("organizations", "Organization")
    Box = apps.get_model("cultures", "Box")
    Alias = apps.get_model("cultures", "BoxLocalIdAlias")
    Strain = apps.get_model("taxonomy", "Strain")

    org_ids = sorted(Organization.objects.using(alias).values_list("pk", flat=True))
    namespaces = list(
        apps.get_model("cultures", "BoxCodeNamespace")
        .objects.using(alias)
        .order_by("pk")
        .values_list("pk", "namespace", "high_water")
    )
    if not namespaces:
        return [], {}

    # Collect known organization_ids per namespace prefix from boxes, aliases, and owned strains.
    owners = {ns: set() for _, ns, _ in namespaces}
    box_rows = list(
        Box.objects.using(alias).values_list(
            "organization_id", "global_code", "previous_global_code"
        )
    )
    alias_rows = list(
        Alias.objects.using(alias).values_list("box__organization_id", "code")
    )
    strain_rows = list(
        Strain.objects.using(alias)
        .filter(organization__isnull=False, code__in=list(owners))
        .values_list("organization_id", "code")
    )
    for org_id, code in strain_rows:
        owners[code].add(org_id)
    for _, ns, _ in namespaces:
        prefix = f"{ns}."
        for org_id, current_code, prev_code in box_rows:
            if current_code.startswith(prefix) or (
                prev_code and prev_code.startswith(prefix)
            ):
                owners[ns].add(org_id)
        for org_id, alias_code in alias_rows:
            if alias_code.startswith(prefix):
                owners[ns].add(org_id)

    assignments = {}
    for pk, ns, high_water in namespaces:
        matched = sorted(owners[ns])
        if not matched:
            if len(org_ids) == 1:
                matched = [org_ids[0]]
            else:
                raise RuntimeError(
                    f"Cannot attribute BoxCodeNamespace {ns!r} (id={pk}) unambiguously "
                    f"across {len(org_ids)} organizations."
                )
        assignments[pk] = (ns, high_water, matched)
    return namespaces, assignments


def migrate_box_code_namespace_forward(apps, schema_editor):
    alias = schema_editor.connection.alias
    Namespace = apps.get_model("cultures", "BoxCodeNamespace")
    Organization = apps.get_model("organizations", "Organization")
    namespaces, assignments = _namespace_owner_map(apps, alias)

    if schema_editor.connection.vendor == "postgresql":
        _pg_add_fk_not_valid(
            schema_editor,
            "cultures_boxcodenamespace",
            "organization_id",
            "cultures_boxcodenamespace_organization_id_fk",
        )
        # Drop old global unique constraint before cloning any multi-org namespace rows.
        with schema_editor.connection.cursor() as cursor:
            old_constraints = _pg_single_column_unique_constraints(
                cursor, "cultures_boxcodenamespace", "namespace"
            )
            for pk, (ns, high_water, org_ids) in assignments.items():
                cursor.execute(
                    "UPDATE public.cultures_boxcodenamespace SET organization_id = %s WHERE id = %s",
                    [org_ids[0], pk],
                )
        for name in old_constraints:
            _pg_drop_unique_constraint(schema_editor, "cultures_boxcodenamespace", name)
        _pg_drop_like_indexes(schema_editor, "cultures_boxcodenamespace", "namespace")
        with schema_editor.connection.cursor() as cursor:
            for pk, (ns, high_water, org_ids) in assignments.items():
                for extra_org_id in org_ids[1:]:
                    cursor.execute(
                        "INSERT INTO public.cultures_boxcodenamespace (organization_id, namespace, high_water) "
                        "VALUES (%s, %s, %s)",
                        [extra_org_id, ns, high_water],
                    )
            cursor.execute(
                "SELECT 1 FROM public.cultures_boxcodenamespace WHERE organization_id IS NULL LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise RuntimeError(
                    "BoxCodeNamespace backfill left a NULL organization_id."
                )
            cursor.execute(
                """
                SELECT organization_id, namespace, count(*)
                FROM public.cultures_boxcodenamespace
                GROUP BY organization_id, namespace
                HAVING count(*) > 1
                LIMIT 1
                """
            )
            dup = cursor.fetchone()
            if dup is not None:
                raise RuntimeError(
                    "Cannot add unique_box_code_namespace_per_organization: "
                    f"organization_id={dup[0]}, namespace={dup[1]!r} has {dup[2]} rows."
                )
        _pg_validate_and_set_not_null(
            schema_editor,
            "cultures_boxcodenamespace",
            "organization_id",
            "cultures_boxcodenamespace_organization_id_fk",
        )
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_boxcodenamespace",
            "unique_box_code_namespace_per_organization",
            ("organization_id", "namespace"),
        )
    else:
        nullable_org = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            null=True,
            db_index=False,
            related_name="box_code_namespaces",
        )
        nullable_org.set_attributes_from_name("organization")
        nullable_org.model = Namespace
        schema_editor.add_field(Namespace, nullable_org)
        old_ns = models.CharField(max_length=100, unique=True)
        old_ns.set_attributes_from_name("namespace")
        old_ns.model = Namespace
        new_ns = models.CharField(max_length=100)
        new_ns.set_attributes_from_name("namespace")
        new_ns.model = Namespace
        schema_editor.alter_field(Namespace, old_ns, new_ns)
        with schema_editor.connection.cursor() as cursor:
            for pk, (ns, high_water, org_ids) in assignments.items():
                cursor.execute(
                    "UPDATE cultures_boxcodenamespace SET organization_id = %s WHERE id = %s",
                    [org_ids[0], pk],
                )
                for extra_org_id in org_ids[1:]:
                    cursor.execute(
                        "INSERT INTO cultures_boxcodenamespace (organization_id, namespace, high_water) "
                        "VALUES (%s, %s, %s)",
                        [extra_org_id, ns, high_water],
                    )
        non_null_org = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            db_index=False,
            related_name="box_code_namespaces",
        )
        non_null_org.set_attributes_from_name("organization")
        non_null_org.model = Namespace
        schema_editor.alter_field(Namespace, nullable_org, non_null_org)
        schema_editor.add_constraint(Namespace, _namespace_constraint())


def migrate_box_code_namespace_reverse(apps, schema_editor):
    Namespace = apps.get_model("cultures", "BoxCodeNamespace")
    Organization = apps.get_model("organizations", "Organization")
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_boxcodenamespace",
            "cultures_boxcodenamespace_namespace_key",
            ("namespace",),
        )
        _pg_drop_unique_constraint(
            schema_editor,
            "cultures_boxcodenamespace",
            "unique_box_code_namespace_per_organization",
        )
        schema_editor.execute(
            'ALTER TABLE "cultures_boxcodenamespace" '
            'DROP CONSTRAINT IF EXISTS "cultures_boxcodenamespace_organization_id_fk"'
        )
        schema_editor.execute(
            'ALTER TABLE "cultures_boxcodenamespace" DROP COLUMN "organization_id"'
        )
    else:
        schema_editor.remove_constraint(Namespace, _namespace_constraint())
        old_ns = models.CharField(max_length=100)
        old_ns.set_attributes_from_name("namespace")
        old_ns.model = Namespace
        new_ns = models.CharField(max_length=100, unique=True)
        new_ns.set_attributes_from_name("namespace")
        new_ns.model = Namespace
        schema_editor.alter_field(Namespace, old_ns, new_ns)
        org_field = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            db_index=False,
            related_name="box_code_namespaces",
        )
        org_field.set_attributes_from_name("organization")
        org_field.model = Namespace
        schema_editor.remove_field(Namespace, org_field)


# --- IdentificationTag ---


def _tag_constraint():
    return models.UniqueConstraint(
        fields=["organization", "code"],
        name="unique_identification_tag_code_per_organization",
    )


def migrate_identification_tag_forward(apps, schema_editor):
    Tag = apps.get_model("cultures", "IdentificationTag")
    Organization = apps.get_model("organizations", "Organization")
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_fk_not_valid(
            schema_editor,
            "cultures_identificationtag",
            "organization_id",
            "cultures_identificationtag_organization_id_fk",
        )
        schema_editor.execute(
            """
            UPDATE public.cultures_identificationtag t
            SET organization_id = COALESCE(
                (SELECT b.organization_id FROM public.cultures_box b WHERE b.id = t.box_id),
                (SELECT z.organization_id FROM public.cultures_thermalzone z WHERE z.id = t.thermal_zone_id)
            )
            """
        )
        with schema_editor.connection.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM public.cultures_identificationtag WHERE organization_id IS NULL LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise RuntimeError(
                    "IdentificationTag backfill left a NULL organization_id."
                )
            cursor.execute(
                """
                SELECT organization_id, code, count(*)
                FROM public.cultures_identificationtag
                GROUP BY organization_id, code
                HAVING count(*) > 1
                LIMIT 1
                """
            )
            dup = cursor.fetchone()
            if dup is not None:
                raise RuntimeError(
                    "Cannot add unique_identification_tag_code_per_organization: "
                    f"organization_id={dup[0]}, code={dup[1]!r} has {dup[2]} rows."
                )
        _pg_validate_and_set_not_null(
            schema_editor,
            "cultures_identificationtag",
            "organization_id",
            "cultures_identificationtag_organization_id_fk",
        )
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_identificationtag",
            "unique_identification_tag_code_per_organization",
            ("organization_id", "code"),
        )
        with schema_editor.connection.cursor() as cursor:
            old_constraints = _pg_single_column_unique_constraints(
                cursor, "cultures_identificationtag", "code"
            )
        for name in old_constraints:
            _pg_drop_unique_constraint(
                schema_editor, "cultures_identificationtag", name
            )
        _pg_drop_like_indexes(schema_editor, "cultures_identificationtag", "code")
    else:
        nullable_org = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            null=True,
            db_index=False,
            related_name="identification_tags",
        )
        nullable_org.set_attributes_from_name("organization")
        nullable_org.model = Tag
        schema_editor.add_field(Tag, nullable_org)
        schema_editor.execute(
            """
            UPDATE cultures_identificationtag
            SET organization_id = COALESCE(
                (SELECT organization_id FROM cultures_box WHERE cultures_box.id = cultures_identificationtag.box_id),
                (SELECT organization_id FROM cultures_thermalzone WHERE cultures_thermalzone.id = cultures_identificationtag.thermal_zone_id)
            )
            """
        )
        with schema_editor.connection.cursor() as cursor:
            cursor.execute(
                "SELECT 1 FROM cultures_identificationtag WHERE organization_id IS NULL LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise RuntimeError(
                    "IdentificationTag backfill left a NULL organization_id."
                )
        non_null_org = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            db_index=False,
            related_name="identification_tags",
        )
        non_null_org.set_attributes_from_name("organization")
        non_null_org.model = Tag
        schema_editor.alter_field(Tag, nullable_org, non_null_org)
        old_code = models.CharField(max_length=160, unique=True)
        old_code.set_attributes_from_name("code")
        old_code.model = Tag
        new_code = models.CharField(max_length=160)
        new_code.set_attributes_from_name("code")
        new_code.model = Tag
        schema_editor.alter_field(Tag, old_code, new_code)
        schema_editor.add_constraint(Tag, _tag_constraint())


def migrate_identification_tag_reverse(apps, schema_editor):
    Tag = apps.get_model("cultures", "IdentificationTag")
    Organization = apps.get_model("organizations", "Organization")
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_unique_concurrently(
            schema_editor,
            "cultures_identificationtag",
            "cultures_identificationtag_code_key",
            ("code",),
        )
        _pg_drop_unique_constraint(
            schema_editor,
            "cultures_identificationtag",
            "unique_identification_tag_code_per_organization",
        )
        schema_editor.execute(
            'ALTER TABLE "cultures_identificationtag" '
            'DROP CONSTRAINT IF EXISTS "cultures_identificationtag_organization_id_fk"'
        )
        schema_editor.execute(
            'ALTER TABLE "cultures_identificationtag" DROP COLUMN "organization_id"'
        )
    else:
        schema_editor.remove_constraint(Tag, _tag_constraint())
        old_code = models.CharField(max_length=160)
        old_code.set_attributes_from_name("code")
        old_code.model = Tag
        new_code = models.CharField(max_length=160, unique=True)
        new_code.set_attributes_from_name("code")
        new_code.model = Tag
        schema_editor.alter_field(Tag, old_code, new_code)
        org_field = models.ForeignKey(
            to=Organization,
            on_delete=django.db.models.deletion.PROTECT,
            db_index=False,
            related_name="identification_tags",
        )
        org_field.set_attributes_from_name("organization")
        org_field.model = Tag
        schema_editor.remove_field(Tag, org_field)


def refuse_lossy_reverse(apps, schema_editor):
    alias = schema_editor.connection.alias
    checks = (
        ("Box", "global_code"),
        ("BoxLocalIdAlias", "code"),
        ("BoxCodeNamespace", "namespace"),
        ("IdentificationTag", "code"),
    )
    for model_name, field_name in checks:
        model = apps.get_model("cultures", model_name)
        duplicate = (
            model.objects.using(alias)
            .values(field_name)
            .annotate(row_count=models.Count("pk"))
            .filter(row_count__gt=1)
            .order_by(field_name)
            .first()
        )
        if duplicate is not None:
            raise IrreversibleError(
                f"Cannot restore global uniqueness on {model_name}.{field_name}: "
                f"value {duplicate[field_name]!r} is shared by {duplicate['row_count']} rows "
                "across institutions."
            )


class Migration(migrations.Migration):
    atomic = False

    dependencies = [
        ("cultures", "0035_box_movement_history_revision"),
        ("organizations", "0001_initial"),
        ("taxonomy", "0004_strain_organization"),
    ]

    operations = [
        migrations.RunPython(
            _drop_sqlite_triggers_before_rebuild,
            _restore_global_guards,
        ),
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunPython(
                    migrate_box_global_code_forward,
                    migrate_box_global_code_reverse,
                ),
            ],
            state_operations=[
                migrations.AlterField(
                    model_name="box",
                    name="global_code",
                    field=models.CharField(max_length=100),
                ),
                migrations.AddConstraint(
                    model_name="box",
                    constraint=_box_constraint(),
                ),
            ],
        ),
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunPython(
                    migrate_box_local_id_alias_forward,
                    migrate_box_local_id_alias_reverse,
                ),
            ],
            state_operations=[
                migrations.AddField(
                    model_name="boxlocalidalias",
                    name="organization",
                    field=models.ForeignKey(
                        db_index=False,
                        editable=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="box_local_id_aliases",
                        to="organizations.organization",
                    ),
                ),
                migrations.AlterField(
                    model_name="boxlocalidalias",
                    name="code",
                    field=models.CharField(editable=False, max_length=100),
                ),
                migrations.AddConstraint(
                    model_name="boxlocalidalias",
                    constraint=_alias_constraint(),
                ),
            ],
        ),
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunPython(
                    migrate_box_code_namespace_forward,
                    migrate_box_code_namespace_reverse,
                ),
            ],
            state_operations=[
                migrations.AddField(
                    model_name="boxcodenamespace",
                    name="organization",
                    field=models.ForeignKey(
                        db_index=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="box_code_namespaces",
                        to="organizations.organization",
                    ),
                ),
                migrations.AlterField(
                    model_name="boxcodenamespace",
                    name="namespace",
                    field=models.CharField(max_length=100),
                ),
                migrations.AddConstraint(
                    model_name="boxcodenamespace",
                    constraint=_namespace_constraint(),
                ),
            ],
        ),
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunPython(
                    migrate_identification_tag_forward,
                    migrate_identification_tag_reverse,
                ),
            ],
            state_operations=[
                migrations.AddField(
                    model_name="identificationtag",
                    name="organization",
                    field=models.ForeignKey(
                        db_index=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="identification_tags",
                        to="organizations.organization",
                    ),
                ),
                migrations.AlterField(
                    model_name="identificationtag",
                    name="code",
                    field=models.CharField(max_length=160),
                ),
                migrations.AddConstraint(
                    model_name="identificationtag",
                    constraint=_tag_constraint(),
                ),
            ],
        ),
        migrations.RunPython(
            _install_scoped_guards,
            _drop_sqlite_triggers_before_rebuild,
        ),
        migrations.RunPython(
            _sync_box_1902_apply_if_present,
            migrations.RunPython.noop,
        ),
        # Last so it runs first on rollback before any DDL executes.
        migrations.RunPython(migrations.RunPython.noop, refuse_lossy_reverse),
    ]
