"""Prove that the connected PostgreSQL server is the local prod-copy cluster.

SECURITY: a loopback host and a ``_prodcopy`` database name do not prove the
server runs on this machine; a loopback port can be a tunnel or a container
port forward to a shared or production server. Before any prod-copy write,
three independent proofs must hold, and every failure is a refusal (the
checks fail closed and never print the marker):

1. No production sign: the server hosts no ``polypbase`` database owned by a
   ``box1902_*`` role.
2. Local proof: the server must see this connection come from a loopback
   client address (``inet_client_addr()``; NULL means a Unix socket), which
   already rules out a container port forward. It reports its data directory, port, postmaster start time and
   the pid of the backend serving this connection. The data
   directory must exist on this machine and hold a ``postmaster.pid`` naming
   that directory, that port and that start time; the postmaster pid it
   names must be a running local ``postgres`` process, and the backend pid
   must be a running local ``postgres`` process whose parent is that
   postmaster. A remote server, even one reached through a loopback tunnel,
   cannot satisfy this: its backend is not a child of a local postmaster
   whose lock file lives at the reported path. The process table is read
   without elevated rights (Toolhelp on Windows, /proc or ps elsewhere).
3. Marker: a one-time setup (``manage.py prodcopy_server init``, run by
   ``restore-prod-copy.ps1 -InitProdCopyServer``) stores a random marker as a
   comment on the cluster's ``postgres`` database and, with the cluster's
   system identifier, in a file at a fixed path outside the repository
   (``~/.polypbase/prodcopy-server-marker``) restricted to the current
   account. There is no path override. The setup itself requires the local
   proof, so it can never mark a remote server.
"""

import os
from pathlib import Path
import re
import secrets
import subprocess
import sys

from django.conf import settings
from django.core.management.base import CommandError
from django.db import DatabaseError, connection

LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
MARKER_DATABASE = "postgres"
MARKER_COMMENT_PREFIX = "polypbase-prodcopy-local:"
MARKER_PATTERN = re.compile(rf"^{re.escape(MARKER_COMMENT_PREFIX)}[0-9a-f]{{64}}$")
SYSTEM_IDENTIFIER_PATTERN = re.compile(r"^system_identifier=(\d+)$")
# A "polypbase" database owned by a box1902_* role is the production cluster.
# Bare box1902_* roles, or box1902-owned disposable databases, are not a sign:
# the disposable CI cluster legitimately has both for migration testing.
PRODUCTION_OWNER_PATTERN = "box1902\\_%"
PRODUCTION_DATABASE = "polypbase"
# postmaster.pid stores the start time in whole seconds, taken a moment
# before pg_postmaster_start_time(); a slow shared-memory setup can widen
# the gap, so allow a minute.
START_TIME_TOLERANCE_SECONDS = 60
POSTGRES_PROCESS_NAMES = frozenset({"postgres", "postgres.exe"})


def marker_file_path():
    """Fixed marker path outside the repository; deliberately not overridable."""
    return Path.home() / ".polypbase" / "prodcopy-server-marker"


def require_local_debug_postgres():
    """Refuse anything but a loopback, debug-enabled PostgreSQL connection."""
    host = str(settings.DATABASES.get("default", {}).get("HOST") or "")
    if host not in LOCAL_HOSTS:
        raise CommandError(
            f"Refusing to run: the database host {host!r} must be one of"
            f" {sorted(LOCAL_HOSTS)}. The production copy must stay on the"
            " local machine."
        )
    if not settings.DEBUG:
        raise CommandError(
            "Refusing to run: DEBUG must be enabled (DJANGO_DEBUG=1) so this"
            " command can never run against a hardened deployment."
        )
    if connection.vendor != "postgresql":
        raise CommandError(
            "Refusing to run: the prod-copy server marker only exists on PostgreSQL."
        )


def _query_one(cursor, sql, params=()):
    try:
        cursor.execute(sql, params)
        return cursor.fetchone()
    except DatabaseError as error:
        raise CommandError(
            "Refusing to run: could not check the server identity"
            f" ({type(error).__name__}). Failing closed; reading the data"
            " directory and control data needs a superuser (the local restore"
            " owner). Nothing was changed."
        ) from None


def refuse_production_signs(cursor):
    """Refuse a server that shows a production sign."""
    (production_owned,) = _query_one(
        cursor,
        "SELECT count(*) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba"
        " WHERE d.datname = %s AND r.rolname LIKE %s",
        [PRODUCTION_DATABASE, PRODUCTION_OWNER_PATTERN],
    )
    if production_owned:
        raise CommandError(
            "Refusing to run: the connected server hosts the production"
            " 'polypbase' database owned by a box1902_* role, a sign of the"
            " production cluster. Nothing was changed."
        )


def server_facts(cursor):
    """Facts the server reports about itself, for the local proof."""
    row = _query_one(
        cursor,
        "SELECT current_setting('data_directory'), current_setting('port')::int,"
        " pg_backend_pid(),"
        " floor(extract(epoch FROM pg_postmaster_start_time()))::bigint,"
        " (SELECT system_identifier FROM pg_control_system()),"
        " inet_client_addr() IS NULL"
        " OR host(inet_client_addr()) IN ('127.0.0.1', '::1')",
    )
    data_directory, port, backend_pid, started, system_identifier, client_loopback = row
    return {
        "client_loopback": bool(client_loopback),
        "data_directory": data_directory,
        "port": int(port),
        "backend_pid": int(backend_pid),
        "started": int(started),
        "system_identifier": str(system_identifier),
    }


def _same_path(left, right):
    return os.path.normcase(os.path.normpath(left)) == os.path.normcase(
        os.path.normpath(right)
    )


def _windows_process_table():
    """Map pid -> (parent pid, executable name) via Toolhelp; no rights needed."""
    import ctypes
    from ctypes import wintypes

    class ProcessEntry(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_size_t),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    snapshot = kernel32.CreateToolhelp32Snapshot(0x2, 0)  # TH32CS_SNAPPROCESS
    if snapshot in (None, ctypes.c_void_p(-1).value):
        raise OSError("CreateToolhelp32Snapshot failed")
    table = {}
    try:
        entry = ProcessEntry()
        entry.dwSize = ctypes.sizeof(ProcessEntry)
        ok = kernel32.Process32FirstW(snapshot, ctypes.byref(entry))
        while ok:
            table[int(entry.th32ProcessID)] = (
                int(entry.th32ParentProcessID),
                entry.szExeFile,
            )
            ok = kernel32.Process32NextW(snapshot, ctypes.byref(entry))
    finally:
        kernel32.CloseHandle(snapshot)
    return table


def local_process(pid):
    """Return (parent pid, executable name) of a local process, or None."""
    if sys.platform == "win32":
        return _windows_process_table().get(pid)
    stat = Path(f"/proc/{pid}/stat")
    if Path("/proc/self/stat").exists():
        try:
            text = stat.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return None
        name = text[text.index("(") + 1 : text.rindex(")")]
        parent = int(text[text.rindex(")") + 2 :].split()[1])
        return parent, name
    result = subprocess.run(
        ["ps", "-o", "ppid=,comm=", "-p", str(pid)],
        capture_output=True,
        text=True,
        check=False,
    )
    fields = result.stdout.strip().split(None, 1)
    if result.returncode != 0 or len(fields) != 2:
        return None
    return int(fields[0]), Path(fields[1]).name


def _not_local(reason):
    return CommandError(
        "Refusing to run: the connected server is not proven to run on this"
        f" machine ({reason}). A loopback port can be a tunnel or a container"
        " port forward; the prod-copy cluster must be a PostgreSQL server"
        " installed on this machine whose data directory and postmaster.pid"
        " this account can read. Nothing was changed."
    )


def prove_local_server(facts, process_lookup=local_process):
    """Prove the server's data directory and processes are on this machine."""
    if not facts["client_loopback"]:
        # Cheap first sign: behind a container port forward or a forward to
        # another host, the server sees a non-loopback client address.
        raise _not_local("it sees this connection come from a non-loopback client")
    data_directory = Path(facts["data_directory"])
    if not data_directory.is_absolute() or not data_directory.is_dir():
        raise _not_local("its data directory does not exist on this machine")
    try:
        lines = (
            (data_directory / "postmaster.pid")
            .read_text(encoding="utf-8", errors="replace")
            .splitlines()
        )
    except OSError:
        raise _not_local(
            "its postmaster.pid cannot be read; grant this account read access"
            " to the data directory"
        ) from None
    try:
        postmaster_pid = int(lines[0].strip())
        lock_directory = lines[1].strip()
        lock_started = int(lines[2].strip())
        lock_port = int(lines[3].strip())
    except (IndexError, ValueError):
        raise _not_local("its postmaster.pid is malformed") from None
    if not _same_path(lock_directory, facts["data_directory"]):
        raise _not_local("postmaster.pid names another data directory")
    if lock_port != facts["port"]:
        raise _not_local("postmaster.pid names another port")
    if abs(lock_started - facts["started"]) > START_TIME_TOLERANCE_SECONDS:
        raise _not_local("postmaster.pid belongs to another server start")
    postmaster = process_lookup(postmaster_pid)
    if postmaster is None or postmaster[1].lower() not in POSTGRES_PROCESS_NAMES:
        raise _not_local("the postmaster named by postmaster.pid is not running")
    backend = process_lookup(facts["backend_pid"])
    if (
        backend is None
        or backend[1].lower() not in POSTGRES_PROCESS_NAMES
        or backend[0] != postmaster_pid
    ):
        raise _not_local(
            "the backend serving this connection is not a child of that local"
            " postmaster"
        )


def load_local_marker():
    """Read and validate the marker file; fail closed when unusable."""
    path = marker_file_path()
    try:
        lines = path.read_text(encoding="utf-8").split()
    except OSError:
        raise CommandError(
            f"Refusing to run: the local prod-copy server marker file {path} is"
            " missing or unreadable. Run the one-time setup"
            " (scripts/restore-prod-copy.ps1 -InitProdCopyServer) on the local"
            " cluster first; this command fails closed when the server identity"
            " cannot be checked. The marker value is never printed."
        ) from None
    identifier = SYSTEM_IDENTIFIER_PATTERN.match(lines[1]) if len(lines) == 2 else None
    if not (MARKER_PATTERN.match(lines[0]) and identifier):
        raise CommandError(
            f"Refusing to run: the marker file {path} is not a valid prod-copy"
            " server marker; delete it and re-run the one-time setup"
            " (scripts/restore-prod-copy.ps1 -InitProdCopyServer)."
        )
    if os.name == "posix" and path.stat().st_mode & 0o077:
        raise CommandError(
            f"Refusing to run: the marker file {path} is readable by other"
            " accounts; delete it and re-run the one-time setup."
        )
    return lines[0], identifier.group(1)


def _server_marker(cursor):
    row = _query_one(
        cursor,
        "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d"
        " WHERE d.datname = %s",
        [MARKER_DATABASE],
    )
    return row[0] if row else None


def require_local_prodcopy_server(*, expected_database=None):
    """Run every identity proof against the current connection."""
    with connection.cursor() as cursor:
        if expected_database is not None and _query_one(
            cursor, "SELECT current_database()"
        ) != (expected_database,):
            raise CommandError(
                f"Refusing to run: the connected database is not {expected_database}."
            )
        refuse_production_signs(cursor)
        facts = server_facts(cursor)
        prove_local_server(facts)
        local_marker, system_identifier = load_local_marker()
        server_marker = _server_marker(cursor)
    if server_marker is None:
        raise CommandError(
            "Refusing to run: the connected server carries no prod-copy marker"
            " comment on its admin database; it is not the marked local"
            " cluster. Run the one-time setup on the local machine first."
        )
    if server_marker != local_marker or facts["system_identifier"] != system_identifier:
        raise CommandError(
            "Refusing to run: the connected server's prod-copy marker does not"
            " match the local marker file, so the server is not the marked"
            " local cluster. Marker values are never printed."
        )


def _restrict_to_current_account(path):
    """Restrict the marker file to the current account, or raise OSError."""
    if os.name == "posix":
        os.chmod(path, 0o600)
        if path.stat().st_mode & 0o077:
            raise OSError("permissions still allow other accounts")
        return
    user = os.environ.get("USERNAME")
    if not user:
        raise OSError("USERNAME is not set")
    result = subprocess.run(
        ["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:F"],
        capture_output=True,
        check=False,
    )
    if result.returncode != 0:
        raise OSError(f"icacls exited with {result.returncode}")


def _write_marker_file(descriptor, text):
    with os.fdopen(descriptor, "w", encoding="ascii") as handle:
        handle.write(text)


def _set_server_comment(cursor, marker):
    # Dollar-quoted literal: the marker is a fixed prefix plus hex, and
    # COMMENT ... IS does not take a bound parameter.
    cursor.execute(f"COMMENT ON DATABASE {MARKER_DATABASE} IS $m${marker}$m$")


def initialize_marker():
    """One-time setup: mark the proven-local cluster and save the marker file.

    SECURITY: the local proof runs first, so a tunnel or a remote server is
    never marked. Once this run has created the marker file, ANY failure
    (writing it, restricting it to the current account, setting the server
    comment, or an interruption) deletes the file and aborts, so a partial
    setup never leaves a marker behind.
    """
    path = marker_file_path()
    if path.exists():
        raise CommandError(
            f"A prod-copy server marker already exists at {path}. Delete that"
            " file first to rotate the marker; the current value is never"
            " printed."
        )
    with connection.cursor() as cursor:
        refuse_production_signs(cursor)
        facts = server_facts(cursor)
        prove_local_server(facts)
        marker = MARKER_COMMENT_PREFIX + secrets.token_hex(32)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # O_EXCL: this run owns the file from here on, so deleting it on
        # failure never removes a marker created by someone else.
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        step = "writing the marker file"
        descriptor_open = True
        try:
            _write_marker_file(
                descriptor,
                f"{marker}\nsystem_identifier={facts['system_identifier']}\n",
            )
            descriptor_open = False
            step = "restricting the marker file to the current account"
            _restrict_to_current_account(path)
            step = "setting the server marker comment"
            _set_server_comment(cursor, marker)
        except BaseException as error:
            if descriptor_open:
                # Windows cannot delete a file that is still open.
                try:
                    os.close(descriptor)
                except OSError:
                    pass  # already closed by the failed write
            path.unlink(missing_ok=True)
            if not isinstance(error, Exception):
                raise
            raise CommandError(
                f"Prod-copy marker setup failed while {step}"
                f" ({type(error).__name__}); the marker file was deleted and"
                " nothing was marked."
            ) from None
    return path
