"""Measure progressive Overview requests on an attested synthetic PostgreSQL database."""

import sys
from argparse import Namespace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "backend"))


def main():
    if len(sys.argv) != 1:
        raise SystemExit("This runner accepts no database overrides or arguments.")

    from config.backend_postgres_ci import Service, check_environment
    from run_backend_postgres_ci import (
        database,
        migrate_full_graph,
        prepare_environment,
    )

    check_environment()
    prepare_environment()

    with Service() as service:
        with database(service, "bootstrap"):
            import django

            django.setup()

            from django.db import connections
            from scripts import benchmark_overview_volume

            service.create_runtime_role()
            with database(service, "overview_progressive", owner="polypbase") as name:
                try:
                    migrate_full_graph(service, name)
                    service.use_django_database(name)
                    benchmark_overview_volume.seed()
                    benchmark_overview_volume.progressive_sweep(
                        Namespace(
                            months=3,
                            windowed=False,
                            max_queries=23,
                            runs=5,
                            visible_boxes=4,
                        )
                    )
                finally:
                    connections.close_all()


if __name__ == "__main__":
    main()
