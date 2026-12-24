"""Scope Box Local IDs, aliases, code namespaces, and tags per institution.

Replaces the global unique constraints on:
- cultures_box.global_code -> (organization_id, global_code)
- cultures_boxlocalidalias.code -> (organization_id, code)
- cultures_boxcodenamespace.namespace -> (organization_id, namespace)
- cultures_identificationtag.code -> (organization_id, code)

Updates the PostgreSQL/SQLite Local ID validation triggers installed in
cultures.0023/0024 so claims are checked per institution while still rejecting
cross-institution merges, cycles, and mismatched alias institutions.

Runs fully atomically inside one database transaction (everything or nothing)
with a short PostgreSQL ``SET LOCAL lock_timeout`` in both forward and reverse
directions, intended for deployment with the application stopped.
"""

from contextlib import contextmanager
from importlib import import_module
import re

import django.db.models.deletion
from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.operations.base import Operation


FUNCTION_CONFIG = "SET search_path = pg_catalog, pg_temp"
PG_LOCK_TIMEOUT = "2s"


def _set_pg_lock_timeout(apps, schema_editor):
    if schema_editor.connection.vendor != "postgresql":
        return
    if not schema_editor.connection.in_atomic_block:
        raise RuntimeError("cultures.0038 must run inside a database transaction.")
    schema_editor.execute(f"SET LOCAL lock_timeout = '{PG_LOCK_TIMEOUT}'")


@contextmanager
def _sqlite_suspend_triggers(schema_editor):
    """Preserve unrelated SQLite triggers across Django table rebuilds.

    SQLite re-validates every database trigger during ALTER TABLE ... RENAME TO
    and drops triggers attached to a rebuilt table. Saving and replaying their
    exact definitions keeps every trigger from earlier migrations intact.
    """
    if schema_editor.connection.vendor != "sqlite":
        yield
        return
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            "SELECT name, sql FROM sqlite_master "
            "WHERE type = 'trigger' AND sql IS NOT NULL ORDER BY name"
        )
        saved = list(cursor.fetchall())
    for name, _ in saved:
        schema_editor.execute(f'DROP TRIGGER IF EXISTS "{name}"')
    try:
        yield
    finally:
        for _, sql in saved:
            schema_editor.execute(sql)


class _SqliteSchemaOp(Operation):
    """Apply a standard Django schema op on SQLite; state-only on PostgreSQL.

    PostgreSQL DDL is executed explicitly in the accompanying RunPython
    operations inside the same migration transaction.
    """

    reversible = True

    def __init__(self, inner):
        self.inner = inner

    def state_forwards(self, app_label, state):
        self.inner.state_forwards(app_label, state)

    def database_forwards(self, app_label, schema_editor, from_state, to_state):
        if schema_editor.connection.vendor != "sqlite":
            return
        with _sqlite_suspend_triggers(schema_editor):
            self.inner.database_forwards(app_label, schema_editor, from_state, to_state)

    def database_backwards(self, app_label, schema_editor, from_state, to_state):
        if schema_editor.connection.vendor != "sqlite":
            return
        with _sqlite_suspend_triggers(schema_editor):
            self.inner.database_backwards(
                app_label, schema_editor, from_state, to_state
            )

    def describe(self):
        return f"SQLite schema {self.inner.describe()}"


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


_BOX_1902_APPLY_PROSRC = """

DECLARE
    approved box1902_private.approval_v2%ROWTYPE;
    fresh jsonb; v_before_box jsonb; v_after_box jsonb; observed jsonb;
    changed integer; consumed timestamptz; ns text; suffix bigint;
BEGIN
    PERFORM public.box_1902_lock_v2(actor_id);
    SELECT * INTO STRICT approved FROM box1902_private.approval_v2 a WHERE a.id = 1 FOR UPDATE;
    IF approved.operation <> 'cla_box_1902_preservation_20261109_v2' OR approved.actor_id <> actor_id
       OR approved.plan_hash IS DISTINCT FROM plan_hash
       OR approved.plan_hash <> encode(sha256(convert_to(approved.plan_text, 'UTF8')), 'hex')
       OR approved.consumed_at IS NOT NULL OR approved.expires_at <= clock_timestamp()
       OR approved.expires_at > clock_timestamp() + interval '1 hour' THEN
        RAISE EXCEPTION 'No exact independent live approval' USING ERRCODE = '42501';
    END IF;
    fresh := public.box_1902_manifest_v2();
    IF fresh IS DISTINCT FROM approved.manifest THEN
        RAISE EXCEPTION 'Approved manifest changed' USING ERRCODE = '23514';
    END IF;
    SELECT to_jsonb(b) INTO STRICT v_before_box FROM public.cultures_box b
        WHERE b.id = 1902 AND b.organization_id = 1 AND b.strain_id = 213
          AND b.global_code = 'CLA-JKA-1.009' AND b.local_code = 'CLA-JKA-1.09'
          AND b.status = 'inactive' AND b.box_number = '09'
          AND b.merged_into_id IS NULL AND b.previous_global_code = '';
    IF NOT EXISTS (SELECT 1 FROM public.taxonomy_strain s
        JOIN public.taxonomy_species p ON p.id = s.species_id
        WHERE s.id = 285 AND s.organization_id = 1 AND s.code = 'CLC-JKA-1'
          AND p.id = 164 AND p.scientific_name = 'Chrysaora lactea')
       OR NOT EXISTS (SELECT 1 FROM public.taxonomy_strain s
        JOIN public.taxonomy_species p ON p.id = s.species_id
        WHERE s.id = 213 AND (s.organization_id IS NULL OR s.organization_id = 1)
          AND s.code = 'CLA-JKA-1'
          AND p.id = 131 AND p.scientific_name = 'Cyanea lamarckii') THEN
        RAISE EXCEPTION 'Exact source and target taxonomy required' USING ERRCODE = '23514';
    END IF;
    IF (SELECT array_agg((r->>'id')::bigint ORDER BY (r->>'id')::bigint)
        FROM jsonb_array_elements(fresh->'readings') r)
        IS DISTINCT FROM ARRAY(SELECT generate_series(12173::bigint, 12213::bigint))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(fresh->'readings') r
          WHERE r->>'association_status' IS DISTINCT FROM 'confirmed'
             OR (r->>'iso_year')::int IS DISTINCT FROM 2025
             OR (r->>'iso_week')::int IS DISTINCT FROM (r->>'id')::int - 12161
             OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(fresh->'evidence') e
                 WHERE e->'reading_id' = r->'id'))
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(fresh->'evidence') e
          WHERE e->>'source_sha256' IS DISTINCT FROM '0776396ad12b6479e53755496b0e6c51ec3a2e1ff581c983f84f82fe943b84fa'
             OR e->>'source_file' IS DISTINCT FROM 'Suivi_2025.xlsx'
             OR e->>'sheet' IS DISTINCT FROM 'Semaestomeae'
             OR e->>'source_box' IS DISTINCT FROM 'CLA-JKA-1.09'
             OR (e->>'source_iso_year')::int IS DISTINCT FROM 2025
             OR (e->>'source_iso_week')::int IS DISTINCT FROM (e->>'reading_id')::int - 12161) THEN
        RAISE EXCEPTION 'Exact 41 confirmed readings and original source evidence required' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM public.cultures_box WHERE id <> 1902
        AND organization_id = 1
        AND global_code IN ('CLA-JKA-1.009', 'CLC-JKA-1.009')) THEN
        RAISE EXCEPTION 'Historical code collision' USING ERRCODE = '23514';
    END IF;
    v_after_box := v_before_box || jsonb_build_object('global_code', 'CLC-JKA-1.009', 'strain_id', 285);
    INSERT INTO box1902_private.context_v2
        (approval_id, xid, backend_pid, executor, before_box, after_box)
        VALUES (approved.id, pg_current_xact_id(), pg_backend_pid(), session_user, v_before_box, v_after_box);
    -- Same explicit registration as register_box_code: never lower a high-water mark.
    FOREACH ns IN ARRAY ARRAY['CLA-JKA-1', 'CLC-JKA-1'] LOOP
        suffix := 9;
        INSERT INTO public.cultures_boxcodenamespace (organization_id, namespace, high_water) VALUES (1, ns, suffix)
        ON CONFLICT (organization_id, namespace) DO UPDATE SET high_water = greatest(
            public.cultures_boxcodenamespace.high_water, EXCLUDED.high_water);
    END LOOP;
    UPDATE public.cultures_box SET global_code = 'CLC-JKA-1.009', strain_id = 285
        WHERE id = 1902 AND organization_id = 1;
    GET DIAGNOSTICS changed = ROW_COUNT;
    observed := public.box_1902_manifest_v2();
    IF changed <> 1 OR observed->'box' IS DISTINCT FROM v_after_box
       OR (observed - 'box') IS DISTINCT FROM (fresh - 'box')
       OR NOT EXISTS (SELECT 1 FROM box1902_private.context_v2 c WHERE c.approval_id = approved.id
           AND c.validated AND c.xid = pg_current_xact_id() AND c.backend_pid = pg_backend_pid()
           AND c.executor = session_user AND c.before_box = v_before_box AND c.after_box = v_after_box)
       OR approved.expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'Scientific preservation or trigger acknowledgement failed' USING ERRCODE = '23514';
    END IF;
    consumed := clock_timestamp();
    UPDATE box1902_private.approval_v2 SET consumed_at = consumed WHERE id = approved.id;
    INSERT INTO box1902_private.correction_v2
        (approval_id, operation, actor_id, executor, reason, before_box, after_box, manifest, plan_text, plan_hash, consumed_at)
        VALUES (approved.id, approved.operation, actor_id, session_user, 'Anthony''s explicit product-owner decision, based on laboratory confirmation reported orally to him; not an independently verified laboratory attestation. Correct Box 1902 identity only; preserve scientific history.', v_before_box, v_after_box,
            fresh, approved.plan_text, approved.plan_hash, consumed);
    INSERT INTO public.audit_auditlog
        (organization_id, user_id, action, object_type, object_id, description, metadata, original_values, created_at)
    SELECT 1, actor_id, 'update', event.object_type, event.object_id,
        'Anthony''s explicit product-owner decision, based on laboratory confirmation reported orally to him; not an independently verified laboratory attestation. Correct Box 1902 identity only; preserve scientific history.',
        jsonb_build_object('operation', approved.operation, 'before', v_before_box, 'after', v_after_box,
            'plan_hash', approved.plan_hash, 'reviewed_plan', approved.plan_text::jsonb,
            'reason', 'Anthony''s explicit product-owner decision, based on laboratory confirmation reported orally to him; not an independently verified laboratory attestation. Correct Box 1902 identity only; preserve scientific history.', 'scientific_basis', 'Anthony''s explicit product-owner decision, based on laboratory confirmation reported orally to him; not an independently verified laboratory attestation. Correct Box 1902 identity only; preserve scientific history.',
            'source_species_id', 131, 'actor_id', actor_id, 'approval_id', approved.id),
        v_before_box, consumed
    FROM (VALUES ('box', 'CLC-JKA-1.009'), ('cla_box_1902_correction', '1902')) event(object_type, object_id);
END

"""

_BOX_1902_APPLY_SQL = (
    "CREATE OR REPLACE FUNCTION public.box_1902_apply_v2"
    "(actor_id bigint, plan_hash text) RETURNS void\n"
    "LANGUAGE plpgsql SECURITY DEFINER "
    "SET search_path = pg_catalog, pg_temp SET TimeZone = 'UTC' SET DateStyle = 'ISO, YMD' "
    f"AS $${_BOX_1902_APPLY_PROSRC}$$;"
)


def _sync_box_1902_apply_if_present(apps, schema_editor):
    """If the one-off Box 1902 apply function is still installed, update its SQL."""
    if schema_editor.connection.vendor != "postgresql":
        return
    with schema_editor.connection.cursor() as cursor:
        cursor.execute(
            "SELECT prosrc FROM pg_catalog.pg_proc "
            "WHERE oid = to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
        )
        row = cursor.fetchone()
        if row is None:
            return
        current_src = row[0]
    if current_src != _BOX_1902_APPLY_PROSRC:
        schema_editor.execute(_BOX_1902_APPLY_SQL, params=None)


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
        schema_editor.execute(f"DROP INDEX IF EXISTS {schema_editor.quote_name(name)}")


def _pg_flush_pending_triggers(schema_editor):
    """Flush any deferred constraint/trigger events before ALTER TABLE."""
    schema_editor.execute("SET CONSTRAINTS ALL IMMEDIATE")


def _pg_add_unique_constraint(schema_editor, table, name, columns):
    cols = ", ".join(schema_editor.quote_name(col) for col in columns)
    q_table = schema_editor.quote_name(table)
    q_name = schema_editor.quote_name(name)
    schema_editor.execute(
        f"ALTER TABLE {q_table} ADD CONSTRAINT {q_name} UNIQUE ({cols})"
    )


def _pg_drop_unique_constraint(schema_editor, table, name):
    q_table = schema_editor.quote_name(table)
    q_name = schema_editor.quote_name(name)
    schema_editor.execute(f"ALTER TABLE {q_table} DROP CONSTRAINT IF EXISTS {q_name}")


def _pg_add_nullable_org_column(schema_editor, table, column):
    q_table = schema_editor.quote_name(table)
    q_col = schema_editor.quote_name(column)
    schema_editor.execute(f"ALTER TABLE {q_table} ADD COLUMN {q_col} bigint NULL")


def _pg_finalize_org_column(schema_editor, table, column, constraint_name):
    q_table = schema_editor.quote_name(table)
    q_col = schema_editor.quote_name(column)
    q_name = schema_editor.quote_name(constraint_name)
    _pg_flush_pending_triggers(schema_editor)
    schema_editor.execute(f"ALTER TABLE {q_table} ALTER COLUMN {q_col} SET NOT NULL")
    schema_editor.execute(
        f"ALTER TABLE {q_table} ADD CONSTRAINT {q_name} "
        f'FOREIGN KEY ({q_col}) REFERENCES "organizations_organization" ("id") '
        "DEFERRABLE INITIALLY DEFERRED"
    )


# --- Box.global_code ---


def _box_constraint():
    return models.UniqueConstraint(
        fields=["organization", "global_code"],
        name="unique_box_global_code_per_organization",
    )


def _sqlite_rebuild_box_table(schema_editor, *, global_unique):
    """Rebuild cultures_box on SQLite without rewriting inline column CHECKs.

    Django's SQLite _remake_table turns 0026's inline planned_weekday CHECK
    into a table-level constraint, which breaks 0026's native DROP COLUMN on
    rollback. Replaying sqlite_master's exact CREATE TABLE DDL with only the
    global_code UNIQUE toggle keeps every other column and constraint intact.
    """
    with _sqlite_suspend_triggers(schema_editor):
        with schema_editor.connection.cursor() as cursor:
            cursor.execute("PRAGMA foreign_keys")
            fk_was_on = bool(cursor.fetchone()[0])
            cursor.execute(
                "SELECT sql FROM sqlite_master "
                "WHERE type = 'table' AND name = 'cultures_box'"
            )
            create_sql = cursor.fetchone()[0]
            cursor.execute(
                "SELECT name, sql FROM sqlite_master "
                "WHERE type = 'index' AND tbl_name = 'cultures_box' "
                "AND sql IS NOT NULL ORDER BY name"
            )
            indexes = list(cursor.fetchall())
            cursor.execute("PRAGMA table_info(cultures_box)")
            columns = [row[1] for row in cursor.fetchall()]

        if global_unique:
            old_col = '"global_code" varchar(100) NOT NULL'
            new_col = '"global_code" varchar(100) NOT NULL UNIQUE'
            if new_col not in create_sql:
                if old_col not in create_sql:
                    raise RuntimeError(f"Unexpected cultures_box DDL: {create_sql}")
                create_sql = create_sql.replace(old_col, new_col, 1)
        else:
            old_col = '"global_code" varchar(100) NOT NULL UNIQUE'
            new_col = '"global_code" varchar(100) NOT NULL'
            if old_col not in create_sql:
                raise RuntimeError(f"Unexpected cultures_box DDL: {create_sql}")
            create_sql = create_sql.replace(old_col, new_col, 1)

        temp_create_sql, count = re.subn(
            r'CREATE\s+TABLE\s+"?cultures_box"?',
            'CREATE TABLE "new__cultures_box"',
            create_sql,
            count=1,
            flags=re.IGNORECASE,
        )
        if count != 1:
            raise RuntimeError(f"Unexpected cultures_box table header: {create_sql}")

        quoted_cols = ", ".join(schema_editor.quote_name(col) for col in columns)
        if fk_was_on:
            schema_editor.execute("PRAGMA foreign_keys = OFF")
        try:
            schema_editor.execute("PRAGMA legacy_alter_table = OFF")
            schema_editor.execute(temp_create_sql)
            schema_editor.execute(
                f'INSERT INTO "new__cultures_box" ({quoted_cols}) '
                f'SELECT {quoted_cols} FROM "cultures_box"'
            )
            schema_editor.execute('DROP TABLE "cultures_box"')
            schema_editor.execute(
                'ALTER TABLE "new__cultures_box" RENAME TO "cultures_box"'
            )
            for idx_name, idx_sql in indexes:
                if idx_name == "unique_box_global_code_per_organization":
                    continue
                schema_editor.execute(idx_sql)
            if not global_unique:
                schema_editor.execute(
                    'CREATE UNIQUE INDEX "unique_box_global_code_per_organization" '
                    'ON "cultures_box" ("organization_id", "global_code")'
                )
        finally:
            if fk_was_on:
                schema_editor.execute("PRAGMA foreign_keys = ON")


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
        _pg_add_unique_constraint(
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
        _sqlite_rebuild_box_table(schema_editor, global_unique=False)


def migrate_box_global_code_reverse(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_unique_constraint(
            schema_editor,
            "cultures_box",
            "cultures_box_global_code_key",
            ("global_code",),
        )
        _pg_drop_unique_constraint(
            schema_editor, "cultures_box", "unique_box_global_code_per_organization"
        )
    else:
        _sqlite_rebuild_box_table(schema_editor, global_unique=True)


# --- BoxLocalIdAlias ---


def _alias_constraint():
    return models.UniqueConstraint(
        fields=["organization", "code"],
        name="unique_box_local_id_alias_per_organization",
    )


def migrate_box_local_id_alias_forward(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_nullable_org_column(
            schema_editor,
            "cultures_boxlocalidalias",
            "organization_id",
        )
        # Temporarily drop the immutability trigger for the deterministic backfill
        # from cultures_box.organization_id, flush any deferred constraint trigger
        # events before recreating the trigger, then restore it immediately.
        schema_editor.execute(
            "DROP TRIGGER immutable_box_local_id_aliases ON public.cultures_boxlocalidalias"
        )
        schema_editor.execute(
            """
            UPDATE public.cultures_boxlocalidalias a
            SET organization_id = b.organization_id
            FROM public.cultures_box b
            WHERE b.id = a.box_id
            """
        )
        _pg_flush_pending_triggers(schema_editor)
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
        _pg_finalize_org_column(
            schema_editor,
            "cultures_boxlocalidalias",
            "organization_id",
            "cultures_boxlocalidalias_organization_id_fk",
        )
        _pg_add_unique_constraint(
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
            cursor.execute(
                """
                SELECT organization_id, code, count(*)
                FROM cultures_boxlocalidalias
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


def migrate_box_local_id_alias_reverse(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        _pg_flush_pending_triggers(schema_editor)
        _pg_add_unique_constraint(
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


# --- BoxCodeNamespace ---


def _namespace_constraint():
    return models.UniqueConstraint(
        fields=["organization", "namespace"],
        name="unique_box_code_namespace_per_organization",
    )


def _namespace_owner_map(apps, schema_editor):
    """Map each existing BoxCodeNamespace row to its owning organization_id(s).

    Uses one grouped query per source table (Strain, Box, BoxLocalIdAlias)
    rather than scanning a table per namespace.
    """
    alias = schema_editor.connection.alias
    vendor = schema_editor.connection.vendor
    Organization = apps.get_model("organizations", "Organization")

    org_ids = sorted(Organization.objects.using(alias).values_list("pk", flat=True))
    namespaces = list(
        apps.get_model("cultures", "BoxCodeNamespace")
        .objects.using(alias)
        .order_by("pk")
        .values_list("pk", "namespace", "high_water")
    )
    if not namespaces:
        return [], {}

    owners = {ns: set() for _, ns, _ in namespaces}
    prefix = "public." if vendor == "postgresql" else ""
    with schema_editor.connection.cursor() as cursor:
        # 1. Owned strains whose code equals a namespace (one grouped query).
        cursor.execute(
            f"""
            SELECT n.namespace, s.organization_id
            FROM {prefix}cultures_boxcodenamespace n
            JOIN {prefix}taxonomy_strain s
              ON s.code = n.namespace
            WHERE s.organization_id IS NOT NULL
            GROUP BY n.namespace, s.organization_id
            """
        )
        for ns, org_id in cursor.fetchall():
            owners[ns].add(org_id)

        # 2. Boxes whose global_code or previous_global_code carries a namespace
        # prefix (one grouped scan of cultures_box).
        if vendor == "postgresql":
            cursor.execute(
                """
                WITH box_prefixes AS (
                    SELECT b.organization_id, p.prefix
                    FROM public.cultures_box b
                    CROSS JOIN LATERAL (
                        VALUES
                            (CASE WHEN position('.' in b.global_code) > 0
                                  THEN split_part(b.global_code, '.', 1) END),
                            (CASE WHEN position('.' in b.global_code) > 0
                                  THEN regexp_replace(b.global_code, '\\.[^.]+$', '') END),
                            (CASE WHEN b.previous_global_code <> ''
                                       AND position('.' in b.previous_global_code) > 0
                                  THEN split_part(b.previous_global_code, '.', 1) END),
                            (CASE WHEN b.previous_global_code <> ''
                                       AND position('.' in b.previous_global_code) > 0
                                  THEN regexp_replace(b.previous_global_code, '\\.[^.]+$', '') END)
                    ) AS p(prefix)
                    WHERE p.prefix IS NOT NULL
                    GROUP BY b.organization_id, p.prefix
                )
                SELECT n.namespace, bp.organization_id
                FROM public.cultures_boxcodenamespace n
                JOIN box_prefixes bp ON bp.prefix = n.namespace
                GROUP BY n.namespace, bp.organization_id
                """
            )
            for ns, org_id in cursor.fetchall():
                owners[ns].add(org_id)

            # 3. Aliases whose code carries a namespace prefix (one grouped scan).
            cursor.execute(
                """
                WITH alias_prefixes AS (
                    SELECT b.organization_id, p.prefix
                    FROM public.cultures_boxlocalidalias a
                    JOIN public.cultures_box b ON b.id = a.box_id
                    CROSS JOIN LATERAL (
                        VALUES
                            (CASE WHEN position('.' in a.code) > 0
                                  THEN split_part(a.code, '.', 1) END),
                            (CASE WHEN position('.' in a.code) > 0
                                  THEN regexp_replace(a.code, '\\.[^.]+$', '') END)
                    ) AS p(prefix)
                    WHERE p.prefix IS NOT NULL
                    GROUP BY b.organization_id, p.prefix
                )
                SELECT n.namespace, ap.organization_id
                FROM public.cultures_boxcodenamespace n
                JOIN alias_prefixes ap ON ap.prefix = n.namespace
                GROUP BY n.namespace, ap.organization_id
                """
            )
            for ns, org_id in cursor.fetchall():
                owners[ns].add(org_id)
        else:
            cursor.execute(
                """
                WITH box_prefixes AS (
                    SELECT organization_id,
                           substr(global_code, 1, instr(global_code, '.') - 1) AS prefix
                    FROM cultures_box
                    WHERE instr(global_code, '.') > 0
                    UNION
                    SELECT organization_id,
                           substr(previous_global_code, 1, instr(previous_global_code, '.') - 1) AS prefix
                    FROM cultures_box
                    WHERE previous_global_code <> ''
                      AND instr(previous_global_code, '.') > 0
                )
                SELECT n.namespace, bp.organization_id
                FROM cultures_boxcodenamespace n
                JOIN box_prefixes bp ON bp.prefix = n.namespace
                GROUP BY n.namespace, bp.organization_id
                """
            )
            for ns, org_id in cursor.fetchall():
                owners[ns].add(org_id)

            cursor.execute(
                """
                WITH alias_prefixes AS (
                    SELECT b.organization_id,
                           substr(a.code, 1, instr(a.code, '.') - 1) AS prefix
                    FROM cultures_boxlocalidalias a
                    JOIN cultures_box b ON b.id = a.box_id
                    WHERE instr(a.code, '.') > 0
                )
                SELECT n.namespace, ap.organization_id
                FROM cultures_boxcodenamespace n
                JOIN alias_prefixes ap ON ap.prefix = n.namespace
                GROUP BY n.namespace, ap.organization_id
                """
            )
            for ns, org_id in cursor.fetchall():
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
    _namespaces, assignments = _namespace_owner_map(apps, schema_editor)

    if schema_editor.connection.vendor == "postgresql":
        _pg_add_nullable_org_column(
            schema_editor,
            "cultures_boxcodenamespace",
            "organization_id",
        )
        # Drop old global unique constraint before cloning any multi-org namespace rows.
        with schema_editor.connection.cursor() as cursor:
            old_constraints = _pg_single_column_unique_constraints(
                cursor, "cultures_boxcodenamespace", "namespace"
            )
        for name in old_constraints:
            _pg_drop_unique_constraint(schema_editor, "cultures_boxcodenamespace", name)
        _pg_drop_like_indexes(schema_editor, "cultures_boxcodenamespace", "namespace")
        with schema_editor.connection.cursor() as cursor:
            for pk, (ns, high_water, org_ids) in assignments.items():
                cursor.execute(
                    "UPDATE public.cultures_boxcodenamespace SET organization_id = %s WHERE id = %s",
                    [org_ids[0], pk],
                )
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
        _pg_finalize_org_column(
            schema_editor,
            "cultures_boxcodenamespace",
            "organization_id",
            "cultures_boxcodenamespace_organization_id_fk",
        )
        _pg_add_unique_constraint(
            schema_editor,
            "cultures_boxcodenamespace",
            "unique_box_code_namespace_per_organization",
            ("organization_id", "namespace"),
        )
    else:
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
            cursor.execute(
                "SELECT 1 FROM cultures_boxcodenamespace WHERE organization_id IS NULL LIMIT 1"
            )
            if cursor.fetchone() is not None:
                raise RuntimeError(
                    "BoxCodeNamespace backfill left a NULL organization_id."
                )
            cursor.execute(
                """
                SELECT organization_id, namespace, count(*)
                FROM cultures_boxcodenamespace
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


def migrate_box_code_namespace_reverse(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        _pg_flush_pending_triggers(schema_editor)
        _pg_add_unique_constraint(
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


# --- IdentificationTag ---


def _tag_constraint():
    return models.UniqueConstraint(
        fields=["organization", "code"],
        name="unique_identification_tag_code_per_organization",
    )


def migrate_identification_tag_forward(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        _pg_add_nullable_org_column(
            schema_editor,
            "cultures_identificationtag",
            "organization_id",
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
        _pg_finalize_org_column(
            schema_editor,
            "cultures_identificationtag",
            "organization_id",
            "cultures_identificationtag_organization_id_fk",
        )
        _pg_add_unique_constraint(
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
            cursor.execute(
                """
                SELECT organization_id, code, count(*)
                FROM cultures_identificationtag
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


def migrate_identification_tag_reverse(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        _pg_flush_pending_triggers(schema_editor)
        _pg_add_unique_constraint(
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
    dependencies = [
        ("cultures", "0037_box_donation_proposal_steps"),
        ("organizations", "0001_initial"),
        ("taxonomy", "0004_strain_organization"),
    ]

    operations = [
        # First on forward: bound lock waits inside the migration transaction.
        migrations.RunPython(_set_pg_lock_timeout, migrations.RunPython.noop),
        migrations.RunPython(
            _drop_sqlite_triggers_before_rebuild,
            _restore_global_guards,
        ),
        # Box.global_code -> unique per (organization, global_code)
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
        # BoxLocalIdAlias -> add organization, unique per (organization, code)
        _SqliteSchemaOp(
            migrations.AddField(
                model_name="boxlocalidalias",
                name="organization",
                field=models.ForeignKey(
                    db_index=False,
                    editable=False,
                    null=True,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="box_local_id_aliases",
                    to="organizations.organization",
                ),
            )
        ),
        migrations.RunPython(
            migrate_box_local_id_alias_forward,
            migrate_box_local_id_alias_reverse,
        ),
        _SqliteSchemaOp(
            migrations.AlterField(
                model_name="boxlocalidalias",
                name="organization",
                field=models.ForeignKey(
                    db_index=False,
                    editable=False,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="box_local_id_aliases",
                    to="organizations.organization",
                ),
            )
        ),
        _SqliteSchemaOp(
            migrations.AlterField(
                model_name="boxlocalidalias",
                name="code",
                field=models.CharField(editable=False, max_length=100),
            )
        ),
        _SqliteSchemaOp(
            migrations.AddConstraint(
                model_name="boxlocalidalias",
                constraint=_alias_constraint(),
            )
        ),
        # BoxCodeNamespace -> add organization, unique per (organization, namespace)
        _SqliteSchemaOp(
            migrations.AddField(
                model_name="boxcodenamespace",
                name="organization",
                field=models.ForeignKey(
                    db_index=False,
                    null=True,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="box_code_namespaces",
                    to="organizations.organization",
                ),
            )
        ),
        _SqliteSchemaOp(
            migrations.AlterField(
                model_name="boxcodenamespace",
                name="namespace",
                field=models.CharField(max_length=100),
            )
        ),
        migrations.RunPython(
            migrate_box_code_namespace_forward,
            migrate_box_code_namespace_reverse,
        ),
        _SqliteSchemaOp(
            migrations.AlterField(
                model_name="boxcodenamespace",
                name="organization",
                field=models.ForeignKey(
                    db_index=False,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="box_code_namespaces",
                    to="organizations.organization",
                ),
            )
        ),
        _SqliteSchemaOp(
            migrations.AddConstraint(
                model_name="boxcodenamespace",
                constraint=_namespace_constraint(),
            )
        ),
        # IdentificationTag -> add organization, unique per (organization, code)
        _SqliteSchemaOp(
            migrations.AddField(
                model_name="identificationtag",
                name="organization",
                field=models.ForeignKey(
                    db_index=False,
                    null=True,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="identification_tags",
                    to="organizations.organization",
                ),
            )
        ),
        migrations.RunPython(
            migrate_identification_tag_forward,
            migrate_identification_tag_reverse,
        ),
        _SqliteSchemaOp(
            migrations.AlterField(
                model_name="identificationtag",
                name="organization",
                field=models.ForeignKey(
                    db_index=False,
                    on_delete=django.db.models.deletion.PROTECT,
                    related_name="identification_tags",
                    to="organizations.organization",
                ),
            )
        ),
        _SqliteSchemaOp(
            migrations.AlterField(
                model_name="identificationtag",
                name="code",
                field=models.CharField(max_length=160),
            )
        ),
        _SqliteSchemaOp(
            migrations.AddConstraint(
                model_name="identificationtag",
                constraint=_tag_constraint(),
            )
        ),
        migrations.RunPython(
            _install_scoped_guards,
            _drop_sqlite_triggers_before_rebuild,
        ),
        migrations.RunPython(
            _sync_box_1902_apply_if_present,
            migrations.RunPython.noop,
        ),
        # Runs before any reverse DDL to refuse rollback if codes are shared across orgs.
        migrations.RunPython(migrations.RunPython.noop, refuse_lossy_reverse),
        # Last so its reverse runs first on rollback before any lock or DDL.
        migrations.RunPython(migrations.RunPython.noop, _set_pg_lock_timeout),
    ]
