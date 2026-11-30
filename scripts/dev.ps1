<#
.SYNOPSIS
Local development helper: dev servers, related tests, and CI-equivalent checks.

.DESCRIPTION
dev.ps1 (no mode)  Start the backend (Django, http://127.0.0.1:8000) and the
                   frontend (Vite, http://127.0.0.1:5173) dev servers.
dev.ps1 test       Run the tests related to the files changed versus the merge
                   base with origin/main, using CI's selection (ci_changes.py).
dev.ps1 check      Run the CI checks on the changed files and commits: commit
                   headlines, ruff, Biome, tsc and the docs check.
dev.ps1 check -Fast
                   Run only the fast part (commit headlines plus changed-file
                   quality); this is what the pre-push hook runs.

Every check reuses the CI scripts in scripts/ so local runs and CI always
agree. Python steps need uv; frontend steps need npm ci in frontend/.

.EXAMPLE
powershell -File scripts/dev.ps1 check
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('dev', 'test', 'check', 'help')]
    [string]$Mode = 'dev',

    [Parameter(Position = 1)]
    [switch]$Fast
)

$script:Root = Split-Path -Parent $PSScriptRoot
$script:UvPath = (Get-Command uv -CommandType Application -ErrorAction SilentlyContinue |
    Select-Object -First 1).Source
$script:Failures = New-Object System.Collections.Generic.List[string]

function Show-DevHelp {
    <# Print the dev.ps1 usage. #>
    Write-Host 'Usage: powershell -File scripts/dev.ps1 [mode] [-Fast]'
    Write-Host '  (no mode)   start the backend and frontend dev servers'
    Write-Host '  test        run the tests selected for the changed files'
    Write-Host '  check       run the CI checks on changed files and commits'
    Write-Host '  check -Fast run only headlines + changed-file quality (pre-push hook)'
    Write-Host '  help        show this help'
    Write-Host ''
    Write-Host 'All checks reuse the CI scripts; see docs/operations/development-qa.md.'
}

function Get-DevBaseSha {
    <# Merge base with origin/main (or local main): the local equivalent of the PR base. #>
    foreach ($ref in @('refs/remotes/origin/main', 'refs/heads/main')) {
        $sha = (& git rev-parse --verify --quiet $ref)
        if ($LASTEXITCODE -eq 0 -and $sha) {
            $base = (& git merge-base $sha HEAD)
            if ($LASTEXITCODE -eq 0 -and $base) { return $base }
        }
    }
    throw 'Neither origin/main nor main exists in this clone, so HEAD cannot be compared' +
        ' with the PR base. Run "git fetch origin" (or create a local main) and retry.'
}

function Invoke-DevPython {
    <# Run repo Python through uv when available; -Quality adds the ruff group. #>
    param([Parameter(Mandatory)][string[]]$Arguments, [switch]$Quality)
    if ($script:UvPath) {
        $uvArgs = @('run', '--frozen')
        if ($Quality) { $uvArgs += @('--group', 'quality') }
        $uvArgs += @('python')
        $uvArgs += $Arguments
        & $script:UvPath @uvArgs
    }
    else {
        & python @Arguments
    }
}

function Get-DevSelection {
    <# Thin adapter over ci_changes.py: reuse CI's classification, never reimplement it. #>
    param([Parameter(Mandatory)][string]$Base)
    $code = "import json,sys; sys.path.insert(0,'scripts'); from ci_changes import classify,git; base=sys.argv[1]; paths=[p for p in git('diff','--name-only','-z','--no-renames','--no-ext-diff','--no-textconv',base+'...HEAD','--').split(b'\0') if p]; print(json.dumps({'checks':sorted(classify(paths)),'paths':[p.decode('utf-8','replace') for p in paths]}))"
    $output = Invoke-DevPython -Arguments @('-B', '-c', $code, $Base)
    if ($LASTEXITCODE -ne 0) { throw "ci_changes.py selection failed (exit $LASTEXITCODE)." }
    return ($output | Out-String) | ConvertFrom-Json
}

function Invoke-DevHeadlineCheck {
    <# Reuse scripts/check_commit_messages.py with a local pull_request event. #>
    param([Parameter(Mandatory)][string]$Base)
    $head = (& git rev-parse HEAD).Trim()
    $subject = (& git log --no-merges --reverse --format=%s "$Base..$head" | Select-Object -First 1)
    if (-not $subject) {
        Write-Host '  No new non-merge commits versus the merge base; headline check skipped'
        Write-Host '  (CI checks PR titles only on pull_request events).'
        return 0
    }
    $eventJson = @{
        pull_request = @{
            title = $subject
            user  = @{ login = 'local' }
            base  = @{ sha = $Base }
            head  = @{ sha = $head }
        }
    } | ConvertTo-Json -Depth 4
    $eventPath = Join-Path ([IO.Path]::GetTempPath()) "polypbase-dev-event-$PID.json"
    [IO.File]::WriteAllText($eventPath, $eventJson, [Text.UTF8Encoding]::new($false))
    $env:GITHUB_EVENT_PATH = $eventPath
    try {
        Invoke-DevPython -Arguments @('-B', 'scripts/check_commit_messages.py') | Out-Host
        return $LASTEXITCODE
    }
    finally {
        [Environment]::SetEnvironmentVariable('GITHUB_EVENT_PATH', $null, 'Process')
        Remove-Item -LiteralPath $eventPath -ErrorAction SilentlyContinue
    }
}

function Invoke-DevQualityCheck {
    <# ruff and Biome on the changed files, through the CI script. #>
    param([Parameter(Mandatory)][string]$Base)
    if (-not (Test-Path -LiteralPath (Join-Path $script:Root 'frontend/node_modules'))) {
        Write-Host '  Note: frontend/node_modules is missing; run "npm ci --prefix frontend" for Biome.'
    }
    Invoke-DevPython -Arguments @('-B', 'scripts/check_changed_quality.py', '--base', $Base) -Quality | Out-Host
    return $LASTEXITCODE
}

function Invoke-DevTypeCheck {
    <# tsc --noEmit: the TypeScript step of the CI frontend build. #>
    $frontend = Join-Path $script:Root 'frontend'
    if (-not (Test-Path -LiteralPath (Join-Path $frontend 'node_modules'))) {
        Write-Host '  frontend/node_modules is missing; run "npm ci --prefix frontend" first.'
        return 1
    }
    Push-Location -LiteralPath $frontend
    try {
        & npm run typecheck | Out-Host
        return $LASTEXITCODE
    }
    finally { Pop-Location }
}

function Invoke-DevDocsCheck {
    <# The CI documentation check. #>
    Invoke-DevPython -Arguments @('-B', 'scripts/check_docs.py') | Out-Host
    return $LASTEXITCODE
}

function Invoke-DevCheck {
    <# Run the CI checks on changed files and commits; -Fast limits to the hook set. #>
    param([switch]$Fast)
    $base = Get-DevBaseSha
    Write-Host "Comparing HEAD with the merge base of origin/main: $base"
    Write-Host ''

    Write-Host '== Commit headlines (scripts/check_commit_messages.py) =='
    $code = Invoke-DevHeadlineCheck -Base $base
    if ($code -ne 0) {
        $script:Failures.Add('commit headlines')
        Write-Host '[FAIL] commit headlines: use "type(scope): lowercase imperative subject", at most'
        Write-Host '  72 characters, no trailing period (docs/CONVENTIONS.md#commits-and-pull-requests).'
        Write-Host '  Fix with "git commit --amend" or "git rebase -i", then re-run this command.'
    }
    else {
        Write-Host '[PASS] commit headlines'
    }

    Write-Host ''
    Write-Host '== Ruff and Biome on changed files (scripts/check_changed_quality.py) =='
    $code = Invoke-DevQualityCheck -Base $base
    if ($code -ne 0) {
        $script:Failures.Add('changed-file quality (ruff, Biome)')
        Write-Host '[FAIL] changed-file quality: fix the findings above. Autofix the changed Python'
        Write-Host '  files with "uv run --frozen --group quality python -m ruff check --fix" and'
        Write-Host '  "uv run --frozen --group quality python -m ruff format"; run Biome with --write'
        Write-Host '  from frontend/ (needs "npm ci --prefix frontend").'
    }
    else {
        Write-Host '[PASS] ruff and Biome on changed files'
    }

    if (-not $Fast) {
        $selection = Get-DevSelection -Base $base
        if (@($selection.checks) -contains 'frontend') {
            Write-Host ''
            Write-Host '== TypeScript (npm run typecheck) =='
            $code = Invoke-DevTypeCheck
            if ($code -ne 0) {
                $script:Failures.Add('tsc')
                Write-Host '[FAIL] tsc: fix the TypeScript errors above (npm run typecheck in frontend/).'
            }
            else {
                Write-Host '[PASS] tsc'
            }
        }
        else {
            Write-Host ''
            Write-Host '== TypeScript skipped: no frontend files changed =='
        }

        Write-Host ''
        Write-Host '== Docs check (scripts/check_docs.py) =='
        $code = Invoke-DevDocsCheck
        if ($code -ne 0) {
            $script:Failures.Add('docs check')
            Write-Host '[FAIL] docs check: fix the errors above, then re-run "uv run --frozen python -B scripts/check_docs.py".'
        }
        else {
            Write-Host '[PASS] docs check'
        }
    }

    Write-Host ''
    if ($script:Failures.Count -eq 0) { Write-Host 'All checks passed.' }
    else { Write-Host "FAILED checks: $($script:Failures -join '; ')" }
}

function Invoke-DevTest {
    <# Run the tests selected by ci_changes.py for the changed files. #>
    $base = Get-DevBaseSha
    $selection = Get-DevSelection -Base $base
    $checks = @($selection.checks)
    $paths = @($selection.paths)
    if ($checks.Count -eq 0) {
        Write-Host "No CI-selected checks for the changed files versus $base; nothing to run."
        return
    }
    Write-Host "Changed files versus $base select CI checks: $($checks -join ', ')."

    $scriptPatterns = @($paths | ForEach-Object {
        if ($_ -match '^scripts/(test_[A-Za-z0-9_]+\.py)$') { $Matches[1] }
    } | Sort-Object -Unique)
    foreach ($pattern in $scriptPatterns) {
        Write-Host ''
        Write-Host "== scripts unit tests: $pattern =="
        Invoke-DevPython -Arguments @('-B', '-m', 'unittest', 'discover', '-s', 'scripts', '-p', $pattern)
        if ($LASTEXITCODE -ne 0) { $script:Failures.Add("scripts tests ($pattern)") }
    }

    if ($checks -contains 'deploy_scripts') {
        Write-Host ''
        Write-Host '== deploy script tests (deploy/tests) =='
        Invoke-DevPython -Arguments @('-B', '-m', 'unittest', 'discover', '-s', 'deploy/tests')
        if ($LASTEXITCODE -ne 0) { $script:Failures.Add('deploy script tests') }
    }

    if ($checks -contains 'frontend') {
        $frontend = Join-Path $script:Root 'frontend'
        if (-not (Test-Path -LiteralPath (Join-Path $frontend 'node_modules'))) {
            Write-Host 'frontend/node_modules is missing; run "npm ci --prefix frontend" first.'
            $script:Failures.Add('frontend tests (node_modules missing)')
        }
        else {
            Write-Host ''
            Write-Host '== frontend tests (npm run test:all) =='
            Push-Location -LiteralPath $frontend
            try { & npm run test:all }
            finally { Pop-Location }
            if ($LASTEXITCODE -ne 0) { $script:Failures.Add('frontend tests') }
        }
    }

    if ($checks -contains 'backend' -or $checks -contains 'backend_postgres') {
        # Isolated SQLite test environment, as in the QA guide's child session.
        $env:PYTHON_DOTENV_DISABLED = '1'
        $env:POLYPBASE_TEST_POSTGRES = '0'
        $env:POLYPBASE_DEMO = '0'
        $env:DJANGO_DEBUG = '1'
        $env:EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
        $env:EMAIL_DELIVERY_ENABLED = '0'
        $appLabels = @($paths | ForEach-Object {
            if ($_ -match '^backend/apps/([A-Za-z0-9_]+)/') { 'apps.' + $Matches[1] }
        } | Sort-Object -Unique)
        $configLevel = [bool]@($paths | Where-Object {
            $_ -eq 'pyproject.toml' -or $_ -eq 'uv.lock' -or
                $_.StartsWith('backend/config/') -or $_.StartsWith('scripts/')
        }).Count
        if ($appLabels.Count -gt 0 -and -not $configLevel) {
            Write-Host ''
            Write-Host "== backend tests for changed apps: $($appLabels -join ' ') =="
            Push-Location -LiteralPath (Join-Path $script:Root 'backend')
            try {
                $testArgs = @('manage.py', 'test') + $appLabels +
                    @('--settings=config.test_settings', '--noinput')
                Invoke-DevPython -Arguments $testArgs
            }
            finally { Pop-Location }
            if ($LASTEXITCODE -ne 0) { $script:Failures.Add('backend tests') }
        }
        else {
            foreach ($shard in @('cultures', 'rest')) {
                Write-Host ''
                Write-Host "== backend tests (shard: $shard) =="
                Invoke-DevPython -Arguments @('-B', 'scripts/run_backend_test_shard.py', $shard)
                if ($LASTEXITCODE -ne 0) { $script:Failures.Add("backend tests ($shard shard)") }
            }
        }
        if ($checks -contains 'backend_postgres') {
            Write-Host ''
            Write-Host 'Note: the PostgreSQL CI suite needs a disposable local PostgreSQL instance;'
            Write-Host 'dev.ps1 test does not run it. See docs/operations/development-qa.md.'
        }
    }

    Write-Host ''
    if ($script:Failures.Count -eq 0) { Write-Host 'All selected tests passed.' }
    else { Write-Host "FAILED: $($script:Failures -join '; ')" }
}

function Start-DevEnvironment {
    <# Start the backend and frontend dev servers; Ctrl+C stops both. #>
    [CmdletBinding(SupportsShouldProcess)]
    param()
    $backendDir = Join-Path $script:Root 'backend'
    $frontendDir = Join-Path $script:Root 'frontend'
    $viteBin = Join-Path $frontendDir 'node_modules/vite/bin/vite.js'
    if (-not $script:UvPath) {
        throw 'uv is required for the backend dev server; see docs/operations/development-qa.md.'
    }
    if (-not (Test-Path -LiteralPath $viteBin)) {
        throw 'frontend dependencies missing; run "npm ci --prefix frontend" first.'
    }
    $nodePath = (Get-Command node -CommandType Application -ErrorAction Stop |
        Select-Object -First 1).Source
    if (-not $PSCmdlet.ShouldProcess('local dev servers', 'Start the backend and frontend dev servers')) { return }
    Write-Host 'Starting backend (Django, http://127.0.0.1:8000) and frontend (Vite, http://127.0.0.1:5173)...'
    $backend = Start-Process -PassThru -NoNewWindow -WorkingDirectory $backendDir `
        -FilePath $script:UvPath -ArgumentList @('run', '--frozen', 'python', 'manage.py', 'runserver', '127.0.0.1:8000')
    $frontend = Start-Process -PassThru -NoNewWindow -WorkingDirectory $frontendDir `
        -FilePath $nodePath -ArgumentList @("`"$viteBin`"", '--host', '127.0.0.1')
    Write-Host "Backend pid $($backend.Id); frontend pid $($frontend.Id). Press Ctrl+C to stop both."
    try {
        while (-not ($backend.HasExited -and $frontend.HasExited)) { Start-Sleep -Seconds 1 }
    }
    catch [System.Management.Automation.PipelineStoppedException] {
        Write-Host 'Stopping dev servers...'
    }
    finally {
        foreach ($server in @($backend, $frontend)) {
            if (-not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
        }
    }
}

Push-Location -LiteralPath $script:Root
try {
    if ($Fast -and $Mode -ne 'check') { throw '-Fast only applies to the check mode.' }
    switch ($Mode) {
        'help' { Show-DevHelp }
        'dev' { Start-DevEnvironment }
        'test' { Invoke-DevTest }
        'check' { Invoke-DevCheck -Fast:$Fast }
    }
}
finally {
    Pop-Location
}
exit ([int]($script:Failures.Count -gt 0))
