<#
.SYNOPSIS
Restore a production backup into the local polypbase_prodcopy database, or
set up the one-time local server marker with -InitProdCopyServer.

.DESCRIPTION
Restores a pg_dump custom-format backup (PostgreSQL 18) from -DumpPath into
the dedicated local database polypbase_prodcopy, then migrates it to this
checkout's schema and anonymizes it in place.

Safety rules enforced here:
- the PostgreSQL target must be local (localhost, 127.0.0.1 or ::1) and uses
  the host and port configured in backend/.env;
- before any DROP, CREATE, restore or anonymization, the connected server
  must provably be the dedicated local prod-copy cluster: it must carry
  exactly the random marker installed by the one-time -InitProdCopyServer
  setup (a comment on the cluster's admin database, mirrored in a
  git-ignored file outside the repository) and must not host the production
  'polypbase' database owned by a box1902_* role (a production sign). A
  loopback port can be a tunnel to a shared or production server, so host
  and database name alone are not proof. The command fails closed when the
  identity cannot be checked, and the marker value is never printed;
- the dump file must live outside the repository and is never copied or
  written anywhere;
- the database is dropped and recreated only after the operator types its
  exact name;
- the anonymize command runs in one transaction, verifies that no inventoried
  personal value remains, and prints counts only; row contents are never
  displayed;
- POSTGRES_DB is overridden to polypbase_prodcopy for the spawned processes
  only and restored afterwards.

Prerequisites: PostgreSQL 18+ client tools (psql, pg_restore, dropdb,
createdb) on PATH, uv, a backend/.env pointing at the local PostgreSQL
(POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, and either POSTGRES_PASSWORD or
an interactive password prompt), and DJANGO_DEBUG=1 (the anonymize command
refuses to run with DEBUG off).

.PARAMETER DumpPath
Path of the pg_dump custom-format backup file, outside the repository.
Required unless -InitProdCopyServer is set.

.PARAMETER InitProdCopyServer
One-time setup: generates a random prod-copy server marker, saves it in a
git-ignored file outside the repository (USERPROFILE\.polypbase by default,
overridable with PRODCOPY_SERVER_MARKER_FILE) and as a comment on the local
cluster's admin database. The marker value is never printed.

.EXAMPLE
powershell -File scripts/restore-prod-copy.ps1 -InitProdCopyServer
powershell -File scripts/restore-prod-copy.ps1 -DumpPath "C:\Users\<you>\Downloads\nightly-20260102T023000Z.dump"
#>
[CmdletBinding()]
param(
    [string]$DumpPath,
    [switch]$InitProdCopyServer
)

$ErrorActionPreference = 'Stop'
if (-not $InitProdCopyServer -and -not $DumpPath) {
    throw 'DumpPath is required unless -InitProdCopyServer is set.'
}
$script:Root = Split-Path -Parent $PSScriptRoot
$script:TargetDatabase = 'polypbase_prodcopy'
$script:LocalHosts = @('localhost', '127.0.0.1', '::1')
$script:MarkerPrefix = 'polypbase-prodcopy-local:'

function Read-BackendEnv {
    <# Parse the keys the restore needs from backend/.env. Never print values. #>
    param([Parameter(Mandatory)][string]$Path)
    $values = @{}
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "backend/.env was not found at $Path. Copy backend/.env.example, then configure the local PostgreSQL settings (POSTGRES_HOST, POSTGRES_PORT, POSTGRES_USER, POSTGRES_PASSWORD) and DJANGO_DEBUG=1."
    }
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -notmatch '^\s*(?<name>[A-Z][A-Z0-9_]*)\s*=\s*(?<value>.*)$') { continue }
        $name = $Matches['name']
        $value = $Matches['value'].Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $values[$name] = $value
    }
    return $values
}

function Get-ClientTool {
    <# Locate a required client tool, or stop with a clear message. #>
    param([Parameter(Mandatory)][string]$Name)
    $command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $command) {
        throw "Required client tool '$Name' was not found on PATH. Install the PostgreSQL 18 client tools and retry."
    }
    return $command.Source
}

function Test-PgRestoreVersion {
    <# The dump is produced by PostgreSQL 18; older clients cannot restore it. #>
    param([Parameter(Mandatory)][string]$PgRestorePath)
    $version = (& $PgRestorePath --version) -join ''
    if ($LASTEXITCODE -ne 0) { throw "pg_restore --version failed: $version" }
    if ($version -notmatch 'PostgreSQL\)\s+(\d+)') {
        throw "Could not determine the pg_restore version from: $version"
    }
    $major = [int]$Matches[1]
    if ($major -lt 18) {
        throw "pg_restore is version $major, but the production dump requires PostgreSQL 18+ clients. Install the PostgreSQL 18 client tools."
    }
}

function Invoke-Checked {
    <# Run a command; any output stays on the console (no row contents). #>
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string[]]$ArgumentList,
        [Parameter(Mandatory)][string]$Failure
    )
    & $FilePath @ArgumentList
    if ($LASTEXITCODE -ne 0) { throw $Failure }
}

function Add-ProcessEnvOverride {
    <# Set a process environment variable and remember its previous value. #>
    param(
        [Parameter(Mandatory)][hashtable]$Saved,
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Value
    )
    if (-not $Saved.ContainsKey($Name)) {
        $Saved[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
    }
    Set-Item -Path "Env:$Name" -Value $Value
}

function Restore-ProcessEnv {
    <# Undo Add-ProcessEnvOverride, including variables that were previously unset. #>
    param(
        [Parameter(Mandatory)][hashtable]$Saved,
        [Parameter(Mandatory)][string[]]$Names
    )
    foreach ($name in $Names) {
        if ($Saved.ContainsKey($name)) {
            Set-Item -Path "Env:$name" -Value $Saved[$name]
        }
        else {
            [Environment]::SetEnvironmentVariable($name, $null, 'Process')
        }
    }
}

function Get-ProdCopyMarkerFilePath {
    <# Local marker file, outside the repository by default. #>
    if ($env:PRODCOPY_SERVER_MARKER_FILE) { return $env:PRODCOPY_SERVER_MARKER_FILE }
    return (Join-Path $env:USERPROFILE '.polypbase\prodcopy-server-marker')
}

function Read-ProdCopyLocalMarker {
    <# Read and validate the local marker file; fail closed when absent or invalid. #>
    $path = Get-ProdCopyMarkerFilePath
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Refusing to run: no local prod-copy server marker at $path. Run the one-time setup first: powershell -File scripts/restore-prod-copy.ps1 -InitProdCopyServer"
    }
    $marker = (Get-Content -LiteralPath $path -Raw).Trim()
    if ($marker -notmatch "^$([regex]::Escape($script:MarkerPrefix))[0-9a-f]{64}$") {
        throw "Refusing to run: the marker file at $path is not a valid prod-copy server marker; re-run -InitProdCopyServer. The marker value is never printed."
    }
    return $marker
}

function Invoke-ProdCopyPsqlQuery {
    <# Run one read-only catalog query through psql; fail closed on any error. #>
    param(
        [Parameter(Mandatory)][string]$PsqlPath,
        [Parameter(Mandatory)][string]$PgHost,
        [Parameter(Mandatory)][string]$Port,
        [Parameter(Mandatory)][string]$User,
        [Parameter(Mandatory)][string]$Sql
    )
    $output = & $PsqlPath -h $PgHost -p $Port -U $User -d postgres -tA -c $Sql 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Refusing to run: could not check the server identity on ${PgHost}:$Port ($($output -join ' ')). Failing closed; no marker value is printed and nothing was changed."
    }
    return (@($output) | Where-Object { $_ -and ($_ -notmatch '^\(') } | Select-Object -First 1)
}

function Assert-ProdCopyServerIdentity {
    <# Prove the connected server is the marked local prod-copy cluster. #>
    param(
        [Parameter(Mandatory)][string]$PsqlPath,
        [Parameter(Mandatory)][string]$PgHost,
        [Parameter(Mandatory)][string]$Port,
        [Parameter(Mandatory)][string]$User
    )
    $localMarker = Read-ProdCopyLocalMarker
    $serverMarker = Invoke-ProdCopyPsqlQuery -PsqlPath $PsqlPath -PgHost $PgHost -Port $Port -User $User -Sql "SELECT shobj_description(d.oid, 'pg_database') FROM pg_database d WHERE d.datname = 'postgres'"
    $prodOwned = Invoke-ProdCopyPsqlQuery -PsqlPath $PsqlPath -PgHost $PgHost -Port $Port -User $User -Sql "SELECT count(*) FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba WHERE d.datname = 'polypbase' AND r.rolname LIKE 'box1902\_%'"
    if ([int]$prodOwned -gt 0) {
        throw "Refusing to run: the connected server hosts the production 'polypbase' database owned by a box1902_* role, a sign of the production cluster. Nothing was changed."
    }
    if (-not $serverMarker) {
        throw "Refusing to run: the connected server carries no prod-copy marker comment on its admin database, so it is not the marked local cluster. Run the one-time setup on the local machine first. Nothing was changed."
    }
    if ($serverMarker -cne $localMarker) {
        throw "Refusing to run: the connected server's prod-copy marker does not match the local marker file, so the server is not the marked local cluster (a local port can be a tunnel). Marker values are never printed. Nothing was changed."
    }
}

function Initialize-ProdCopyServerMarker {
    <# One-time setup: random marker as admin-database comment plus local file. #>
    param(
        [Parameter(Mandatory)][string]$PsqlPath,
        [Parameter(Mandatory)][string]$PgHost,
        [Parameter(Mandatory)][string]$Port,
        [Parameter(Mandatory)][string]$User
    )
    $markerFile = Get-ProdCopyMarkerFilePath
    if (Test-Path -LiteralPath $markerFile) {
        throw "A prod-copy server marker already exists at $markerFile. Delete that file first to rotate the marker; the current value is never printed."
    }
    $bytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
    $hex = ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
    $marker = "$($script:MarkerPrefix)$hex"
    $dir = Split-Path -Parent $markerFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    Set-Content -LiteralPath $markerFile -Value $marker -NoNewline -Encoding ASCII
    & icacls $markerFile /inheritance:r "/grant:r" "$($env:USERNAME):F" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not restrict the marker file ACL at $markerFile; fix the permissions manually before continuing." }
    $sql = "COMMENT ON DATABASE postgres IS `$m$$marker`$m`$"
    $output = & $PsqlPath -h $PgHost -p $Port -U $User -d postgres -c $sql 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "Could not set the server marker comment on ${PgHost}:$Port ($($output -join ' ')); the marker value is never printed."
    }
    Write-Host "Prod-copy server marker installed on ${PgHost}:$Port and saved at $markerFile. The marker value is never printed; keep the file outside the repository."
}

# Pre-flight checks: everything verifiable must pass before any drop happens.

if (-not $InitProdCopyServer) {
    $dump = [IO.Path]::GetFullPath($DumpPath)
    if (-not (Test-Path -LiteralPath $dump -PathType Leaf)) {
        throw "The dump file was not found: $dump"
    }
    if ((Get-Item -LiteralPath $dump).Length -eq 0) {
        throw "The dump file is empty: $dump"
    }
    $rootFull = [IO.Path]::GetFullPath($script:Root)
    if (-not $rootFull.EndsWith([IO.Path]::DirectorySeparatorChar)) {
        $rootFull += [IO.Path]::DirectorySeparatorChar
    }
    if ($dump.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "The dump file must live outside the repository; move it (for example to a folder under your user profile) and retry. Never store a production dump inside the repository."
    }
}

# backend/.env by default; RESTORE_PROD_COPY_ENV_FILE overrides the path (tests).
$envFile = if ($env:RESTORE_PROD_COPY_ENV_FILE) { $env:RESTORE_PROD_COPY_ENV_FILE } else { Join-Path $script:Root 'backend\.env' }
$backendEnv = Read-BackendEnv -Path $envFile

$postgresHost = $backendEnv['POSTGRES_HOST']
if (-not $postgresHost) { $postgresHost = 'localhost' }
if ($postgresHost -notin $script:LocalHosts) {
    throw "Refusing to restore: backend/.env configures POSTGRES_HOST='$postgresHost', which is not local ($($script:LocalHosts -join ', ')). The production copy must stay on the local machine."
}
$postgresPort = $backendEnv['POSTGRES_PORT']
if (-not $postgresPort) { $postgresPort = '5432' }
$postgresUser = $backendEnv['POSTGRES_USER']
if (-not $postgresUser) {
    throw "backend/.env must configure POSTGRES_USER for the local PostgreSQL role used by dropdb, createdb and pg_restore."
}
$pgRestore = $null
if (-not $InitProdCopyServer) {
    # The local marker file must exist and be valid before anything else
    # server-side happens: fail closed when the identity cannot be checked.
    $null = Read-ProdCopyLocalMarker
    if ($backendEnv['DJANGO_DEBUG'] -notin @('1', 'true', 'yes', 'on')) {
        throw "backend/.env must set DJANGO_DEBUG=1: the anonymize command refuses to run with DEBUG off, and this script must not leave an un-anonymized copy behind."
    }
    $pgRestore = Get-ClientTool -Name 'pg_restore'
    Get-ClientTool -Name 'dropdb' | Out-Null
    Get-ClientTool -Name 'createdb' | Out-Null
    Test-PgRestoreVersion -PgRestorePath $pgRestore
    $uvPath = Get-Command uv -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $uvPath) { throw 'uv is required for migrate and anonymize_prod_copy; see docs/operations/development-qa.md.' }
}
$psql = Get-ClientTool -Name 'psql'

$savedEnv = @{}
$securePassword = $null
$passwordBstr = [IntPtr]::Zero
try {
    # Local role password: taken from backend/.env when present, otherwise a
    # masked prompt. It is never printed, written to a file or committed.
    $password = $backendEnv['POSTGRES_PASSWORD']
    if (-not $password) {
        $securePassword = Read-Host "Current password of the LOCAL PostgreSQL role '$postgresUser' on ${postgresHost}:$postgresPort" -AsSecureString
        if ($securePassword.Length -eq 0) { throw 'A password for the local PostgreSQL role is required.' }
        $passwordBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
        $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordBstr)
    }
    Add-ProcessEnvOverride -Saved $savedEnv -Name 'PGPASSWORD' -Value $password

    if ($InitProdCopyServer) {
        Initialize-ProdCopyServerMarker -PsqlPath $psql -PgHost $postgresHost -Port $postgresPort -User $postgresUser
        Write-Host 'Done. Now restore a copy with: powershell -File scripts\restore-prod-copy.ps1 -DumpPath <file>'
        return
    }

    # Server identity proof before the confirmation prompt and before any
    # DROP, CREATE, pg_restore, migrate or anonymize statement.
    Assert-ProdCopyServerIdentity -PsqlPath $psql -PgHost $postgresHost -Port $postgresPort -User $postgresUser

    Write-Host "Target: ${postgresHost}:$postgresPort, database $($script:TargetDatabase) (user '$postgresUser')."
    Write-Host "Dump:   $dump"
    $confirmation = Read-Host "Type the database name to confirm dropping, recreating and restoring it"
    if ($confirmation -cne $script:TargetDatabase) {
        throw "Confirmation did not match '$($script:TargetDatabase)'; nothing was changed."
    }

    Invoke-Checked -FilePath dropdb -ArgumentList @(
        '--if-exists', '-h', $postgresHost, '-p', $postgresPort, '-U', $postgresUser, $script:TargetDatabase
    ) -Failure 'dropdb failed; the previous copy may still exist.'

    Invoke-Checked -FilePath createdb -ArgumentList @(
        '-h', $postgresHost, '-p', $postgresPort, '-U', $postgresUser, $script:TargetDatabase
    ) -Failure 'createdb failed; check that the local role may create databases.'

    Invoke-Checked -FilePath pg_restore -ArgumentList @(
        '--no-owner', '--no-privileges', '--exit-on-error',
        '-h', $postgresHost, '-p', $postgresPort, '-U', $postgresUser,
        '--dbname', $script:TargetDatabase, $dump
    ) -Failure 'pg_restore failed; the copy is incomplete. Re-run this script after fixing the cause.'

    # POSTGRES_DB selects the copy for these child processes only; process
    # environment variables take precedence over backend/.env values.
    Add-ProcessEnvOverride -Saved $savedEnv -Name 'POSTGRES_DB' -Value $script:TargetDatabase
    Push-Location -LiteralPath (Join-Path $script:Root 'backend')
    try {
        Write-Host ''
        Write-Host 'Migrating the copy to this checkout (main may be ahead of production)...'
        Invoke-Checked -FilePath $uvPath -ArgumentList @(
            'run', '--frozen', 'python', 'manage.py', 'migrate', '--noinput'
        ) -Failure 'migrate failed; the copy keeps the restored schema.'

        Write-Host 'Anonymizing the production copy...'
        Invoke-Checked -FilePath $uvPath -ArgumentList @(
            'run', '--frozen', 'python', 'manage.py', 'anonymize_prod_copy'
        ) -Failure 'anonymize_prod_copy failed; do not browse or share the copy before re-running it.'

        Write-Host ''
        $create = Read-Host 'Create a local superuser for sign-in? The copy has unusable passwords (y/N)'
        if ($create -match '^[Yy]') {
            & $uvPath run --frozen python manage.py createsuperuser
            if ($LASTEXITCODE -ne 0) { throw 'createsuperuser failed; retry with: uv run python manage.py createsuperuser' }
        }
    }
    finally {
        Pop-Location
    }

    Write-Host ''
    Write-Host "Production copy restored and anonymized in $($script:TargetDatabase)."
    Write-Host 'Run it with: powershell -File scripts\dev.ps1 -ProdCopy'
    Write-Host 'Delete the copy and the dump when finished; see docs/operations/local-prod-copy.md.'
}
finally {
    Restore-ProcessEnv -Saved $savedEnv -Names @('PGPASSWORD', 'POSTGRES_DB')
    if ($passwordBstr -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordBstr)
    }
    if ($null -ne $securePassword) { $securePassword.Dispose() }
}
