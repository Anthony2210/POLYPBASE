"""Set up or check the local prod-copy server marker.

SECURITY: ``init`` marks the connected cluster as the local prod-copy server
only after proving it runs on this machine (see
``apps.accounts.prodcopy_server``); ``check`` runs every identity proof the
restore script needs before any DROP, CREATE or restore. Both refuse a
non-loopback host, DEBUG off, and non-PostgreSQL databases, fail closed, and
never print the marker. The restore script runs this command with
``POSTGRES_DB=postgres``, because the marker lives on the cluster and the
prod-copy database may not exist yet.
"""

from django.core.management.base import BaseCommand

from apps.accounts.prodcopy_server import (
    initialize_marker,
    require_local_debug_postgres,
    require_local_prodcopy_server,
)


class Command(BaseCommand):
    help = (
        "init: prove the connected PostgreSQL server runs on this machine, then"
        " mark it as the local prod-copy cluster (one-time). check: prove the"
        " connected server is that marked local cluster. Never prints the"
        " marker."
    )
    requires_system_checks = []

    def add_arguments(self, parser):
        parser.add_argument("action", choices=("init", "check"))

    def handle(self, *args, **options):
        require_local_debug_postgres()
        if options["action"] == "init":
            path = initialize_marker()
            self.stdout.write(
                self.style.SUCCESS(
                    "Prod-copy server marker installed on the proven-local"
                    f" cluster and saved at {path}. The marker value is never"
                    " printed."
                )
            )
            return
        require_local_prodcopy_server()
        self.stdout.write(
            self.style.SUCCESS(
                "The connected server is the marked local prod-copy cluster."
            )
        )
