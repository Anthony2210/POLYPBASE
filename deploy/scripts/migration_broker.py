#!/usr/bin/python3 -I
"""Root-installed broker for ordinary Django migrations; operator-run only.

Usage, only through the sudoers rule in deploy/migration-broker/sudoers:

    sudo -n /usr/local/libexec/polypbase-migration-broker plan  <40-hex commit>
    sudo -n /usr/local/libexec/polypbase-migration-broker apply <40-hex commit>

One invocation holds the deployment lock from start to finish and:

1. checks that the commit is exactly origin/main in a root-owned mirror
   and that its official GitHub CI push run on main is green;
2. stages the commit with git archive into a root-owned release directory and
   installs its locked dependencies with a root-owned uv, wheels only;
3. as polypbase_migrator (PostgreSQL role box1902_migrator through local peer
   authentication, SET ROLE box1902_owner), checks the database identity and
   prints the migration plan;
4. plan mode stops there. Apply mode asks for a typed confirmation, takes a
   verified backup through the deployment backup broker, checks that the plan
   did not change, runs migrate, then migrate --check.

Root never imports application code: this file uses the system Python standard
library only, and Django runs as polypbase_migrator from the root-owned staged
tree. The web checkout, its venv and its .env are never read or executed. No
password is typed, passed or stored. A failure never restores anything; the
backup path and the manual restore pointer are printed instead.

The installation contract is in docs/operations/deployment-operations.md,
"Ordinary migrations with the migration broker".
"""

import datetime
import json
import os
from pathlib import Path
import re
import secrets
import select
import shutil
import signal
import stat
import subprocess
import sys
import threading
import urllib.request

LAUNCHER = Path("/usr/local/libexec/polypbase-migration-broker")
CONFIG = Path("/etc/polypbase/migration-broker.json")
STATE = Path("/var/lib/polypbase/migration-broker")
UV_CACHE = Path("/var/cache/polypbase-migration-broker/uv")
# Same lock file as deploy_release.sh and run_dedicated_migrations.sh, so a
# deploy and a migration never overlap. Root creates it once at install
# (root:polypbase 0660) in a root-owned directory; no script ever creates it.
LOCK_FILE = Path("/var/lib/polypbase/deploy.lock")
LOCK_OWNER_UID = 0
BACKUP_BROKER = Path("/usr/local/libexec/polypbase-deployment-backup")
BACKUP_OK = re.compile(
    r"BACKUP_OK (/var/lib/polypbase/deployment-backups/pre-([0-9a-f]{8})-[0-9]{8}T[0-9]{6}Z\.dump)"
)
GIT = "/usr/bin/git"
TAR = "/usr/bin/tar"
SYSTEM_PYTHON = "/usr/bin/python3"
# The PostgreSQL 18 client directly, not the Debian pg_wrapper.
PSQL = "/usr/lib/postgresql/18/bin/psql"
MIGRATOR_ACCOUNT = "polypbase_migrator"
WEB_ACCOUNT = "polypbase"
BACKUP_ACCOUNT = "polypbase_backup"
MIGRATOR_ROLE = "box1902_migrator"
OWNER_ROLE = "box1902_owner"
MODES = ("plan", "apply")
SHA = re.compile(r"[0-9a-f]{40}")
REQUIRED_CI_JOBS = ("Frontend checks", "Backend checks")
CI_WORKFLOW = ".github/workflows/ci.yml"
CONFIRMATION_TIMEOUT_SECONDS = 600
# Exact line Django migrate --plan prints when the plan is empty.
NO_OPERATIONS = "No planned migration operations."
MIN_FREE_BYTES = 1 << 30
# Child time limits: migrate may legitimately run long; read-only steps may not.
MIGRATE_TIMEOUT_SECONDS = 60 * 60
DJANGO_READ_TIMEOUT_SECONDS = 10 * 60
PSQL_TIMEOUT_SECONDS = 60
SAFE_ENV = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "LANG": "C.UTF-8"}
# Product decision: the only criteria that make a migration exceptional.
EXCEPTIONAL_REMINDER = (
    "The running application keeps its current code until you run the normal deploy.",
    "Stop and use the exceptional dedicated migrator if any migration in this plan:",
    "- deletes or rewrites existing rows;",
    "- drops a column or table;",
    "- changes PostgreSQL roles, grants or ownership;",
    "- is not compatible with the code running between migrate and deploy;",
    "- or holds long locks on large tables.",
)
RESTORE_POINTER = (
    "docs/operations/deployment-operations.md, "
    '"Ordinary migrations with the migration broker", "After a failure"'
)


class BrokerError(RuntimeError):
    """A refusal with a fixed, non-sensitive message."""


class Output:
    """Write every line to stdout and, once known, to the root-only release log."""

    def __init__(self):
        self.log = None

    def open_log(self, path):
        descriptor = os.open(
            path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600
        )
        self.log = os.fdopen(descriptor, "w", encoding="utf-8")

    def line(self, text, *, error=False):
        print(text, file=sys.stderr if error else sys.stdout, flush=True)
        if self.log is not None:
            self.log.write(text + "\n")
            self.log.flush()


class State:
    """What a failure report needs to say: step, schema state and backup."""

    def __init__(self, mode, target):
        self.mode = mode
        self.target = target
        self.step = "arguments"
        # INVARIANT: "unchanged" until migrate starts; it can never go back.
        self.schema = "unchanged"
        self.backup = None
        self.release = None


def parse_arguments(argv):
    if len(argv) != 2:
        raise BrokerError("usage: plan|apply <full 40-character commit SHA>")
    mode, target = argv
    if mode not in MODES:
        raise BrokerError("mode must be plan or apply")
    if SHA.fullmatch(target) is None:
        raise BrokerError("target commit must be a full lowercase 40-character SHA")
    return mode, target


def require_path(path, *, directory=False, executable=False):
    """Refuse links, non-root owners and group/other-writable paths or ancestors."""
    for parent in reversed(Path(path).parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise BrokerError(f"unsafe parent directory for {path}")
    info = Path(path).lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise BrokerError(f"unsafe trusted path {path}")
    if executable and not info.st_mode & 0o100:
        raise BrokerError(f"{path} is not executable")
    return info


def require_uv_cache(cache=UV_CACHE):
    """Refuse a missing or wrong uv cache directory with the path and the fix.

    The one-time root installation creates /var/cache/polypbase-migration-broker
    and its uv/ subdirectory (root:root 0700). Without the subdirectory uv fails
    late with an opaque error, so the cache is checked before any other work.
    """
    infos = {}
    for path in (cache.parent, cache):
        try:
            infos[path] = require_path(path, directory=True)
        except FileNotFoundError:
            raise BrokerError(
                f"{path} is missing; the one-time root installation creates it with: "
                f"install -d -o root -g root -m 0700 {path}"
            ) from None
        except BrokerError as error:
            raise BrokerError(
                f"{path} is not a safe root-owned directory ({error}); "
                f"recreate it with: install -d -o root -g root -m 0700 {path}"
            ) from None
    for path, info in infos.items():
        if (info.st_mode & 0o777) != 0o700:
            raise BrokerError(
                f"{path} must be mode 0700 root:root; "
                f"fix: chown root:root {path} && chmod 0700 {path}"
            )
    return infos[cache]


def load_config(path=CONFIG):
    require_path(path)
    try:
        config = json.loads(Path(path).read_bytes())
    except ValueError as error:
        raise BrokerError("configuration is not valid JSON") from error
    if not isinstance(config, dict) or set(config) != {
        "repository_url",
        "github_repository",
        "uv",
        "database",
    }:
        raise BrokerError(
            "configuration keys must be exactly repository_url, github_repository, uv, database"
        )
    slug = config["github_repository"]
    if (
        not isinstance(slug, str)
        or re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", slug) is None
    ):
        raise BrokerError("github_repository must be owner/name")
    if config["repository_url"] != f"https://github.com/{slug}.git":
        raise BrokerError(
            "repository_url must be the https clone URL of github_repository"
        )
    uv = config["uv"]
    if not isinstance(uv, str) or not uv.startswith("/"):
        raise BrokerError("uv must be an absolute path")
    database = config["database"]
    if (
        not isinstance(database, dict)
        or set(database) != {"NAME", "HOST", "PORT"}
        or not all(isinstance(value, str) for value in database.values())
        or re.fullmatch(r"[a-z_][a-z0-9_]*", database["NAME"]) is None
        or re.fullmatch(r"[0-9]{1,5}", database["PORT"]) is None
        # Peer authentication needs the local socket; a TCP host would need a password.
        or not database["HOST"].startswith("/")
    ):
        raise BrokerError(
            "database must be exactly NAME, HOST (socket directory) and PORT"
        )
    return config


def isolated_accounts():
    """Return the migrator's (uid, gid); refuse any identity shared with web or root."""
    import grp
    import pwd

    try:
        migrator = pwd.getpwnam(MIGRATOR_ACCOUNT)
        web = pwd.getpwnam(WEB_ACCOUNT)
        pwd.getpwnam(BACKUP_ACCOUNT)
    except KeyError as error:
        raise BrokerError("a required system account is missing") from error
    migrator_groups = set(os.getgrouplist(migrator.pw_name, migrator.pw_gid))
    web_groups = set(os.getgrouplist(web.pw_name, web.pw_gid))
    group = grp.getgrgid(migrator.pw_gid)
    if (
        migrator.pw_uid in (0, web.pw_uid)
        or 0 in migrator_groups
        or migrator_groups & web_groups
        or set(group.gr_mem) - {MIGRATOR_ACCOUNT}
    ):
        raise BrokerError(
            "polypbase_migrator is not isolated from root and the web account"
        )
    return migrator.pw_uid, migrator.pw_gid


def web_account_can_write(directory):
    """Ask the kernel, as the web account, so ACLs count too."""
    import pwd

    web = pwd.getpwnam(WEB_ACCOUNT)
    result = subprocess.run(
        ["/usr/bin/test", "-w", str(directory)],
        user=web.pw_uid,
        group=web.pw_gid,
        extra_groups=[],
        env=SAFE_ENV,
        cwd="/",
        stdin=subprocess.DEVNULL,
        timeout=30,
    )
    return result.returncode == 0


def acquire_lock(path=LOCK_FILE):
    """Hold the deploy lock without creating, truncating or following it.

    The web account must not be able to replace the file: its directory must be
    root-owned and not writable by that account, and after locking the path must
    still name the locked inode.
    """
    parent = Path(path).parent
    require_path(parent, directory=True)
    if web_account_can_write(parent):
        raise BrokerError(f"lock directory {parent} is writable by {WEB_ACCOUNT}")
    try:
        descriptor = os.open(
            path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK
        )
    except OSError as error:
        raise BrokerError(
            f"deploy lock {path} is missing or unsafe; root creates it at install"
        ) from error
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != LOCK_OWNER_UID:
        os.close(descriptor)
        raise BrokerError("deploy lock must be a regular file owned by root")
    import fcntl

    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as error:
        os.close(descriptor)
        raise BrokerError(
            "another deployment or migration is already running"
        ) from error
    try:
        current = os.lstat(path)
    except OSError:
        current = None
    if current is None or (current.st_dev, current.st_ino) != (
        info.st_dev,
        info.st_ino,
    ):
        os.close(descriptor)
        raise BrokerError(f"deploy lock {path} was replaced while locking")
    return descriptor


def trusted_git(git_dir, *args, **kwargs):
    """Git on the root-owned mirror only, with no system, global or hook config."""
    env = dict(
        SAFE_ENV,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL="/dev/null",
        GIT_TERMINAL_PROMPT="0",
    )
    return subprocess.run(
        [
            GIT,
            "--no-pager",
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            "-c",
            "protocol.https.allow=always",
            f"--git-dir={git_dir}",
            *args,
        ],
        env=env,
        stdin=subprocess.DEVNULL,
        cwd="/",
        timeout=300,
        **kwargs,
    )


def update_mirror(mirror, repository_url):
    if not mirror.exists():
        result = trusted_git(mirror, "init", "--quiet", "--bare")
        if result.returncode != 0:
            raise BrokerError("could not create the root-owned repository mirror")
    require_path(mirror, directory=True)
    result = trusted_git(
        mirror,
        "fetch",
        "--quiet",
        "--no-tags",
        "--prune",
        repository_url,
        "+refs/heads/main:refs/remotes/origin/main",
    )
    if result.returncode != 0:
        raise BrokerError("could not fetch origin/main into the root-owned mirror")


def require_on_origin_main(mirror, target):
    """Same rule as the deploy: the target must be exactly origin/main."""
    head = trusted_git(
        mirror,
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/remotes/origin/main^{commit}",
        capture_output=True,
        text=True,
    )
    if head.returncode != 0 or head.stdout.strip() != target:
        raise BrokerError("origin/main does not match the requested commit")


def fetch_json(url):
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "User-Agent": "polypbase-migration-broker",
        },
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.loads(response.read())


def require_verified_ci(slug, target, fetch=fetch_json):
    """Same criteria as deploy_vm.ps1 -UseVerifiedGitHubCi; any doubt refuses."""
    try:
        base = f"https://api.github.com/repos/{slug}/actions"
        runs = fetch(
            f"{base}/runs?head_sha={target}&event=push&branch=main&per_page=100"
        )
        candidates = [
            run
            for run in runs.get("workflow_runs", [])
            if run.get("head_sha") == target
            and run.get("head_branch") == "main"
            and run.get("event") == "push"
            and run.get("path") == CI_WORKFLOW
            and str(run.get("repository", {}).get("full_name", "")).lower()
            == slug.lower()
            and str(run.get("head_repository", {}).get("full_name", "")).lower()
            == slug.lower()
        ]
        if len(candidates) != 1:
            raise BrokerError(
                f"expected exactly one official CI push run on main, found {len(candidates)}"
            )
        run = candidates[0]
        if run.get("status") != "completed" or run.get("conclusion") != "success":
            raise BrokerError("the CI run for the target commit is not successful")
        jobs = fetch(f"{base}/runs/{int(run['id'])}/jobs?filter=latest&per_page=100")
        listed = jobs.get("jobs", [])
        if int(jobs.get("total_count", -1)) != len(listed):
            raise BrokerError("the CI job list is incomplete")
        for name in REQUIRED_CI_JOBS:
            matching = [
                job
                for job in listed
                if job.get("name") == name and job.get("head_sha") == target
            ]
            if len(matching) != 1:
                raise BrokerError(f"expected exactly one CI job named {name}")
            if (
                matching[0].get("status") != "completed"
                or matching[0].get("conclusion") != "success"
            ):
                raise BrokerError(f"CI job {name} is not successful")
        return int(run["id"])
    except BrokerError:
        raise
    except Exception as error:
        raise BrokerError(
            "GitHub CI verification is unavailable or malformed"
        ) from error


def stage_release(mirror, target, release, uv):
    """Export the commit and install its locked wheels; nothing here is the web checkout."""
    source = release / "source"
    source.mkdir(mode=0o755)
    archive = subprocess.Popen(
        [
            GIT,
            "-c",
            "core.hooksPath=/dev/null",
            f"--git-dir={mirror}",
            "archive",
            "--format=tar",
            target,
        ],
        env=dict(SAFE_ENV, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null"),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        cwd="/",
    )
    extract = subprocess.run(
        [TAR, "-x", "--no-same-owner", "--no-same-permissions", "-C", str(source)],
        stdin=archive.stdout,
        env=SAFE_ENV,
        cwd="/",
        timeout=300,
    )
    archive.stdout.close()
    if archive.wait(timeout=300) != 0 or extract.returncode != 0:
        raise BrokerError("could not export the target commit")
    if (source / "backend/.env").exists() or (source / "backend/.env").is_symlink():
        raise BrokerError("the staged tree must not contain backend/.env")
    require_path(Path(uv), executable=True)
    require_path(UV_CACHE, directory=True)
    # --no-build: root installs only hash-locked wheels and never runs a build
    # backend. The project itself has no build system, so it is never built.
    env = dict(
        SAFE_ENV,
        UV_CACHE_DIR=str(UV_CACHE),
        UV_PYTHON=SYSTEM_PYTHON,
        UV_PYTHON_DOWNLOADS="never",
        UV_NO_CONFIG="1",
        UV_LINK_MODE="copy",
    )
    result = subprocess.run(
        [uv, "sync", "--frozen", "--no-build", "--no-editable"],
        cwd=source,
        env=env,
        stdin=subprocess.DEVNULL,
        timeout=1800,
    )
    python = source / ".venv/bin/python"
    if result.returncode != 0 or not python.exists():
        raise BrokerError(
            "could not install the locked dependencies in the staged tree"
        )
    return source


def migrator_environment(database):
    """No password: peer authentication on the local socket maps the OS account."""
    return dict(
        SAFE_ENV,
        PYTHON_DOTENV_DISABLED="1",
        DJANGO_SETTINGS_MODULE="config.settings",
        # Django refuses to start without a key; migrations never sign anything.
        # A fresh random value per run is never stored and is not the web key.
        DJANGO_SECRET_KEY=secrets.token_urlsafe(50),
        POSTGRES_DB=database["NAME"],
        POSTGRES_USER=MIGRATOR_ROLE,
        POSTGRES_HOST=database["HOST"],
        POSTGRES_PORT=database["PORT"],
        POSTGRES_SSLMODE="disable",
        PGOPTIONS=f"-c role={OWNER_ROLE}",
    )


def run_as_migrator(command, *, cwd, env, identity, output, timeout, capture=False):
    """Run a command as polypbase_migrator, streaming its output into the log.

    On expiry the whole child process group is killed and the step fails; the
    caller's schema state says whether migrate had started.
    """
    uid, gid = identity
    process = subprocess.Popen(
        command,
        cwd=cwd,
        env=env,
        user=uid,
        group=gid,
        extra_groups=[],
        umask=0o077,
        start_new_session=True,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    lines = []

    def read():
        for line in process.stdout:
            line = line.rstrip("\n")
            lines.append(line)
            if not capture:
                output.line(line)

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    try:
        status = process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        reader.join(timeout=5)
        raise BrokerError(
            f"{Path(command[0]).name} exceeded {timeout} seconds and was killed"
        ) from None
    reader.join()
    return status, lines


def django(source, *args):
    # -E -s: ignore PYTHON* variables and user site; the script directory
    # (the root-owned staged backend) is the import root.
    return [
        str(source / ".venv/bin/python"),
        "-E",
        "-s",
        "-B",
        str(source / "backend/manage.py"),
        *args,
    ]


def require_database_identity(database, env, identity, output):
    status, lines = run_as_migrator(
        [
            PSQL,
            "-X",
            "-w",
            "-q",
            "-A",
            "-t",
            "-v",
            "ON_ERROR_STOP=1",
            "-h",
            database["HOST"],
            "-p",
            database["PORT"],
            "-U",
            MIGRATOR_ROLE,
            "-d",
            database["NAME"],
            "-c",
            "SELECT session_user, current_user, s.rolsuper, c.rolsuper"
            " FROM pg_catalog.pg_roles s, pg_catalog.pg_roles c"
            " WHERE s.rolname = session_user AND c.rolname = current_user",
        ],
        cwd="/",
        env=env,
        identity=identity,
        output=output,
        timeout=PSQL_TIMEOUT_SECONDS,
        capture=True,
    )
    expected = f"{MIGRATOR_ROLE}|{OWNER_ROLE}|f|f"
    if status != 0 or lines != [expected]:
        raise BrokerError(
            f"database identity must be {expected} through passwordless peer authentication"
        )


def migration_plan(source, env, identity, output):
    status, lines = run_as_migrator(
        django(source, "migrate", "--plan"),
        cwd=source,
        env=env,
        identity=identity,
        output=output,
        timeout=DJANGO_READ_TIMEOUT_SECONDS,
        capture=True,
    )
    if status != 0:
        raise BrokerError("migrate --plan failed")
    return lines


def pending(source, env, identity, output):
    status, _ = run_as_migrator(
        django(source, "migrate", "--check", "--noinput"),
        cwd=source,
        env=env,
        identity=identity,
        output=output,
        timeout=DJANGO_READ_TIMEOUT_SECONDS,
        capture=True,
    )
    if status not in (0, 1):
        raise BrokerError("migrate --check failed")
    return status == 1


def confirm(target, output, stream=None, timeout=CONFIRMATION_TIMEOUT_SECONDS):
    """Return only if the operator typed the exact phrase before the timeout."""
    stream = sys.stdin if stream is None else stream
    phrase = f"apply {target[:8]}"
    output.line("")
    for line in EXCEPTIONAL_REMINDER:
        output.line(line)
    output.line(
        f'MIGRATION_CONFIRM type exactly "{phrase}" then Enter to back up and apply:'
    )
    ready, _, _ = select.select([stream], [], [], timeout)
    answer = stream.readline() if ready else ""
    if answer.rstrip("\r\n") != phrase:
        raise BrokerError(
            "confirmation did not match; nothing was backed up or applied"
        )


def take_backup(target, output):
    """Use the existing backup broker as polypbase_backup; never its internals."""
    import pwd

    backup = pwd.getpwnam(BACKUP_ACCOUNT)
    require_path(BACKUP_BROKER, executable=True)
    result = subprocess.run(
        [str(BACKUP_BROKER), target],
        user=backup.pw_uid,
        group=backup.pw_gid,
        extra_groups=[],
        env=SAFE_ENV,
        cwd="/",
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        text=True,
        timeout=3600,
    )
    lines = result.stdout.splitlines()
    for line in lines:
        output.line(line)
    match = BACKUP_OK.fullmatch(lines[-1]) if result.returncode == 0 and lines else None
    if match is None or match[2] != target[:8]:
        raise BrokerError(
            "the backup broker did not return the expected BACKUP_OK path"
        )
    return match[1]


def report_failure(state, output, message):
    output.line(
        f"MIGRATION_ERROR step={state.step} schema={state.schema} message={message}",
        error=True,
    )
    if state.backup:
        output.line(f"MIGRATION_BACKUP {state.backup}", error=True)
    if state.schema != "unchanged":
        output.line(
            "Nothing was restored automatically. Do not deploy, fake migrations or edit code.",
            error=True,
        )
        output.line(
            f"Diagnose read-only, then follow the manual restore steps in {RESTORE_POINTER}.",
            error=True,
        )


def run(state, output, *, config_path=CONFIG, state_dir=STATE, stdin=None):
    mode, target = state.mode, state.target
    short = target[:8]

    state.step = "configuration"
    require_path(LAUNCHER, executable=True)
    config = load_config(config_path)
    require_path(state_dir, directory=True)
    identity = isolated_accounts()

    state.step = "uv cache"
    require_uv_cache()
    if shutil.disk_usage(state_dir).free < MIN_FREE_BYTES:
        raise BrokerError("less than 1 GiB is free for the staged release")

    state.step = "lock"
    acquire_lock()

    state.step = "release"
    timestamp = datetime.datetime.now(datetime.UTC).strftime("%Y%m%dT%H%M%SZ")
    releases = state_dir / "releases"
    releases.mkdir(mode=0o755, exist_ok=True)
    require_path(releases, directory=True)
    release = releases / f"{timestamp}-{short}"
    try:
        release.mkdir(mode=0o755)
    except FileExistsError:
        # Not ours: never adopt it, so the exit cleanup cannot touch it.
        raise BrokerError(
            f"release directory {release} already exists; rerun in a few seconds"
        ) from None
    state.release = release
    output.open_log(state.release / "migration.log")
    output.line(f"MIGRATION_START mode={mode} commit={target} release={state.release}")

    state.step = "origin/main"
    mirror = state_dir / "repo.git"
    update_mirror(mirror, config["repository_url"])
    require_on_origin_main(mirror, target)

    state.step = "GitHub CI"
    run_id = require_verified_ci(config["github_repository"], target)
    output.line(f"CI_VERIFIED run={run_id}")

    state.step = "stage release"
    source = stage_release(mirror, target, state.release, config["uv"])
    database = config["database"]
    env = migrator_environment(database)

    state.step = "database identity"
    require_database_identity(database, env, identity, output)

    state.step = "plan"
    plan = migration_plan(source, env, identity, output)
    (state.release / "migrate-plan.txt").write_text(
        "\n".join(plan) + "\n", encoding="utf-8"
    )
    for line in plan:
        output.line(line)
    # migrate --check also exits 1 on errors: require the plan text to agree.
    has_operations = NO_OPERATIONS not in (line.strip() for line in plan)
    if pending(source, env, identity, output) != has_operations:
        raise BrokerError("migrate --plan and migrate --check disagree")
    if not has_operations:
        output.line(f"MIGRATION_NOTHING_PENDING commit={target}")
        return 0
    if mode == "plan":
        output.line(f"MIGRATION_PLAN_OK commit={target} release={state.release}")
        return 0

    state.step = "confirmation"
    confirm(target, output, stream=stdin)

    state.step = "backup"
    state.backup = take_backup(target, output)

    state.step = "plan recheck"
    if migration_plan(source, env, identity, output) != plan:
        raise BrokerError(
            "the migration plan changed after confirmation; nothing was applied"
        )

    state.step = "apply"
    state.schema = "unknown"
    status, _ = run_as_migrator(
        django(source, "migrate", "--noinput"),
        cwd=source,
        env=env,
        identity=identity,
        output=output,
        timeout=MIGRATE_TIMEOUT_SECONDS,
    )
    if status != 0:
        raise BrokerError("migrate failed")

    state.step = "check"
    if pending(source, env, identity, output):
        raise BrokerError("migrations are still pending after migrate")
    state.schema = "migrated"
    output.line(
        f"MIGRATION_OK commit={target} backup={state.backup} release={state.release}"
    )
    output.line(
        "Next: run the normal deploy for this commit; it will find nothing pending."
    )
    return 0


def remove_staged_source(state):
    # Keep only the log and plan; the venv can be rebuilt from the commit.
    if state.release is not None:
        source = state.release / "source"
        if source.is_dir() and not source.is_symlink():
            shutil.rmtree(source, ignore_errors=True)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    output = Output()
    state = State(None, None)
    try:
        if not sys.flags.isolated:
            raise BrokerError("run the installed launcher, which uses isolated Python")
        state.mode, state.target = parse_arguments(argv)
        if os.geteuid() != 0 or os.getuid() != 0:
            raise BrokerError("run through sudo as root")
        os.environ.clear()
        os.environ.update(SAFE_ENV)
        os.umask(0o022)
        os.chdir("/")
        return run(state, output)
    except BrokerError as error:
        report_failure(state, output, str(error))
        return 1
    except Exception:
        # Never print arbitrary exception text: it could carry data or settings.
        report_failure(state, output, "unexpected failure; diagnose read-only")
        return 1
    finally:
        remove_staged_source(state)


if __name__ == "__main__":
    raise SystemExit(main())
