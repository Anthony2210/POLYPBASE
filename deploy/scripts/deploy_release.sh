#!/usr/bin/env bash

set -Eeuo pipefail
IFS=$'\n\t'
umask 027

APP_DIR="${POLYPBASE_APP_DIR:-/srv/polypbase/app}"
DEPLOY_DIR="${POLYPBASE_DEPLOY_DIR:-/srv/polypbase/deployments}"
LOCK_FILE="${POLYPBASE_DEPLOY_LOCK:-/var/lib/polypbase/deploy.lock}"
TARGET_COMMIT="${1:-}"
EXPECTED_USER="${POLYPBASE_SERVICE_USER:-polypbase}"
CURRENT_STEP="initialization"
# INVARIANT: Every step before the fast-forward only reads live state or writes
# inside this release's own directory. Failure reports say which side we are on.
LIVE_STATE="unchanged"
STAGED_SOURCE=""

fail() {
    printf 'DEPLOY_ERROR step=%s live=%s message=%s\n' "$CURRENT_STEP" "$LIVE_STATE" "$*" >&2
    exit 1
}

on_error() {
    local line="$1"
    local status="$2"
    printf 'DEPLOY_FAILED step=%s line=%s exit=%s live=%s\n' \
        "$CURRENT_STEP" "$line" "$status" "$LIVE_STATE" >&2
    exit "$status"
}

remove_staged_source() {
    # The staged tree holds its own venv and node_modules; keep only the small
    # diagnosis files (log, migration plan, frontend build) in the release dir.
    if [[ -n "$STAGED_SOURCE" && "$STAGED_SOURCE" == "$RELEASE_DIR/source" ]]; then
        rm -rf -- "$STAGED_SOURCE"
    fi
}

acquire_deploy_lock() {
    # Root creates the lock once (root:polypbase 0660) in a root-owned directory;
    # this script never creates or truncates it. This account (the web account)
    # must not be able to replace it, and after locking the path must still name
    # the locked inode.
    local parent="${LOCK_FILE%/*}"
    [[ -f "$LOCK_FILE" && ! -L "$LOCK_FILE" ]] || \
        fail "deploy lock $LOCK_FILE is missing; root must create it before this deploy (see Deployment and operations, migration broker installation)"
    [[ ! -w "$parent" ]] || \
        fail "deploy lock directory $parent is writable by $(id -un); it must be root-owned"
    exec 9<"$LOCK_FILE" || fail "could not open the deploy lock $LOCK_FILE"
    flock -n 9 || fail "another deployment or migration is already running"
    [[ "$(stat -L -c '%d:%i' /dev/fd/9)" == "$(stat -c '%d:%i' -- "$LOCK_FILE" 2>/dev/null || true)" ]] || \
        fail "deploy lock $LOCK_FILE was replaced while locking"
}

trap 'on_error "$LINENO" "$?"' ERR

(( $# == 1 )) || fail "expected exactly one target commit; migrations require the dedicated runner"
[[ "$TARGET_COMMIT" =~ ^[0-9a-f]{40}$ ]] || \
    fail "target commit must be a full 40-character SHA"
[[ "$(id -un)" == "$EXPECTED_USER" ]] || \
    fail "run this script as $EXPECTED_USER"
[[ -d "$APP_DIR/.git" ]] || fail "application repository not found at $APP_DIR"
[[ -x "$APP_DIR/.venv/bin/python" ]] || fail "Python virtual environment is missing"
[[ -f "$APP_DIR/frontend/package-lock.json" ]] || fail "frontend lock file is missing"

for command in git uv npm flock stat tee awk tail grep mv mkdir date df sha256sum tar ln rm; do
    command -v "$command" >/dev/null 2>&1 || fail "required command is unavailable: $command"
done

cd /
mkdir -p "$DEPLOY_DIR/releases"
acquire_deploy_lock

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SHORT_COMMIT="${TARGET_COMMIT:0:8}"
RELEASE_DIR="$DEPLOY_DIR/releases/${TIMESTAMP}-${SHORT_COMMIT}"
LOG_FILE="$DEPLOY_DIR/deploy-${TIMESTAMP}-${SHORT_COMMIT}.log"
mkdir -p "$RELEASE_DIR"
exec > >(tee -a "$LOG_FILE") 2>&1
trap remove_staged_source EXIT

printf 'DEPLOY_START commit=%s timestamp=%s\n' "$TARGET_COMMIT" "$TIMESTAMP"

CURRENT_STEP="repository preflight"
CURRENT_BRANCH="$(git -C "$APP_DIR" symbolic-ref --short HEAD)"
[[ "$CURRENT_BRANCH" == "main" ]] || fail "production repository is not on main"

WORKTREE_CHANGES="$(git -C "$APP_DIR" status --porcelain)"
[[ -z "$WORKTREE_CHANGES" ]] || fail "production repository has local changes"

CURRENT_COMMIT="$(git -C "$APP_DIR" rev-parse HEAD)"
git -C "$APP_DIR" fetch --quiet origin main
REMOTE_COMMIT="$(git -C "$APP_DIR" rev-parse origin/main)"
[[ "$REMOTE_COMMIT" == "$TARGET_COMMIT" ]] || \
    fail "origin/main does not match the requested commit"
git -C "$APP_DIR" merge-base --is-ancestor "$CURRENT_COMMIT" "$TARGET_COMMIT" || \
    fail "requested commit is not a fast-forward from production"

AVAILABLE_KB="$(df -Pk "$APP_DIR" | awk 'NR == 2 {print $4}')"
[[ "$AVAILABLE_KB" =~ ^[0-9]+$ ]] || fail "could not determine free disk space"
(( AVAILABLE_KB >= 1048576 )) || fail "less than 1 GiB is available on the application disk"

CURRENT_STEP="build input preflight"
# The staged build sees only tracked files plus the linked backend/.env. Vite
# would read an untracked or ignored frontend/.env* in the live checkout, so
# refuse instead of silently building something different.
for env_file in "$APP_DIR"/frontend/.env*; do
    [[ -e "$env_file" || -L "$env_file" ]] || continue
    relative_path="frontend/${env_file##*/}"
    git -C "$APP_DIR" ls-files --error-unmatch -- "$relative_path" >/dev/null 2>&1 || \
        fail "untracked or ignored $relative_path is not a supported build input; the staged frontend build would differ from the live checkout"
done

CURRENT_STEP="stage release"
# Export the target tree from the object store without touching the live
# checkout, its index, or its .git metadata.
STAGED_SOURCE="$RELEASE_DIR/source"
mkdir "$STAGED_SOURCE"
git -C "$APP_DIR" archive --format=tar "$TARGET_COMMIT" | tar -x -C "$STAGED_SOURCE"
# Settings load BASE_DIR/.env. Link the live file so staged checks use the same
# settings, database and web identity, without copying the secret.
if [[ -e "$APP_DIR/backend/.env" ]]; then
    ln -s "$APP_DIR/backend/.env" "$STAGED_SOURCE/backend/.env"
fi

CURRENT_STEP="staged dependencies"
# The staged venv is required: third-party packages ship migrations too, so the
# live venv could hide a pending migration from a dependency upgrade.
(cd "$STAGED_SOURCE" && uv sync --frozen)
npm --prefix "$STAGED_SOURCE/frontend" ci --no-audit --no-fund

CURRENT_STEP="frontend validation"
npm --prefix "$STAGED_SOURCE/frontend" run check:css
npm --prefix "$STAGED_SOURCE/frontend" run typecheck
STAGED_DIST="$RELEASE_DIR/frontend-dist"
(
    cd "$STAGED_SOURCE/frontend"
    ./node_modules/.bin/vite build --outDir "$STAGED_DIST" --emptyOutDir
)
[[ -s "$STAGED_DIST/index.html" ]] || fail "staged frontend build has no index.html"
# The deployment umask protects logs and backups. Nginx still needs to traverse
# directories and read the public frontend files after the atomic move.
chmod -R o+rX "$STAGED_DIST"

CURRENT_STEP="Django validation"
STAGED_PYTHON="$STAGED_SOURCE/.venv/bin/python"
[[ -x "$STAGED_PYTHON" ]] || fail "staged Python virtual environment is missing"
cd "$STAGED_SOURCE"
"$STAGED_PYTHON" backend/manage.py check
"$STAGED_PYTHON" backend/manage.py check --deploy
MIGRATION_PLAN="$("$STAGED_PYTHON" backend/manage.py migrate --plan)"
printf '%s\n' "$MIGRATION_PLAN" | tee "$RELEASE_DIR/migrate-plan.txt"

CURRENT_STEP="database migration readiness"
# Migrations are never executed by the runtime account. Run
# run_dedicated_migrations.sh separately through the independently provisioned
# migrator, then resume this release. --check is read-only and runs against the
# staged code, so a refusal happens before the backup and the fast-forward.
"$STAGED_PYTHON" backend/manage.py migrate --check --noinput || \
    fail "pending migrations require the separately authorized dedicated migrator; nothing live was changed (checkout, venv, static files, frontend and service are untouched); resume this release after it reports MIGRATION_COMPLETE"
cd /

CURRENT_STEP="database backup"
# Only the independently installed broker may access the dedicated backup login.
# It verifies root-approved code and archive completeness before attesting success.
# Do not pass environment overrides or run checkout/venv code as the backup user.
BACKUP_OUTPUT="$(
    /usr/bin/sudo -n -u polypbase_backup \
        /usr/local/libexec/polypbase-deployment-backup "$TARGET_COMMIT"
)"
printf '%s\n' "$BACKUP_OUTPUT"
[[ "$BACKUP_OUTPUT" =~ ^BACKUP_OK\ /var/lib/polypbase/deployment-backups/pre-${SHORT_COMMIT}-[0-9]{8}T[0-9]{6}Z\.dump$ ]] || \
    fail "trusted backup broker did not return the expected BACKUP_OK path"
BACKUP_PATH="${BACKUP_OUTPUT#BACKUP_OK }"
BACKUP_NAME="${BACKUP_PATH##*/}"
# The archive is private to the backup OS identity; never broaden its permissions
# merely to repeat the broker's verification from the web OS identity.

CURRENT_STEP="fast-forward update"
LIVE_STATE="changed"
git -C "$APP_DIR" merge --ff-only "$TARGET_COMMIT"
[[ "$(git -C "$APP_DIR" rev-parse HEAD)" == "$TARGET_COMMIT" ]] || \
    fail "repository did not reach the requested commit"

CURRENT_STEP="locked dependencies"
cd "$APP_DIR"
uv sync --frozen

CURRENT_STEP="static files"
PYTHON="$APP_DIR/.venv/bin/python"
"$PYTHON" backend/manage.py collectstatic --noinput

CURRENT_STEP="frontend publication"
PREVIOUS_DIST="$RELEASE_DIR/frontend-dist-previous"
if [[ -d "$APP_DIR/frontend/dist" ]]; then
    mv "$APP_DIR/frontend/dist" "$PREVIOUS_DIST"
fi
if ! mv "$STAGED_DIST" "$APP_DIR/frontend/dist"; then
    if [[ -d "$PREVIOUS_DIST" && ! -e "$APP_DIR/frontend/dist" ]]; then
        mv "$PREVIOUS_DIST" "$APP_DIR/frontend/dist"
    fi
    fail "could not publish the staged frontend build"
fi

CURRENT_STEP="release manifest"
cat >"$RELEASE_DIR/release.env" <<EOF
POLYPBASE_COMMIT=$TARGET_COMMIT
POLYPBASE_PREVIOUS_COMMIT=$CURRENT_COMMIT
POLYPBASE_BACKUP=$BACKUP_PATH
POLYPBASE_LOG=$LOG_FILE
POLYPBASE_RELEASE_DIR=$RELEASE_DIR
EOF

printf 'DEPLOY_PREPARED commit=%s previous=%s backup=%s log=%s release=%s\n' \
    "$TARGET_COMMIT" "$CURRENT_COMMIT" "$BACKUP_NAME" "$LOG_FILE" "$RELEASE_DIR"
