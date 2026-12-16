"""Shared database snapshot context for read-only diagnostic workflows."""

from contextlib import contextmanager

from django.db import connection, transaction


@contextmanager
def read_only_snapshot(conn=connection):
    """Run reads in a PostgreSQL read-only snapshot when this call owns the transaction.

    On PostgreSQL, an outermost call runs all enclosed reads in one REPEATABLE
    READ, READ ONLY transaction, so writes fail and the reads share a snapshot.
    Other engines and calls nested in an existing transaction run unchanged and
    yield ``False``. The caller remains responsible for authorization and scope.
    """
    if conn.vendor != "postgresql" or conn.in_atomic_block:
        yield False
        return
    with transaction.atomic(using=conn.alias):
        with conn.cursor() as cursor:
            cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        yield True
