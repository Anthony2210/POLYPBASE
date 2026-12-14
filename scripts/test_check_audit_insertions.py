"""Exercise the audit insertion guard without Django, a database or Git writes."""

import io
import json
import tempfile
import unittest
from collections import Counter
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from textwrap import dedent
from unittest.mock import patch

from scripts import check_audit_insertions as guard

AUDIT_IMPORT = "from apps.audit.models import AuditLog\n"


def scan(source, path="example.py"):
    # Expand SQL fixture markers so scanning this file does not mistake test data
    # embedded in Python strings for application SQL.
    return guard.scan_source(path, dedent(source).replace("@write@", "INSERT"))


def operations(occurrences):
    return [occurrence.site.operation for occurrence in occurrences]


class PythonScannerTests(unittest.TestCase):
    def test_manager_chains_and_bound_write_aliases(self):
        rows = scan("""\
            import apps.audit.models as audit_models
            import apps.audit.models
            from apps.audit import models as models_alias
            from apps.audit.models import AuditLog as Event

            Model = audit_models.AuditLog
            qs = Model._default_manager.db_manager("other").filter(action="create")
            insert = qs.create
            insert(action="create")
            Event._base_manager.all().bulk_create([Event()])
            apps.audit.models.AuditLog.objects.using("other").get_or_create(id=1)
            models_alias.AuditLog.objects.select_for_update().update_or_create(id=2)
            organization.audit_logs.create()

            async def write():
                await qs.acreate()
                await Event.objects.abulk_create([])
                await qs.aget_or_create(id=3)
                await qs.aupdate_or_create(id=4)
            """)
        self.assertEqual(
            operations(rows),
            [
                "create",
                "bulk_create",
                "get_or_create",
                "update_or_create",
                "create",
                "acreate",
                "abulk_create",
                "aget_or_create",
                "aupdate_or_create",
            ],
        )
        self.assertEqual(rows[-1].site.scope, "write")

    def test_local_query_helpers_report_the_write_at_the_call_site(self):
        cases = {
            "manager": (
                "def helper():\n    return AuditLog.objects\n",
                "helper().create()",
                "create",
            ),
            "default manager": (
                "def helper():\n    return AuditLog._default_manager\n",
                "helper().bulk_create([])",
                "bulk_create",
            ),
            "local queryset and callable alias": (
                dedent("""\
                    def helper():
                        qs = AuditLog.objects.filter(action='entry')
                        return qs
                    get_qs = helper
                    insert = get_qs().using('other').create
                    """),
                "insert()",
                "create",
            ),
            "helper forwarding and result alias": (
                dedent("""\
                    def helper():
                        return AuditLog.objects
                    def forward():
                        return helper().all()
                    qs = forward()
                    """),
                "qs.get_or_create(id=1)",
                "get_or_create",
            ),
            "multiple returns": (
                dedent("""\
                    def helper(flag):
                        if flag:
                            return AuditLog.objects
                        return Other.objects
                    """),
                "helper(flag).create()",
                "create",
            ),
            "conditional expression": (
                "def helper(flag):\n"
                "    return AuditLog.objects if flag else Other.objects\n",
                "helper(flag).create()",
                "create",
            ),
            "lambda alias": (
                "helper = lambda: AuditLog.objects.all()\n",
                "helper().update_or_create(id=1)",
                "update_or_create",
            ),
            "inline lambda": ("", "(lambda: AuditLog.objects)().create()", "create"),
        }
        for form, (setup, write, operation) in cases.items():
            with self.subTest(form=form):
                source = AUDIT_IMPORT + setup + write
                rows = scan(source)
                self.assertEqual(operations(rows), [operation])
                self.assertEqual(rows[0].line, len(source.splitlines()))
                self.assertEqual(rows[0].site.scope, "<module>")

    def test_nested_async_query_helper(self):
        rows = scan(
            AUDIT_IMPORT
            + dedent("""\
            async def write():
                async def helper():
                    return AuditLog.objects.filter(action='entry')
                await (await helper()).acreate()
            """)
        )
        self.assertEqual(operations(rows), ["acreate"])
        self.assertEqual(rows[0].site.scope, "write")

    def test_query_helper_tracking_respects_scope_and_does_not_flag_reads(self):
        rows = scan(
            AUDIT_IMPORT
            + dedent("""\
            def helper():
                return AuditLog.objects
            helper().filter(id=1).first()
            helper().update(action='entry')

            def outer():
                def inner():
                    return AuditLog.objects
                return Other.objects
            outer().create()
            inner().create()

            def shadowed(AuditLog):
                return AuditLog.objects
            shadowed(Other).create()
            (lambda AuditLog: AuditLog.objects)(Other).create()

            def write(helper):
                helper().create()
            (lambda helper: helper().create())(Other.manager)
            helper = Other.manager
            helper().create()
            """)
        )
        self.assertEqual(rows, [])

    def test_instance_saves_but_not_unsaved_construction_or_update_only_saves(self):
        rows = scan(
            AUDIT_IMPORT
            + dedent("""\
            AuditLog(action="not persisted")
            AuditLog(action="inline").save(force_insert=True)
            AuditLog.save(AuditLog(action="unbound"))
            row: AuditLog = AuditLog(action="local")
            save = row.save
            save()
            row.save(force_update=True)
            row.save(update_fields=["metadata"])
            row.save(update_fields=None)
            row, created = AuditLog.objects.get_or_create(id=1)
            row.save_base(raw=True)

            async def write(self):
                self.pending = AuditLog(action="async")
                await self.pending.asave()
            """)
        )
        self.assertEqual(
            operations(rows),
            ["save", "save", "save", "save", "get_or_create", "save_base", "asave"],
        )

    def test_historical_registry_models_and_relative_import(self):
        rows = scan(
            """\
            from ..models import AuditLog as Event

            def forwards(apps, editor):
                Historical = apps.get_model("audit", "AuditLog")
                Historical.objects.using(editor.connection.alias).create()
                apps.get_model("audit.AuditLog").objects.bulk_create([])
                apps.get_model(app_label="AUDIT", model_name="AUDITLOG")(action="entry").save()
                apps.get_model("other", "AuditLog").objects.create()
                apps.get_model("audit", "Alert").objects.create()
                Event.objects.create()
            """,
            "backend/apps/audit/migrations/9999_example.py",
        )
        self.assertEqual(operations(rows), ["create", "bulk_create", "save", "create"])
        self.assertEqual({row.site.scope for row in rows}, {"forwards"})

    def test_unrelated_writes_reads_and_sql_prefix_assertions_do_not_match(self):
        rows = scan(
            AUDIT_IMPORT
            + dedent("""\
            from elsewhere import AuditLog as Unrelated
            Unrelated.objects.create()
            Other.objects.get_or_create()
            other.save()
            AuditLog.objects.get(id=1)
            AuditLog.objects.update(action="entry")
            AuditLog.objects.bulk_update([], ["action"])
            AuditLog.objects.filter(id=2).delete()
            patch("apps.audit.models.AuditLog.objects.create")
            sql.startswith("@write@ INTO AUDIT_AUDITLOG ")
            def unrelated(AuditLog):
                AuditLog.objects.create()
            def also_unrelated():
                M = AuditLog.objects
                M = Other.objects
                M.create()
            """)
        )
        self.assertEqual(rows, [])


class SqlScannerTests(unittest.TestCase):
    def test_standalone_sql_ignores_comments_triggers_and_other_tables(self):
        rows = scan(
            """\
            -- @write@ INTO audit_auditlog VALUES (0);
            /* @write@ INTO audit_auditlog VALUES (0); */
            CREATE TRIGGER t BEFORE INSERT ON audit_auditlog EXECUTE FUNCTION f();
            @write@ INTO public.audit_auditlog_backup VALUES (0);
            SELECT '@write@ INTO audit_auditlog VALUES (0);';
            WITH event AS (SELECT 1) @write@ /* target */ INTO "public"."audit_auditlog" SELECT * FROM event;
            @write@ OR IGNORE INTO [audit_auditlog] VALUES (2);
            """,
            "data.sql",
        )
        self.assertEqual(operations(rows), ["sql_insert", "sql_insert"])
        self.assertEqual([row.line for row in rows], [6, 7])

    def test_run_sql_execute_and_dollar_quoted_function_in_python(self):
        rows = scan('''\
            operations = [migrations.RunSQL("@write@ INTO audit_auditlog VALUES (1)")]
            cursor.executemany("@write@ " + "INTO audit_auditlog VALUES (%s)", values)
            cursor.execute(f"""
                CREATE FUNCTION example() RETURNS void AS $$
                BEGIN
                    @write@ INTO public.audit_auditlog VALUES ({value});
                END
                $$ LANGUAGE plpgsql;
            """)
            ''')
        self.assertEqual(operations(rows), ["sql_insert", "sql_insert", "sql_insert"])
        self.assertEqual([row.line for row in rows], [1, 2, 6])

    def test_moving_or_reformatting_sql_is_stable_but_changed_values_are_not(self):
        (canonical,) = scan(
            "@write@ INTO audit_auditlog VALUES (1, 'A;B');", "data.sql"
        )
        (moved,) = scan(
            "\n\n @write@ into audit_auditlog VALUES ( 1, /* comment */ 'A;B' );",
            "data.sql",
        )
        (changed,) = scan("@write@ INTO audit_auditlog VALUES (1, 'a;b');", "data.sql")
        self.assertEqual(canonical.site, moved.site)
        self.assertNotEqual(canonical.line, moved.line)
        self.assertNotEqual(canonical.site, changed.site)


class ExceptionTests(unittest.TestCase):
    def test_fingerprints_are_site_specific_and_counts_are_exact(self):
        path = "backend/apps/audit/tests.py"
        source = (
            AUDIT_IMPORT
            + "def fixture():\n    AuditLog.objects.create(action='entry')\n"
        )
        (original,) = scan(source, path)
        allowed = Counter({original.site: 1})
        moved = "\n\n" + source.replace(
            "(action='entry')", '(\n        action="entry",\n    )'
        )
        self.assertEqual(guard.check(scan(moved, path), allowed), [])
        duplicate = source + "    AuditLog.objects.create(action='entry')\n"
        self.assertIn(
            "found 2, allowed 1; matching lines: 3, 4",
            guard.check(scan(duplicate, path), allowed)[0],
        )
        for extra in (
            "    AuditLog.objects.create(action='different')\n",
            "def other_fixture():\n    AuditLog.objects.create(action='entry')\n",
        ):
            with self.subTest(extra=extra):
                issues = guard.check(scan(source + extra, path), allowed)
                self.assertEqual(len(issues), 1)
                self.assertIn("unapproved AuditLog insertion", issues[0])
        issues = guard.check(scan(source, "backend/apps/audit/test_new.py"), allowed)
        self.assertEqual(len(issues), 2)
        self.assertTrue(any("stale AuditLog exception" in issue for issue in issues))
        self.assertTrue(
            any("unapproved AuditLog insertion" in issue for issue in issues)
        )
        self.assertIn("stale AuditLog exception", guard.check([], allowed)[0])

    def test_cli_exit_codes_for_tracked_checkout_and_bad_baseline(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            baseline = root / guard.BASELINE
            baseline.parent.mkdir()
            path = "test_fixture.py"
            source = AUDIT_IMPORT + "AuditLog.objects.create()\n"
            (occurrence,) = scan(source, path)
            site = occurrence.site
            config = {
                "version": 1,
                "exceptions": {
                    path: {
                        "reason": "Existing fixture",
                        "sites": [
                            {
                                "scope": site.scope,
                                "operation": site.operation,
                                "fingerprint": site.fingerprint,
                                "count": 1,
                            }
                        ],
                    }
                },
            }
            baseline.write_text(json.dumps(config), encoding="utf-8")
            (root / path).write_text(source, encoding="utf-8")
            (root / "untracked.py").write_text(source, encoding="utf-8")
            output, errors = io.StringIO(), io.StringIO()
            with (
                patch.object(
                    guard.subprocess, "check_output", return_value=b"test_fixture.py\0"
                ) as git,
                redirect_stdout(output),
                redirect_stderr(errors),
            ):
                self.assertEqual(guard.main([], root=root), 0)
                self.assertIn("1 approved occurrences", output.getvalue())
                git.assert_called_once_with(
                    [
                        "git",
                        "ls-files",
                        "--cached",
                        "--deduplicate",
                        "-z",
                        "--",
                        "*.py",
                        "*.sql",
                    ],
                    cwd=root,
                )
                (root / path).write_text(
                    source + "AuditLog.objects.create()\n", encoding="utf-8"
                )
                self.assertEqual(guard.main([], root=root), 1)
                self.assertIn(
                    f"{path}:2: unapproved AuditLog insertion", errors.getvalue()
                )
                config["version"] = 2
                baseline.write_text(json.dumps(config), encoding="utf-8")
                self.assertEqual(guard.main([], root=root), 2)
                self.assertIn("expected a version 1", errors.getvalue())


if __name__ == "__main__":
    unittest.main()
