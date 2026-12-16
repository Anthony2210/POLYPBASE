"""Report, read-only, which audit rows the journals cannot turn into sentences.

The report holds counts, catalogue codes, writer action and object type codes,
and metadata key names. It never prints a description, a name, an e-mail
address, a box code, a note, or a database identifier.
"""

import re
from collections import Counter, defaultdict

from django.core.management.base import BaseCommand, CommandError

from apps.audit.journal_projection import (
    GENERIC_ACTION,
    build_batch_projections,
    iter_log_batches,
    missing_sentence_facts,
)
from apps.audit.models import AuditLog
from apps.cultures.location_history_diagnostics import _read_only_snapshot
from apps.organizations.models import Organization

# Writer codes and key names are printed only when they look like code.
CODE_NAME = re.compile(r"[a-z][a-z0-9_]{0,79}\Z")
KEY_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,79}\Z")
OTHER = "<other>"
NESTED_KEYS = ("valeurs", "modifications", "before", "after")


def _code(value):
    return value if isinstance(value, str) and CODE_NAME.fullmatch(value) else OTHER


def _key(value):
    return value if isinstance(value, str) and KEY_NAME.fullmatch(value) else OTHER


class _Shape:
    def __init__(self):
        self.count = 0
        self.with_description = 0
        self.metadata_keys = Counter()
        self.nested_keys = defaultdict(Counter)

    def add(self, log):
        self.count += 1
        if isinstance(log.description, str) and log.description.strip():
            self.with_description += 1
        metadata = log.metadata if isinstance(log.metadata, dict) else {}
        self.metadata_keys.update({_key(name) for name in metadata})
        for container in NESTED_KEYS:
            value = metadata.get(container)
            if isinstance(value, dict):
                self.nested_keys[container].update({_key(name) for name in value})


class Command(BaseCommand):
    help = (
        "Read-only report of audit rows that the History journals show as a "
        "generic action, grouped by shape. Prints counts and key names only."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--organization",
            required=True,
            help='One institution id, or "all".',
        )

    def handle(self, *args, **options):
        scope = options["organization"]
        if scope == "all":
            organization_ids = list(
                Organization.objects.order_by("pk").values_list("pk", flat=True)
            )
        else:
            try:
                organization_id = int(scope)
            except ValueError:
                raise CommandError('Use an institution id or "all".') from None
            if not Organization.objects.filter(pk=organization_id).exists():
                raise CommandError("The requested institution does not exist.")
            organization_ids = [organization_id]

        with _read_only_snapshot() as database_read_only:
            report = self._collect(organization_ids)
        self._write(report, len(organization_ids), database_read_only)

    def _collect(self, organization_ids):
        report = {
            "total": 0,
            "catalogue": 0,
            "with_description": 0,
            "unknown": defaultdict(_Shape),
            "missing": defaultdict(_Shape),
        }
        for organization_id in organization_ids:
            logs = (
                AuditLog.objects.filter(organization_id=organization_id)
                .select_related("user")
                .order_by("pk")
            )
            for batch in iter_log_batches(logs):
                for log, projected, _flags in build_batch_projections(
                    batch, organization_id
                ):
                    report["total"] += 1
                    if isinstance(log.description, str) and log.description.strip():
                        report["with_description"] += 1
                    shape = (_code(log.action), _code(log.object_type))
                    if projected.action_code == GENERIC_ACTION:
                        report["unknown"][shape].add(log)
                        continue
                    missing = missing_sentence_facts(
                        projected.action_code, projected.facts
                    )
                    if missing:
                        key = (projected.action_code, *shape, ",".join(missing))
                        report["missing"][key].add(log)
                    else:
                        report["catalogue"] += 1
        return report

    def _write(self, report, institution_count, database_read_only):
        out = self.stdout.write
        unknown = report["unknown"]
        missing = report["missing"]
        out("Audit journal coverage (read-only, counts and key names only)")
        out(f"Institutions scanned: {institution_count}")
        out(f"Read-only database transaction: {'yes' if database_read_only else 'no'}")
        out(f"Total entries: {report['total']}")
        out(f"Catalogue sentences: {report['catalogue']}")
        out(
            "Generic, unknown code or shape: "
            f"{sum(shape.count for shape in unknown.values())}"
        )
        out(
            "Generic, missing sentence facts: "
            f"{sum(shape.count for shape in missing.values())}"
        )
        out(f"Entries with a non-empty description: {report['with_description']}")

        out("")
        out("== Unknown code or shape (action / object_type) ==")
        for (action, object_type), shape in self._sorted(unknown):
            out(
                f"{shape.count}\taction={action}\tobject_type={object_type}"
                f"\twith_description={shape.with_description}"
            )
            self._write_keys(shape)

        out("")
        out("== Missing sentence facts (catalogue code / action / object_type) ==")
        for (code, action, object_type, names), shape in self._sorted(missing):
            out(
                f"{shape.count}\tcode={code}\taction={action}"
                f"\tobject_type={object_type}\tmissing={names}"
                f"\twith_description={shape.with_description}"
            )
            self._write_keys(shape)

    @staticmethod
    def _sorted(shapes):
        return sorted(shapes.items(), key=lambda item: (-item[1].count, item[0]))

    def _write_keys(self, shape):
        self.stdout.write(f"\tmetadata keys: {self._keys(shape.metadata_keys)}")
        for container in NESTED_KEYS:
            if shape.nested_keys[container]:
                self.stdout.write(
                    f"\t{container} keys: {self._keys(shape.nested_keys[container])}"
                )

    @staticmethod
    def _keys(counter):
        if not counter:
            return "(none)"
        return ", ".join(
            f"{name}={count}"
            for name, count in sorted(counter.items(), key=lambda i: (-i[1], i[0]))
        )
