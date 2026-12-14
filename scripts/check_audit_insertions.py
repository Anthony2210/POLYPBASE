"""Check Git-tracked Python and SQL for direct AuditLog insertions.

Run from any directory with `python path/to/scripts/check_audit_insertions.py`.
The V1 exception identity is path + enclosing class/function + operation + SHA-256
of the call AST or statement tokens. Lines are diagnostic only. Counts are source
occurrences, not rows or executions. Remove stale exceptions when retiring sites;
new exceptions require an explicit site, count and rationale in the V1 JSON.

This is a review guard, not a runtime guarantee. Python resolution is local and
source-ordered. It recognizes common Django receivers, simple aliases, literal
historical model lookups and direct calls to local query-returning helpers. It does
not analyze control flow, call arguments, dynamic dispatch, arbitrary reflection,
re-exports or containers. Saves on known instances are treated as potential inserts
unless literal keyword arguments make the save update-only. SQL is scanned as tokens
in .sql files and Python strings (including literal concatenation
and f-string templates). It does not evaluate dynamic SQL, follow a string into
an execution API, parse SQL dialects fully, or inspect external code/fixtures.
"""

import argparse
import ast
import hashlib
import json
import os
import re
import subprocess
import sys
import tokenize
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1]
BASELINE = "scripts/audit_insertions_v1.json"

AUDIT_MODELS = {"apps.audit.models", "backend.apps.audit.models", "audit.models"}
MODULES = AUDIT_MODELS | {
    ".".join(path.split(".")[:length])
    for path in AUDIT_MODELS
    for length in range(1, path.count(".") + 1)
}
MANAGERS = {"objects", "_default_manager", "_base_manager"}
REVERSE_MANAGERS = {"audit_logs", "edited_audit_logs"}
UPSERTS = {"get_or_create", "update_or_create", "aget_or_create", "aupdate_or_create"}
MANAGER_WRITES = UPSERTS | {
    "create",
    "acreate",
    "bulk_create",
    "abulk_create",
    "_insert",
}
ROW_WRITES = {"save", "asave", "save_base"}
QUERY_CHAIN = {
    "all",
    "annotate",
    "complex_filter",
    "db_manager",
    "defer",
    "distinct",
    "exclude",
    "extra",
    "filter",
    "get_queryset",
    "none",
    "only",
    "order_by",
    "prefetch_related",
    "reverse",
    "select_for_update",
    "select_related",
    "using",
    "alias",
}
ROW_READS = {
    "get",
    "aget",
    "first",
    "afirst",
    "last",
    "alast",
    "earliest",
    "aearliest",
    "latest",
    "alatest",
}
OPERATIONS = MANAGER_WRITES | ROW_WRITES | {"sql_insert"}

# Keep literals opaque, but scan dollar-quoted routine bodies as SQL (box 1902).
SQL_TOKEN = re.compile(
    r"(?P<comment>--[^\n]*|/\*[\s\S]*?\*/)|(?P<string>'(?:''|[^'])*')|"
    r'(?P<quoted>"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\])|'
    r"\$[\w]*\$|\w+|[^\s]"
)
INSERT_BODY = {
    "(",
    "as",
    "default",
    "overriding",
    "select",
    "set",
    "table",
    "value",
    "values",
    "with",
}


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def ast_shape(value):
    # ast.dump's handling of empty fields varies across Python versions.
    if isinstance(value, ast.AST):
        return (
            type(value).__name__,
            tuple(
                (name, ast_shape(field))
                for name, field in ast.iter_fields(value)
                if field is not None and field != []
            ),
        )
    if isinstance(value, list):
        return tuple(map(ast_shape, value))
    return value


@dataclass(frozen=True, order=True)
class Site:
    path: str
    scope: str
    operation: str
    fingerprint: str


@dataclass(frozen=True)
class Occurrence:
    site: Site
    line: int


def sql_insertions(text):
    if "audit_auditlog" not in text.lower():
        return
    tokens = [
        match for match in SQL_TOKEN.finditer(text) if match.lastgroup != "comment"
    ]
    words = [
        token.group()
        if token.lastgroup in {"quoted", "string"}
        else token.group().lower()
        for token in tokens
    ]
    for index, word in enumerate(words):
        if word not in {"insert", "replace"}:
            continue
        target = index + 1
        if words[target : target + 1] == ["or"]:  # SQLite INSERT OR IGNORE, etc.
            target += 2
        if words[target : target + 1] != ["into"]:
            continue
        target += 1
        if words[target : target + 1] == ["only"]:
            target += 1
        while words[target + 1 : target + 2] == ["."]:
            target += 2
        if (
            target >= len(words)
            or words[target].strip('"`[]').lower() != "audit_auditlog"
        ):
            continue
        # A bare table prefix is commonly used in assertions, not a statement.
        start = target + 1
        if start < len(words) and words[start] == "*":
            start += 1
        if start >= len(words) or words[start] not in INSERT_BODY:
            continue
        end = next(
            (pos for pos in range(start, len(words)) if words[pos] == ";"), len(words)
        )
        yield (
            text.count("\n", 0, tokens[index].start()),
            digest(json.dumps(words[index:end])),
        )


def sql_text(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        return "".join(
            part.value
            if isinstance(part, ast.Constant)
            else f"__py_{digest(repr(ast_shape(part)))}__"
            for part in node.values
        )
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = sql_text(node.left), sql_text(node.right)
        if left is not None and right is not None:
            return left + right
    return None


def attribute(owner, name):
    if owner in MODULES:
        qualified = f"{owner}.{name}"
        if owner in AUDIT_MODELS and name == "AuditLog":
            return "model"
        if qualified in MODULES:
            return qualified
    if (owner == "model" and name in MANAGERS) or name in REVERSE_MANAGERS:
        return "query"
    if owner == "query" and name in MANAGER_WRITES | QUERY_CHAIN | ROW_READS:
        return name
    if owner in {"row", "model"} and name in ROW_WRITES:
        return name
    return None


def historical_model(node):
    if not (
        (isinstance(node.func, ast.Attribute) and node.func.attr == "get_model")
        or (isinstance(node.func, ast.Name) and node.func.id == "get_model")
    ):
        return False
    values = {key.arg: key.value for key in node.keywords}
    for key, arg in zip(("app_label", "model_name"), node.args):
        values[key] = arg
    label, model = values.get("app_label"), values.get("model_name")
    if not isinstance(label, ast.Constant) or not isinstance(label.value, str):
        return False
    return (label.value.lower() == "audit.auditlog" and model is None) or (
        label.value.lower() == "audit"
        and isinstance(model, ast.Constant)
        and isinstance(model.value, str)
        and model.value.lower() == "auditlog"
    )


def update_only(node):
    for key in node.keywords:
        if (
            key.arg == "force_update"
            and isinstance(key.value, ast.Constant)
            and key.value.value is True
        ):
            return True
        if key.arg == "update_fields" and isinstance(
            key.value, (ast.List, ast.Tuple, ast.Set, ast.Dict)
        ):
            return True
    return False


def binding_name(node):
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute) and (parent := binding_name(node.value)):
        return f"{parent}.{node.attr}"
    return None


def parameter_bindings(args):
    parameters = (
        *args.posonlyargs,
        *args.args,
        *args.kwonlyargs,
        args.vararg,
        args.kwarg,
    )
    return {arg.arg: None for arg in parameters if arg is not None}


class PythonScanner(ast.NodeVisitor):
    def __init__(self, path):
        self.path = path
        self.scope = []
        self.names = {}
        self.returns_query = False
        self.occurrences = []

    def record(self, operation, fingerprint, line):
        site = Site(
            self.path, ".".join(self.scope) or "<module>", operation, fingerprint
        )
        self.occurrences.append(Occurrence(site, line))

    def resolve(self, node):
        if (name := binding_name(node)) in self.names:
            return self.names[name]
        if isinstance(node, ast.Attribute):
            return attribute(self.resolve(node.value), node.attr)
        if isinstance(node, ast.Call):
            if historical_model(node):
                return "model"
            callee = self.resolve(node.func)
            if callee == "query_helper" or callee in QUERY_CHAIN:
                return "query"
            if callee in ROW_READS or callee in {"model", "create", "acreate"}:
                return "row"
            if callee in UPSERTS:
                return "row_pair"
        if isinstance(node, ast.Lambda):
            if self.inspect_lambda_body(node, self.resolve) == "query":
                return "query_helper"
        if isinstance(node, ast.IfExp) and any(
            self.resolve(branch) == "query" for branch in (node.body, node.orelse)
        ):
            return "query"
        if isinstance(node, ast.Await):
            return self.resolve(node.value)
        if isinstance(node, ast.Subscript):
            owner = self.resolve(node.value)
            if owner == "query":
                return "query" if isinstance(node.slice, ast.Slice) else "row"
            if (
                owner == "row_pair"
                and isinstance(node.slice, ast.Constant)
                and node.slice.value == 0
            ):
                return "row"
        return None

    def visit_Import(self, node):
        for item in node.names:
            name = item.asname or item.name.split(".")[0]
            module = item.name if item.asname else name
            self.names[name] = module if module in MODULES else None

    def visit_ImportFrom(self, node):
        module = node.module or ""
        if node.level:
            parents = PurePosixPath(self.path).parts[: -node.level]
            module = ".".join((*parents, module)).rstrip(".")
        for item in node.names:
            self.names[item.asname or item.name] = (
                attribute(module, item.name) if module in MODULES else None
            )

    def bind(self, target, value):
        if name := binding_name(target):
            for previous in list(self.names):
                if previous.startswith(f"{name}."):
                    del self.names[previous]
            self.names[name] = value
        elif isinstance(target, (ast.Tuple, ast.List)):
            for index, part in enumerate(target.elts):
                self.bind(part, "row" if index == 0 and value == "row_pair" else None)

    def visit_Assign(self, node):
        self.generic_visit(node)
        value = self.resolve(node.value)
        for target in node.targets:
            self.bind(target, value)

    def visit_AnnAssign(self, node):
        self.generic_visit(node)
        if node.value is not None:
            self.bind(node.target, self.resolve(node.value))

    visit_NamedExpr = visit_AnnAssign

    def visit_For(self, node):
        self.visit(node.iter)
        self.bind(node.target, "row" if self.resolve(node.iter) == "query" else None)
        for statement in (*node.body, *node.orelse):
            self.visit(statement)

    visit_AsyncFor = visit_For

    def visit_With(self, node):
        for item in node.items:
            self.visit(item.context_expr)
            self.bind(item.optional_vars, None)
        for statement in node.body:
            self.visit(statement)

    visit_AsyncWith = visit_With

    def visit_body(self, node, bindings=None):
        outer_names, outer_return = self.names, self.returns_query
        self.names = outer_names | (bindings or {})
        self.returns_query = False
        self.scope.append(node.name)
        for statement in node.body:
            self.visit(statement)
        self.scope.pop()
        returns_query = self.returns_query
        self.names, self.returns_query = outer_names, outer_return
        return returns_query

    def visit_ClassDef(self, node):
        for expr in (*node.decorator_list, *node.bases, *node.keywords):
            self.visit(expr)
        self.visit_body(node)
        self.names[node.name] = None

    def visit_FunctionDef(self, node):
        for expr in (*node.decorator_list, node.args, node.returns):
            if expr is not None:
                self.visit(expr)
        returns_query = self.visit_body(node, parameter_bindings(node.args))
        self.names[node.name] = "query_helper" if returns_query else None

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Return(self, node):
        self.generic_visit(node)
        # One possible query return is enough to make a caller's write suspect.
        if self.resolve(node.value) == "query":
            self.returns_query = True

    def inspect_lambda_body(self, node, inspect):
        outer_names = self.names
        self.names = outer_names | parameter_bindings(node.args)
        try:
            return inspect(node.body)
        finally:
            self.names = outer_names

    def visit_Lambda(self, node):
        self.visit(node.args)
        self.inspect_lambda_body(node, self.visit)

    def visit_Call(self, node):
        operation = self.resolve(node.func)
        if operation in MANAGER_WRITES or (
            operation in ROW_WRITES and not update_only(node)
        ):
            self.record(operation, digest(repr(ast_shape(node))), node.lineno)
        self.generic_visit(node)

    def visit_string(self, node):
        text = sql_text(node)
        if text is None:
            self.generic_visit(node)
            return
        for offset, fingerprint in sql_insertions(text):
            self.record("sql_insert", fingerprint, node.lineno + offset)
        self.visit_string_fields(node)

    def visit_string_fields(self, node):
        # Also inspect code in f-string fields, but not the literal pieces twice.
        if isinstance(node, ast.FormattedValue):
            self.visit(node.value)
            self.visit_string_fields(node.format_spec)
        elif node is not None:
            for child in ast.iter_child_nodes(node):
                self.visit_string_fields(child)

    visit_Constant = visit_string
    visit_JoinedStr = visit_string
    visit_BinOp = visit_string


def scan_source(path, source):
    if path.endswith(".sql"):
        return [
            Occurrence(Site(path, "<sql>", "sql_insert", fingerprint), offset + 1)
            for offset, fingerprint in sql_insertions(source)
        ]
    scanner = PythonScanner(path)
    scanner.visit(ast.parse(source, filename=path))
    return scanner.occurrences


def scan_repository(root):
    # Use the index for membership, and read the checkout to include unstaged edits.
    raw_paths = subprocess.check_output(
        ["git", "ls-files", "--cached", "--deduplicate", "-z", "--", "*.py", "*.sql"],
        cwd=root,
    )
    for item in raw_paths.split(b"\0"):
        if not item:
            continue
        path = os.fsdecode(item)
        try:
            if path.endswith(".py"):
                with tokenize.open(root / path) as source:
                    text = source.read()
            else:
                text = (root / path).read_text(encoding="utf-8-sig")
        except (
            FileNotFoundError
        ):  # An unstaged deletion is not executable in the checkout.
            continue
        yield from scan_source(path, text)


def unique_object(items):
    result = {}
    for key, value in items:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key!r}")
        result[key] = value
    return result


def load_exceptions(path):
    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if (
        not isinstance(data, dict)
        or set(data) != {"version", "exceptions"}
        or type(data["version"]) is not int
        or data["version"] != 1
        or not isinstance(data["exceptions"], dict)
    ):
        raise ValueError("expected a version 1 audit insertion exception object")
    allowed = Counter()
    for name, group in data["exceptions"].items():
        file_path = PurePosixPath(name)
        if (
            file_path.is_absolute()
            or file_path.as_posix() != name
            or ".." in file_path.parts
            or "\\" in name
            or file_path.suffix not in {".py", ".sql"}
        ):
            raise ValueError(f"invalid exception path: {name!r}")
        if (
            not isinstance(group, dict)
            or set(group) != {"reason", "sites"}
            or not isinstance(group["reason"], str)
            or not group["reason"].strip()
            or not isinstance(group["sites"], list)
            or not group["sites"]
        ):
            raise ValueError(f"{name}: expected a rationale and a nonempty site list")
        for row in group["sites"]:
            if (
                not isinstance(row, dict)
                or set(row) != {"scope", "operation", "fingerprint", "count"}
                or not isinstance(row["scope"], str)
                or not row["scope"].strip()
                or not isinstance(row["operation"], str)
                or row["operation"] not in OPERATIONS
                or not isinstance(row["fingerprint"], str)
                or not re.fullmatch(r"[a-f0-9]{64}", row["fingerprint"])
                or type(row["count"]) is not int
                or row["count"] < 1
            ):
                raise ValueError(f"{name}: invalid exception site: {row!r}")
            site = Site(name, row["scope"], row["operation"], row["fingerprint"])
            if site in allowed:
                raise ValueError(f"{name}: duplicate exception site: {site}")
            allowed[site] = row["count"]
    return allowed


def check(occurrences, allowed):
    lines = defaultdict(list)
    for occurrence in occurrences:
        lines[occurrence.site].append(occurrence.line)
    issues = []
    for site in sorted(set(lines) | set(allowed)):
        locations = sorted(lines[site])
        actual, expected = len(locations), allowed[site]
        if actual == expected:
            continue
        reference = f"{site.scope}: {site.operation} [{site.fingerprint}]"
        if actual > expected:
            # Identical calls are indistinguishable apart from location; report all.
            positions = ", ".join(map(str, locations))
            issues.append(
                f"{site.path}:{locations[0]}: unapproved AuditLog insertion in {reference} "
                f"(found {actual}, allowed {expected}; matching lines: {positions})"
            )
        else:
            issues.append(
                f"{site.path}: stale AuditLog exception in {reference} "
                f"(found {actual}, allowed {expected})"
            )
    return issues


def main(argv=None, *, root=ROOT):
    argparse.ArgumentParser(description=__doc__.split("\n\n")[0]).parse_args(argv)
    try:
        allowed = load_exceptions(root / BASELINE)
        issues = check(scan_repository(root), allowed)
    except (OSError, ValueError, SyntaxError, subprocess.CalledProcessError) as error:
        print(f"Audit insertion check could not run: {error}", file=sys.stderr)
        return 2
    if issues:
        for issue in issues:
            print(issue, file=sys.stderr)
        print(
            f"Remove the direct insertion or review the explicit exceptions in {BASELINE}.",
            file=sys.stderr,
        )
        return 1
    print(
        f"Audit insertion check passed ({sum(allowed.values())} approved occurrences)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
