# Exercise Test-PrTogether and Update-PrBranch on a throwaway local Git fixture.
# Git is real but only touches temporary repositories whose origin is a local
# bare repository; gh, git push, npm, node, uv and python are fakes, so nothing
# reaches GitHub, a real remote, or a real dependency installation.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'pr_assembly.ps1')

function Assert-True {

    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

function T { param([string]$Text) Get-PrAssemblyText $Text }

$OnWindows = [IO.Path]::DirectorySeparatorChar -eq '\'
$script:RealInvokeNative = ${function:Invoke-PrAssemblyNative}

# Fakes, kept as text so the Ctrl+C test can load the same ones in its own runspace.
$script:FakeDefinitions = @'
$script:RealInvokePrTool = ${function:Invoke-PrTool}

function Write-FixtureFile {

    param([string]$Root, [string]$RelativePath, [string]$Content)
    $full = Join-Path $Root $RelativePath
    $parent = Split-Path -Parent $full
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    [IO.File]::WriteAllText($full, $Content, [Text.UTF8Encoding]::new($false))
}

$script:GhMode = ''
$script:PushFails = $false
$script:Pushes = [System.Collections.Generic.List[object]]::new()
$script:Confirm = $true
$script:Prompts = 0
$script:CheckExit = @{}
$script:ThrowOn = ''
$script:MakemigrationsResult = $null
$script:UvCheckExit = 1
$script:NativeCalls = [System.Collections.Generic.List[object]]::new()
$script:Seen = @{}
$script:Copied = $null

function Invoke-PrTool {

    param([string]$Tool, [string]$Label, [string[]]$Arguments, [switch]$ShowOutput, [switch]$TestMatch)
    if ($Tool -eq 'gh') {
        if ($script:GhMode -eq 'auth') { throw "$Label failed (exit 4).`nTo get started with GitHub CLI, please run:  gh auth login" }
        if ($script:GhMode -eq 'network') { throw "$Label failed (exit 1).`nerror connecting to api.github.com" }
        $joined = $Arguments -join ' '
        if ($joined.StartsWith('repo view')) { return '{"nameWithOwner":"fixture/REPO"}' }
        if ($joined.StartsWith('pr view')) {
            $n = [int]$Arguments[2]
            if (-not $script:FakePrs.ContainsKey($n)) {
                throw "$Label failed (exit 1).`nGraphQL: Could not resolve to a PullRequest with the number of $n. (repository.pullRequest)"
            }
            return ($script:FakePrs[$n] | ConvertTo-Json -Compress)
        }
        throw "Unexpected gh call: $joined"
    }
    if ($Arguments -contains 'push') {
        $script:Pushes.Add(@($Arguments))
        if ($script:PushFails) { throw "$Label failed (exit 1)." }
        return
    }
    & $script:RealInvokePrTool @PSBoundParameters
}

function Read-PrAssemblyConfirmation {

    param([string]$Prompt)
    $script:Prompts++
    return $script:Confirm
}

function Set-PrClipboard {

    param([string]$Text)
    $script:Copied = $Text
}

function Resolve-PrAssemblyTool {

    param([string]$Name)
    return "fake-$Name"
}

function Invoke-PrAssemblyNative {

    param(
        [string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory, [string]$LogPath,
        [System.Collections.IDictionary]$Environment = @{}
    )
    $joined = $Arguments -join ' '
    $script:NativeCalls.Add([pscustomobject]@{ Tool = $FilePath; Arguments = $joined; Directory = $WorkingDirectory; Environment = $Environment })
    Write-PrAssemblyLog $LogPath "> $FilePath $joined"
    $code = 0
    $output = @("fake $FilePath $joined")
    if ($FilePath -eq 'fake-npm' -and $joined.StartsWith('ci')) {
        New-Item -ItemType Directory -Path (Join-Path $WorkingDirectory 'node_modules') -Force | Out-Null
    } elseif ($FilePath -eq 'fake-uv' -and $joined -match '--check') {
        $code = $script:UvCheckExit
    } elseif ($FilePath -eq 'fake-uv') {
        $python = Get-PrAssemblyVenvPython $Environment['UV_PROJECT_ENVIRONMENT']
        Write-FixtureFile (Split-Path -Parent $python) (Split-Path -Leaf $python) ''
    } elseif ($joined -match 'typecheck') {
        $tree = Split-Path -Parent $WorkingDirectory
        $script:Seen['Tree'] = $tree
        $script:Seen['Decisions'] = [IO.File]::ReadAllText((Join-Path $tree 'docs/DECISIONS.md'))
        $leftPad = Get-Item -LiteralPath (Join-Path $WorkingDirectory 'node_modules/left-pad') -Force -ErrorAction SilentlyContinue
        $script:Seen['Linked'] = ($null -ne $leftPad -and [bool]($leftPad.Attributes -band [IO.FileAttributes]::ReparsePoint))
        if ($script:ThrowOn -eq 'typecheck') { throw 'Simulated failure in the middle.' }
        if ($script:ThrowOn -eq 'hang') {
            # Wait to be stopped, as a long check interrupted by Ctrl+C.
            [IO.File]::WriteAllText($script:HangMarker, $tree)
            while ($true) { Start-Sleep -Milliseconds 100 }
        }
    } elseif ($joined -match 'test:unit') {
        # Like Vitest, write a cache into node_modules of the assembly.
        Write-FixtureFile (Join-Path $WorkingDirectory 'node_modules/.vite/vitest') 'results.json' '{}'
    } elseif ($joined -match 'makemigrations') {
        $script:Seen['Python'] = $FilePath
        if ($null -ne $script:MakemigrationsResult) {
            $code = $script:MakemigrationsResult.ExitCode
            $output = $script:MakemigrationsResult.Output
        }
    }
    foreach ($key in $script:CheckExit.Keys) { if ($joined -match $key) { $code = $script:CheckExit[$key] } }
    return [pscustomobject]@{ ExitCode = $code; Output = @($output) }
}
'@
. ([scriptblock]::Create($script:FakeDefinitions))

function Invoke-FixtureGit {

    param([string]$Path, [string[]]$Arguments)
    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = 'Continue'
    $output = & git -C $Path -c user.name=fixture -c user.email=fixture@example.invalid -c commit.gpgsign=false @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw "fixture git $($Arguments -join ' ') failed: $output" }
    return @($output | ForEach-Object { [string]$_ })
}

function Get-Failure {

    param([scriptblock]$Action)
    try { & $Action 6>$null | Out-Null } catch { return $_.Exception.Message }
    return $null
}

# --- Unit: DECISIONS.md resolution -------------------------------------------
$unitDir = Join-Path ([IO.Path]::GetTempPath()) ('pr-assembly-unit-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $unitDir | Out-Null
try {
    $file = Join-Path $unitDir 'DECISIONS.md'
    $header = "| Date | Decision |`n|---|---|`n| D1 | First. |`n"

    # Rows added on both sides are all kept, in order, without markers.
    [IO.File]::WriteAllText($file, $header + "<<<<<<< ours`n| D2 | Alpha. |`n||||||| base`n=======`n| D3 | Beta. |`n>>>>>>> theirs`n`nSee status.`n")
    $r = Resolve-PrAssemblyDecisions $file
    Assert-True $r.Resolved "Additions on both sides must resolve: $($r.Reason)"
    $text = [IO.File]::ReadAllText($file)
    Assert-True ($text -ceq $header + "| D2 | Alpha. |`n| D3 | Beta. |`n`nSee status.`n") "Unexpected union result: $text"
    Assert-True ($r.AddedLines -eq 1) "Expected one row added from the other side, got $($r.AddedLines)."

    # The same row added on both sides is kept once.
    [IO.File]::WriteAllText($file, $header + "<<<<<<< ours`n| D2 | Alpha. |`n||||||| base`n=======`n| D2 | Alpha. |`n| D3 | Beta. |`n>>>>>>> theirs`n")
    $r = Resolve-PrAssemblyDecisions $file
    Assert-True $r.Resolved 'An identical row on both sides must resolve.'
    Assert-True ([IO.File]::ReadAllText($file) -ceq $header + "| D2 | Alpha. |`n| D3 | Beta. |`n") 'An identical row must appear once.'

    # A changed existing row is never resolved automatically, and the file is left as it was.
    $modified = $header + "<<<<<<< ours`n| D1 | First, edited. |`n||||||| base`n| D1 | First. |`n=======`n| D1 | First. |`n| D3 | Beta. |`n>>>>>>> theirs`n"
    [IO.File]::WriteAllText($file, $modified)
    $r = Resolve-PrAssemblyDecisions $file
    Assert-True (-not $r.Resolved -and $r.Reason -match 'modifi') "A modified row must be refused: $($r.Reason)"
    Assert-True ([IO.File]::ReadAllText($file) -ceq $modified) 'A refused resolution must not touch the file.'

    # An exact duplicate row after resolution is refused.
    [IO.File]::WriteAllText($file, $header + "| D2 | Alpha. |`n<<<<<<< ours`n||||||| base`n=======`n| D2 | Alpha. |`n>>>>>>> theirs`n")
    $r = Resolve-PrAssemblyDecisions $file
    Assert-True (-not $r.Resolved -and $r.Reason -match 'double') "A duplicate row must be refused: $($r.Reason)"

    # A conflict without the base section cannot be checked and is refused.
    [IO.File]::WriteAllText($file, $header + "<<<<<<< ours`n| D2 | Alpha. |`n=======`n| D3 | Beta. |`n>>>>>>> theirs`n")
    Assert-True (-not (Resolve-PrAssemblyDecisions $file).Resolved) 'A conflict without base must be refused.'

    # CRLF files stay CRLF.
    [IO.File]::WriteAllText($file, ($header + "<<<<<<< ours`n| D2 | A |`n||||||| base`n=======`n| D3 | B |`n>>>>>>> theirs`n").Replace("`n", "`r`n"))
    Assert-True (Resolve-PrAssemblyDecisions $file).Resolved 'A CRLF conflict must resolve.'
    $text = [IO.File]::ReadAllText($file)
    Assert-True ($text.Replace("`r`n", '').IndexOf("`n") -lt 0 -and $text.Contains("| D3 | B |`r`n")) 'CRLF line endings must be preserved.'

    # --- Unit: npm installation identity ---------------------------------------
    $lockPath = Join-Path $unitDir 'package-lock.json'
    $modules = Join-Path $unitDir 'node_modules'
    New-Item -ItemType Directory -Path $modules | Out-Null
    $hidden = Join-Path $modules '.package-lock.json'
    [IO.File]::WriteAllText($lockPath, '{"lockfileVersion":3,"packages":{"":{"name":"x"},"node_modules/a":{"version":"1.0.0","integrity":"sha512-a"},"node_modules/b":{"version":"2.0.0","optional":true}}}')
    Assert-True (-not (Test-PrAssemblyNpmInstall $lockPath $modules)) 'A missing installation record must not be reused.'
    [IO.File]::WriteAllText($hidden, '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.0","integrity":"sha512-a"}}}')
    Assert-True (Test-PrAssemblyNpmInstall $lockPath $modules) 'An installation matching the lock (optional package skipped) must be reused.'
    [IO.File]::WriteAllText($hidden, '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.1","integrity":"sha512-a"}}}')
    Assert-True (-not (Test-PrAssemblyNpmInstall $lockPath $modules)) 'A different version must not be reused.'
    [IO.File]::WriteAllText($hidden, '{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.0","integrity":"sha512-a"},"node_modules/c":{"version":"1.0.0"}}}')
    Assert-True (-not (Test-PrAssemblyNpmInstall $lockPath $modules)) 'An extra package must not be reused.'
    [IO.File]::WriteAllText($hidden, '{"lockfileVersion":3,"packages":{}}')
    Assert-True (-not (Test-PrAssemblyNpmInstall $lockPath $modules)) 'A missing required package must not be reused.'

    # --- Unit: migration numbers ------------------------------------------------
    $backend = Join-Path $unitDir 'backend'
    Write-FixtureFile $backend 'apps/cultures/migrations/0001_initial.py' ''
    Write-FixtureFile $backend 'apps/cultures/migrations/0002_alpha.py' ''
    Write-FixtureFile $backend 'apps/cultures/migrations/0002_beta.py' ''
    Write-FixtureFile $backend 'apps/audit/migrations/0002_only.py' ''
    $duplicates = @(Find-PrAssemblyMigrationDuplicates $backend)
    Assert-True ($duplicates.Count -eq 1 -and $duplicates[0] -ceq 'cultures 0002 (0002_alpha, 0002_beta)') "Unexpected duplicates: $($duplicates -join '; ')"
    # Duplicates already on main (resolved there by a merge migration) are not reported again.
    Write-FixtureFile $backend 'apps/audit/migrations/0002_other.py' ''
    $known = Get-PrAssemblyMigrationNames $backend
    [void]$known.Remove('cultures/0002_beta')
    $duplicates = @(Find-PrAssemblyMigrationDuplicates $backend $known)
    Assert-True ($duplicates.Count -eq 1 -and $duplicates[0] -ceq 'cultures 0002 (0002_alpha, 0002_beta)') "Only new duplicates must be reported: $($duplicates -join '; ')"

    # --- Unit: deleting a folder never follows its links -----------------------
    $target = Join-Path $unitDir 'kept'
    Write-FixtureFile $target 'package/index.js' 'keep'
    $doomed = Join-Path $unitDir 'doomed'
    New-Item -ItemType Directory -Path $doomed | Out-Null
    New-PrAssemblyLink -Path (Join-Path $doomed 'package') -Target (Join-Path $target 'package')
    Remove-PrAssemblyDirectory $doomed
    Assert-True (-not (Test-Path -LiteralPath $doomed)) 'The folder must be removed.'
    Assert-True (Test-Path -LiteralPath (Join-Path $target 'package/index.js')) 'A link target must survive the removal.'

    # --- Unit: the real native runner logs, returns the code, restores the environment
    $exe = (Get-Process -Id $PID).Path
    $log = Join-Path $unitDir 'native.log'
    [Environment]::SetEnvironmentVariable('PR_ASSEMBLY_PROBE', 'before', 'Process')
    $run = & $script:RealInvokeNative $exe @('-NoProfile', '-Command', "[Console]::Out.WriteLine([Environment]::GetEnvironmentVariable('PR_ASSEMBLY_PROBE')); exit 3") $unitDir $log @{ PR_ASSEMBLY_PROBE = 'inside' }
    Assert-True ($run.ExitCode -eq 3) "Expected exit 3, got $($run.ExitCode)."
    Assert-True (@($run.Output) -contains 'inside') "The child must see the scoped variable: $($run.Output -join '|')"
    Assert-True ([Environment]::GetEnvironmentVariable('PR_ASSEMBLY_PROBE', 'Process') -ceq 'before') 'The variable must be restored.'
    Assert-True ([IO.File]::ReadAllText($log) -match 'inside') 'The output must be in the log.'
    [Environment]::SetEnvironmentVariable('PR_ASSEMBLY_PROBE', $null, 'Process')

    # --- Unit: the summary never exceeds 15 lines -------------------------------
    $manyPrs = @(1..10 | ForEach-Object {
        [pscustomobject]@{ Number = $_; Sha = ('{0:d40}' -f $_); Commits = 2; Status = 'decisions'; Files = @(); WithMain = $false; Reason = '' }
    })
    $manyChecks = @(Get-PrAssemblyChecks -Full | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Status = 'ok'; Seconds = 75; Detail = '' } })
    $summary = @(Format-PrAssemblySummary -MainSha ('a' * 40) -Prs $manyPrs -Checks $manyChecks -LogPath 'x.log')
    Assert-True ($summary.Count -le 15) "The summary has $($summary.Count) lines."
    Assert-True (@($summary | Where-Object { $_.Text -match '1 min 15 s' }).Count -eq 7) 'Durations must be shown per check.'
} finally {
    Remove-Item -LiteralPath $unitDir -Recurse -Force
}

# --- Fixture repositories ----------------------------------------------------
$fakeHome = Join-Path ([IO.Path]::GetTempPath()) ('pr-assembly-home-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fakeHome | Out-Null
$oldUserProfile = [Environment]::GetEnvironmentVariable('USERPROFILE', 'Process')
$env:USERPROFILE = $fakeHome
$origin = Join-Path $fakeHome 'origin.git'
$seed = Join-Path $fakeHome 'seed'
$mainRoot = Join-Path $fakeHome 'POLYPBASE'
$lockJson = '{"lockfileVersion":3,"packages":{"":{"name":"fixture"},"node_modules/left-pad":{"version":"1.3.0","integrity":"sha512-x"}}}'

try {
    Invoke-FixtureGit $fakeHome @('init', '--quiet', '--bare', '-b', 'main', $origin) | Out-Null
    Invoke-FixtureGit $fakeHome @('init', '--quiet', '-b', 'main', $seed) | Out-Null
    Invoke-FixtureGit $seed @('config', 'core.autocrlf', 'false') | Out-Null
    $decisions = "# Decisions`n`n| Date | Decision | Scope |`n|---|---|---|`n| D1 | First decision. | Everywhere |`n`nSee the status page.`n"
    Write-FixtureFile $seed 'docs/DECISIONS.md' $decisions
    Write-FixtureFile $seed 'a.txt' "line1`nline2`nline3`n"
    Write-FixtureFile $seed '.gitignore' "node_modules/`n.venv/`n"
    Write-FixtureFile $seed 'frontend/package.json' '{"name":"fixture"}'
    Write-FixtureFile $seed 'frontend/package-lock.json' $lockJson
    Write-FixtureFile $seed 'uv.lock' "version = 1`n"
    Write-FixtureFile $seed 'pyproject.toml' "[project]`nname = 'fixture'`n"
    Write-FixtureFile $seed 'backend/manage.py' ''
    Write-FixtureFile $seed 'backend/apps/cultures/migrations/0001_initial.py' ''
    # Historical duplicate numbers on main, as in the real repository.
    Write-FixtureFile $seed 'backend/apps/audit/migrations/0005_first.py' ''
    Write-FixtureFile $seed 'backend/apps/audit/migrations/0005_second.py' ''
    Invoke-FixtureGit $seed @('add', '-A') | Out-Null
    Invoke-FixtureGit $seed @('commit', '--quiet', '-m', 'initial') | Out-Null

    function New-FixtureBranch {

        param([string]$Name, [hashtable]$Files)
        Invoke-FixtureGit $seed @('switch', '--quiet', '-c', $Name, 'main') | Out-Null
        foreach ($key in $Files.Keys) { Write-FixtureFile $seed $key $Files[$key] }
        Invoke-FixtureGit $seed @('add', '-A') | Out-Null
        Invoke-FixtureGit $seed @('commit', '--quiet', '-m', "change $Name") | Out-Null
        Invoke-FixtureGit $seed @('switch', '--quiet', 'main') | Out-Null
    }

    $rowAlpha = '| D2 | Alpha decision. | A |'
    $rowBeta = '| D3 | Beta decision. | B |'
    New-FixtureBranch 'pr1' @{ 'a.txt' = "line1 from 1`nline2`nline3`n"; 'one.txt' = "one`n" }
    New-FixtureBranch 'pr2' @{ 'two.txt' = "two`n" }
    New-FixtureBranch 'pr3' @{ 'a.txt' = "line1 from 3`nline2`nline3`n" }
    New-FixtureBranch 'pr4' @{ 'docs/DECISIONS.md' = $decisions.Replace("Everywhere |`n", "Everywhere |`n$rowAlpha`n") }
    New-FixtureBranch 'pr5' @{ 'docs/DECISIONS.md' = $decisions.Replace("Everywhere |`n", "Everywhere |`n$rowBeta`n") }
    New-FixtureBranch 'pr6' @{ 'backend/apps/cultures/migrations/0002_alpha.py' = '' }
    New-FixtureBranch 'pr7' @{ 'backend/apps/cultures/migrations/0002_beta.py' = '' }

    $script:FakePrs = @{}
    function Publish-Fixture {

        # Fetch into the bare origin from the seed: no git push anywhere in this test.
        $specs = @('+refs/heads/*:refs/heads/*')
        foreach ($n in 1..7) { $specs += "+refs/heads/pr${n}:refs/pull/$n/head" }
        Invoke-FixtureGit $origin (@('fetch', '--quiet', $seed) + $specs) | Out-Null
        foreach ($n in 1..7) {
            $sha = @(Invoke-FixtureGit $seed @('rev-parse', "refs/heads/pr$n"))[0]
            $script:FakePrs[$n] = [ordered]@{
                number = $n; title = "Fixture $n"; state = 'OPEN'; baseRefName = 'main'
                headRefName = "pr$n"; headRefOid = $sha; isCrossRepository = $false
            }
        }
    }
    Publish-Fixture
    Invoke-FixtureGit $fakeHome @('clone', '--quiet', '-c', 'core.autocrlf=false', $origin, $mainRoot) | Out-Null
    foreach ($setting in @(@('core.autocrlf', 'false'), @('user.name', 'fixture'), @('user.email', 'fixture@example.invalid'), @('commit.gpgsign', 'false'))) {
        Invoke-FixtureGit $mainRoot @('config', $setting[0], $setting[1]) | Out-Null
    }

    # --- Helpers for Test-PrTogether scenarios -----------------------------------
    function Get-MainState {

        [pscustomobject]@{
            Head = @(Invoke-FixtureGit $mainRoot @('rev-parse', 'HEAD'))[0]
            Branch = @(Invoke-FixtureGit $mainRoot @('symbolic-ref', '--short', 'HEAD'))[0]
            Status = (@(Invoke-FixtureGit $mainRoot @('status', '--porcelain', '--untracked-files=all')) -join "`n")
            Heads = (@(Invoke-FixtureGit $mainRoot @('for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads')) -join "`n")
            Worktrees = @(Invoke-FixtureGit $mainRoot @('worktree', 'list', '--porcelain') | Where-Object { $_ -like 'worktree *' }).Count
        }
    }

    function Get-TempAssemblies {

        @(Get-ChildItem -LiteralPath ([IO.Path]::GetTempPath()) -Directory -Filter 'pb-together-*' -ErrorAction SilentlyContinue |
            ForEach-Object { $_.Name } | Sort-Object)
    }

    function Assert-Untouched {

        param($Before, [string[]]$TempBefore, [string]$Context)
        $after = Get-MainState
        foreach ($field in @('Head', 'Branch', 'Status', 'Heads', 'Worktrees')) {
            Assert-True ($after.$field -ceq $Before.$field) "${Context}: main checkout $field changed ('$($Before.$field)' -> '$($after.$field)')."
        }
        $tempAfter = @(Get-TempAssemblies)
        Assert-True ((@($tempAfter) -join ',') -ceq (@($TempBefore) -join ',')) "${Context}: the temporary worktree was not removed."
    }

    function Invoke-Together {

        param([int[]]$Numbers, [switch]$Full, [switch]$Copy, [string]$Context)
        $before = Get-MainState
        $tempBefore = @(Get-TempAssemblies)
        $script:NativeCalls.Clear()
        $script:Seen = @{}
        $lines = @(Test-PrTogether $Numbers -Full:$Full -Copy:$Copy 6>&1 | ForEach-Object { [string]$_ })
        Assert-Untouched $before $tempBefore $Context
        $start = [array]::FindLastIndex([string[]]$lines, [Predicate[string]] { param($l) $l.StartsWith('Test ensemble') })
        Assert-True ($start -ge 0) "${Context}: no summary in output:`n$($lines -join "`n")"
        $summary = @($lines[$start..($lines.Count - 1)] | Where-Object { $_ -notmatch '^Copi' })
        Assert-True ($summary.Count -le 15) "${Context}: the summary has $($summary.Count) lines."
        Assert-True ($summary[-1].StartsWith('Journal complet : ')) "${Context}: the summary must end with the log path."
        $logPath = $summary[-1].Substring('Journal complet : '.Length)
        Assert-True (Test-Path -LiteralPath $logPath) "${Context}: the log file is missing."
        Remove-Item -LiteralPath $logPath -Force
        return ($summary -join "`n")
    }

    function Assert-Contains {

        param([string]$Text, [string]$Expected, [string]$Context)
        Assert-True ($Text.Contains($Expected)) "${Context}: expected '$Expected' in:`n$Text"
    }

    # Two compatible PRs, fresh installs in the temporary copy.
    $out = Invoke-Together @(1, 2) -Context 'compatible'
    Assert-Contains $out 'Conflits : aucun' 'compatible'
    foreach ($name in @('TypeScript', 'CSS', 'Sections i18n', 'Tests scripts', 'Vitest', 'Migrations Django')) {
        Assert-True ($out -match ([regex]::Escape("  $name : OK ("))) "compatible: $name must pass:`n$out"
    }
    Assert-Contains $out (T 'Ordre conseill{e} : #1, #2') 'compatible'
    Assert-Contains $out (T 'Verdict : OK, fusionnables ensemble dans cet ordre.') 'compatible'
    Assert-Contains $out '#1 (' 'compatible'
    Assert-True (-not ($out -match 'Tests Django')) 'Django tests must only run with -Full.'
    Assert-True (@($script:NativeCalls | Where-Object { $_.Tool -eq 'fake-npm' -and $_.Arguments.StartsWith('ci') }).Count -eq 1) 'npm ci must run in the copy when nothing matches.'
    Assert-True (@($script:NativeCalls | Where-Object { $_.Tool -eq 'fake-uv' -and $_.Arguments -eq 'sync --frozen' }).Count -eq 1) 'uv sync must run in the copy when nothing matches.'
    $migrationCall = @($script:NativeCalls | Where-Object { $_.Arguments -match 'makemigrations' })[0]
    Assert-True ($migrationCall.Arguments -match 'preflight_settings' -and $migrationCall.Environment['PYTHON_DOTENV_DISABLED'] -eq '1' -and
        $migrationCall.Environment['POLYPBASE_TEST_POSTGRES'] -eq '0') 'The migration check must use the isolated SQLite settings.'
    Assert-True ($script:Seen['Python'].StartsWith($script:Seen['Tree'])) 'A fresh Python environment must live in the copy.'
    $scriptTests = @($script:NativeCalls | Where-Object { $_.Arguments -eq 'scripts/run-tests.mjs' })[0]
    Assert-True ($scriptTests.Environment['PATH'].StartsWith((Split-Path -Parent $script:Seen['Python']))) 'Frontend script tests must find the assembly Python first on PATH.'

    # -Full adds the Django tests; -Copy copies the summary without the log path.
    $out = Invoke-Together @(1, 2) -Full -Copy -Context 'full'
    Assert-True ($out -match 'Tests Django \(SQLite\) : OK') "full: Django tests must run:`n$out"
    $shards = @($script:NativeCalls | Where-Object { $_.Arguments -match 'run_backend_test_shard' } | ForEach-Object { $_.Arguments })
    Assert-True ($shards.Count -eq 2 -and $shards[0] -match 'cultures' -and $shards[1] -match 'rest') "full: both shards must run: $($shards -join '; ')"
    Assert-True ($null -ne $script:Copied -and -not $script:Copied.Contains('Journal complet') -and -not $script:Copied.Contains($fakeHome)) 'The copied summary must not contain the local log path.'

    # A code conflict between two PRs excludes the later PR.
    $out = Invoke-Together @(1, 3) -Context 'code conflict'
    Assert-Contains $out (T '#3 : conflit avec les PR pr{e}c{e}dentes : a.txt, PR exclue du test') 'code conflict'
    Assert-Contains $out (T 'Verdict : NON') 'code conflict'
    Assert-Contains $out 'conflit de code #3' 'code conflict'
    Assert-Contains $out (T '#3 apr{eg}s r{e}solution de son conflit') 'code conflict'

    # A conflict limited to DECISIONS.md is resolved in the copy and reported.
    $out = Invoke-Together @(4, 5) -Context 'decisions'
    Assert-Contains $out (T '#5 : conflit DECISIONS.md avec les PR pr{e}c{e}dentes, r{e}solu dans la copie, {a} corriger avant fusion (Update-PrBranch 5)') 'decisions'
    Assert-Contains $out '#5 (Update-PrBranch 5 juste avant)' 'decisions'
    Assert-Contains $out (T 'Verdict : OK apr{eg}s Update-PrBranch pour DECISIONS.md (#5).') 'decisions'
    $seenDecisions = $script:Seen['Decisions']
    Assert-True ($seenDecisions.Contains("$rowAlpha`n$rowBeta`n") -and $seenDecisions -notmatch '(?m)^(<{7}|={7}|>{7}|\|{7})') "decisions: the checks must see both rows without markers:`n$seenDecisions"

    # Two migrations with the same number are a clear error.
    $out = Invoke-Together @(6, 7) -Context 'migrations'
    Assert-Contains $out (T 'Migrations Django : {E}CHEC') 'migrations'
    Assert-Contains $out (T 'num{e}ro de migration en double : cultures 0002 (0002_alpha, 0002_beta)') 'migrations'
    Assert-Contains $out (T 'Verdict : NON') 'migrations'

    # Two leaf migrations reported by Django are named.
    $script:MakemigrationsResult = [pscustomobject]@{
        ExitCode = 1
        Output = @("CommandError: Conflicting migrations detected; multiple leaf nodes in the migration graph: (0002_x, 0003_y in cultures).")
    }
    $out = Invoke-Together @(1, 2) -Context 'leaves'
    Assert-Contains $out (T 'plusieurs migrations finales : cultures (0002_x, 0003_y)') 'leaves'
    $script:MakemigrationsResult = $null

    # A failing check gives a negative verdict.
    $script:CheckExit = @{ 'test:unit' = 1 }
    $out = Invoke-Together @(1, 2) -Context 'failing check'
    Assert-Contains $out (T '  Vitest : {E}CHEC (') 'failing check'
    Assert-Contains $out (T 'Verdict : NON, ne pas fusionner ensemble en l''{e}tat (1 v{e}rification(s) en {e}chec).') 'failing check'
    Assert-Contains $out (T 'Ordre conseill{e} : aucun') 'failing check'
    $script:CheckExit = @{}

    # Identical lock files reuse the existing installations without modifying them.
    $sourceModules = Join-Path $mainRoot 'frontend/node_modules'
    Write-FixtureFile $sourceModules '.package-lock.json' '{"lockfileVersion":3,"packages":{"node_modules/left-pad":{"version":"1.3.0","integrity":"sha512-x"}}}'
    Write-FixtureFile $sourceModules 'left-pad/index.js' 'module.exports = 1;'
    $sourcePython = Get-PrAssemblyVenvPython (Join-Path $mainRoot '.venv')
    Write-FixtureFile (Split-Path -Parent $sourcePython) (Split-Path -Leaf $sourcePython) ''
    $script:UvCheckExit = 0
    $out = Invoke-Together @(1, 2) -Context 'reuse'
    Assert-True ($script:Seen['Linked']) 'reuse: node_modules packages must be linked to the identical installation.'
    Assert-True (@($script:NativeCalls | Where-Object { $_.Arguments.StartsWith('ci') -or $_.Arguments -eq 'sync --frozen' }).Count -eq 0) ('reuse: nothing must be installed: ' + (($script:NativeCalls | ForEach-Object { $_.Tool + ' ' + $_.Arguments + ' @ ' + $_.Directory }) -join '; '))
    Assert-True ($script:Seen['Python'] -ceq $sourcePython) "reuse: the existing Python environment must be used read-only, got $($script:Seen['Python'])."
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $sourceModules '.vite'))) 'reuse: tool caches must not be written to the reused installation.'
    Assert-True ([IO.File]::ReadAllText((Join-Path $sourceModules 'left-pad/index.js')) -ceq 'module.exports = 1;') 'reuse: the reused installation must stay intact.'

    # An error in the middle still removes the temporary worktree, and only it.
    $script:ThrowOn = 'typecheck'
    $before = Get-MainState
    $tempBefore = @(Get-TempAssemblies)
    Assert-True ((Get-Failure { Test-PrTogether 1, 2 }) -ceq 'Simulated failure in the middle.') 'The error must propagate.'
    Assert-Untouched $before $tempBefore 'error'
    Assert-True (Test-Path -LiteralPath (Join-Path $sourceModules 'left-pad/index.js')) 'error: the reused installation must survive the cleanup.'
    Assert-True (-not (Test-Path -LiteralPath $script:Seen['Tree'])) 'error: the assembly folder must be gone.'

    # Stopping the running command (what Ctrl+C does) also removes the temporary worktree.
    $marker = Join-Path $fakeHome 'hang-marker.txt'
    $runspace = [runspacefactory]::CreateRunspace()
    $runspace.Open()
    $shell = [powershell]::Create()
    $shell.Runspace = $runspace
    try {
        $runspace.SessionStateProxy.SetVariable('AssemblyScript', (Join-Path $PSScriptRoot 'pr_assembly.ps1'))
        $runspace.SessionStateProxy.SetVariable('Definitions', $script:FakeDefinitions)
        $runspace.SessionStateProxy.SetVariable('Prs', $script:FakePrs)
        $runspace.SessionStateProxy.SetVariable('Marker', $marker)
        [void]$shell.AddScript(@'
$ErrorActionPreference = 'Stop'
. $AssemblyScript
. ([scriptblock]::Create($Definitions))
$script:FakePrs = $Prs
$script:HangMarker = $Marker
$script:UvCheckExit = 0
$script:ThrowOn = 'hang'
Test-PrTogether 1, 2 6>$null
'@)
        $before = Get-MainState
        $tempBefore = @(Get-TempAssemblies)
        $async = $shell.BeginInvoke()
        $clock = [Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-Path -LiteralPath $marker) -and -not $async.IsCompleted -and $clock.Elapsed.TotalSeconds -lt 120) {
            Start-Sleep -Milliseconds 100
        }
        if (-not (Test-Path -LiteralPath $marker)) {
            # Enumerating a stream of a running pipeline blocks, so read it only after the end.
            $errors = if ($async.IsCompleted) { @($shell.Streams.Error | ForEach-Object { [string]$_ }) -join '; ' } else { 'still running' }
            throw "The stop test never reached the checks: $errors"
        }
        $hangTree = [IO.File]::ReadAllText($marker)
        Assert-True (Test-Path -LiteralPath $hangTree) 'The assembly must exist while the check runs.'
        $shell.Stop()
        Assert-True ($shell.InvocationStateInfo.State -eq 'Stopped') "Expected a stopped pipeline, got $($shell.InvocationStateInfo.State)."
        Assert-Untouched $before $tempBefore 'stop'
        Assert-True (-not (Test-Path -LiteralPath $hangTree)) 'stop: the assembly folder must be gone.'
        Assert-True (Test-Path -LiteralPath (Join-Path $sourceModules 'left-pad/index.js')) 'stop: the reused installation must survive the cleanup.'
    } finally {
        $shell.Dispose()
        $runspace.Dispose()
    }
    $script:ThrowOn = ''
    $script:UvCheckExit = 1

    # Clear French errors: gh signed out, GitHub unreachable, unknown, merged or changed PR, failed fetch.
    $script:GhMode = 'auth'
    Assert-True ((Get-Failure { Test-PrTogether 1, 2 }) -match (T "gh n'est pas connect{e}")) 'A signed-out gh must be explained.'
    $script:GhMode = 'network'
    Assert-True ((Get-Failure { Test-PrTogether 1, 2 }) -match 'GitHub est inaccessible') 'An unreachable GitHub must be explained.'
    $script:GhMode = ''
    Assert-True ((Get-Failure { Test-PrTogether 1, 99 }) -ceq 'La PR #99 est introuvable sur GitHub.') 'An unknown PR must be explained.'
    Assert-True ((Get-Failure { Test-PrTogether 1, 1 }) -match 'une fois') 'A repeated PR must be refused.'
    $script:FakePrs[2]['state'] = 'MERGED'
    Assert-True ((Get-Failure { Test-PrTogether 1, 2 }) -match (T 'd{e}j{a} fusionn{e}e')) 'A merged PR must be refused.'
    $script:FakePrs[2]['state'] = 'OPEN'
    $realHead = $script:FakePrs[2]['headRefOid']
    $script:FakePrs[2]['headRefOid'] = 'f' * 40
    $before = Get-MainState
    $tempBefore = @(Get-TempAssemblies)
    Assert-True ((Get-Failure { Test-PrTogether 1, 2 }) -match (T 'a chang{e} pendant le test')) 'A moved PR head must be refused.'
    Assert-Untouched $before $tempBefore 'moved head'
    $script:FakePrs[2]['headRefOid'] = $realHead
    Invoke-FixtureGit $mainRoot @('remote', 'set-url', 'origin', (Join-Path $fakeHome 'missing.git')) | Out-Null
    Assert-True ((Get-Failure { Test-PrTogether 1, 2 }) -match (T 'git fetch a {e}chou{e}')) 'A failed fetch must be explained.'
    Invoke-FixtureGit $mainRoot @('remote', 'set-url', 'origin', $origin) | Out-Null

    # --- Update-PrBranch ----------------------------------------------------------
    # main moves on: a new DECISIONS.md row and a code change on line 1 of a.txt.
    $rowMain = '| D9 | Main decision. | M |'
    Write-FixtureFile $seed 'docs/DECISIONS.md' $decisions.Replace("Everywhere |`n", "Everywhere |`n$rowMain`n")
    Write-FixtureFile $seed 'a.txt' "line1 from main`nline2`nline3`n"
    Invoke-FixtureGit $seed @('commit', '--quiet', '-am', 'main moves on') | Out-Null
    Invoke-FixtureGit $seed @('switch', '--quiet', '-c', 'pr11', 'main') | Out-Null
    Write-FixtureFile $seed 'eleven.txt' "eleven`n"
    Invoke-FixtureGit $seed @('add', '-A') | Out-Null
    Invoke-FixtureGit $seed @('commit', '--quiet', '-m', 'change pr11') | Out-Null
    Invoke-FixtureGit $seed @('switch', '--quiet', 'main') | Out-Null
    Publish-Fixture
    Invoke-FixtureGit $origin @('fetch', '--quiet', $seed, '+refs/heads/pr11:refs/pull/11/head') | Out-Null
    $script:FakePrs[11] = [ordered]@{
        number = 11; title = 'Fixture 11'; state = 'OPEN'; baseRefName = 'main'; headRefName = 'pr11'
        headRefOid = @(Invoke-FixtureGit $seed @('rev-parse', 'refs/heads/pr11'))[0]; isCrossRepository = $false
    }
    $script:FakePrs[8] = [ordered]@{ number = 8; title = 'Fork'; state = 'OPEN'; baseRefName = 'main'; headRefName = 'pr1'; headRefOid = $script:FakePrs[1]['headRefOid']; isCrossRepository = $true }
    $script:FakePrs[9] = [ordered]@{ number = 9; title = 'Merged'; state = 'MERGED'; baseRefName = 'main'; headRefName = 'pr1'; headRefOid = $script:FakePrs[1]['headRefOid']; isCrossRepository = $false }
    $script:FakePrs[10] = [ordered]@{ number = 10; title = 'Closed'; state = 'CLOSED'; baseRefName = 'main'; headRefName = 'pr1'; headRefOid = $script:FakePrs[1]['headRefOid']; isCrossRepository = $false }
    Invoke-FixtureGit $mainRoot @('fetch', '--quiet', 'origin') | Out-Null

    $worktreeBase = Join-Path $fakeHome 'worktrees'
    function New-FixtureWorktree {

        param([string]$Branch)
        $path = Join-Path (Join-Path $worktreeBase $Branch) 'POLYPBASE'
        Invoke-FixtureGit $mainRoot @('worktree', 'add', '--quiet', '-b', $Branch, $path, "refs/remotes/origin/$Branch") | Out-Null
        Invoke-FixtureGit $path @('branch', '--quiet', '--set-upstream-to', "origin/$Branch") | Out-Null
        return $path
    }

    function Get-WorktreeState {

        param([string]$Path)
        [pscustomobject]@{
            Head = @(Invoke-FixtureGit $Path @('rev-parse', 'HEAD'))[0]
            Status = (@(Invoke-FixtureGit $Path @('status', '--porcelain', '--untracked-files=all')) -join "`n")
        }
    }

    function Assert-NormalPush {

        param([string]$Branch)
        Assert-True ($script:Pushes.Count -eq 1) "Expected exactly one push, got $($script:Pushes.Count)."
        $pushArgs = @($script:Pushes[0])
        Assert-True ($pushArgs -contains "refs/heads/${Branch}:refs/heads/$Branch" -and $pushArgs -contains 'origin') "Unexpected push: $($pushArgs -join ' ')"
        Assert-True (-not @($pushArgs | Where-Object { $_ -match '^(-f|--force.*|\+.*)$' }).Count) "The push must not be forced: $($pushArgs -join ' ')"
    }

    # DECISIONS.md only: both rows kept, merge committed, push after confirmation.
    $wt4 = New-FixtureWorktree 'pr4'
    $old4 = (Get-WorktreeState $wt4).Head
    $script:Pushes.Clear(); $script:Confirm = $true; $script:Prompts = 0
    $lines = @(Update-PrBranch 4 6>&1 | ForEach-Object { [string]$_ })
    $after4 = Get-WorktreeState $wt4
    $parents = @(@(Invoke-FixtureGit $wt4 @('rev-list', '--parents', '-n', '1', 'HEAD'))[0] -split ' ')
    Assert-True ($parents.Count -eq 3 -and $parents[1] -ceq $old4) 'A merge commit on top of the PR head is expected.'
    Assert-True ($after4.Status -eq '') 'The worktree must be clean after the merge.'
    $text4 = [IO.File]::ReadAllText((Join-Path $wt4 'docs/DECISIONS.md'))
    Assert-True ($text4.Contains("$rowAlpha`n$rowMain`n") -and $text4 -notmatch '(?m)^(<{7}|={7}|>{7}|\|{7})') "Both rows must be kept without markers:`n$text4"
    Assert-True ($script:Prompts -eq 1) 'The push must be confirmed first.'
    Assert-NormalPush 'pr4'
    Assert-True (@($lines | Where-Object { $_ -match 'DECISIONS.md' }).Count -ge 1) 'The DECISIONS.md resolution must be shown.'

    # Refused push: clear error, nothing forced, the merge commit stays local.
    $wt5 = New-FixtureWorktree 'pr5'
    $script:Pushes.Clear(); $script:PushFails = $true
    $failure = Get-Failure { Update-PrBranch 5 }
    Assert-True ($failure -match (T 'Push refus{e}') -and $failure -match (T 'Rien n''a {e}t{e} forc{e}')) "A refused push must be explained: $failure"
    Assert-NormalPush 'pr5'
    Assert-True (@(@(Invoke-FixtureGit $wt5 @('rev-list', '--parents', '-n', '1', 'HEAD'))[0] -split ' ').Count -eq 3) 'The merge commit must stay local after a refused push.'
    $script:PushFails = $false

    # Declined push: nothing is pushed.
    $wt2 = New-FixtureWorktree 'pr2'
    $script:Pushes.Clear(); $script:Confirm = $false
    $lines = @(Update-PrBranch 2 6>&1 | ForEach-Object { [string]$_ })
    Assert-True ($script:Pushes.Count -eq 0) 'A declined push must not push.'
    Assert-True (@($lines | Where-Object { $_ -match (T 'Rien n''a {e}t{e} pouss{e}') }).Count -eq 1) 'A declined push must be reported.'
    $script:Confirm = $true

    # Any other conflict: merge aborted, worktree left as it was, files listed.
    $wt1 = New-FixtureWorktree 'pr1'
    $before1 = Get-WorktreeState $wt1
    $failure = Get-Failure { Update-PrBranch 1 }
    Assert-True ($failure -match 'Conflit hors DECISIONS.md' -and $failure -match 'a\.txt') "A code conflict must be refused with its files: $failure"
    $after1 = Get-WorktreeState $wt1
    Assert-True ($after1.Head -ceq $before1.Head -and $after1.Status -ceq $before1.Status) 'A refused merge must leave the worktree as it was.'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path (@(Invoke-FixtureGit $wt1 @('rev-parse', '--absolute-git-dir'))[0]) 'MERGE_HEAD'))) 'No merge may remain in progress.'

    # Dirty worktree: refused, untouched.
    $wt6 = New-FixtureWorktree 'pr6'
    Write-FixtureFile $wt6 'scratch.txt' 'draft'
    $before6 = Get-WorktreeState $wt6
    Assert-True ((Get-Failure { Update-PrBranch 6 }) -match (T 'non commit{e}es')) 'A dirty worktree must be refused.'
    $after6 = Get-WorktreeState $wt6
    Assert-True ($after6.Head -ceq $before6.Head -and $after6.Status -ceq $before6.Status) 'A dirty worktree must be left untouched.'

    # Not at the remote head: refused.
    $wt7 = New-FixtureWorktree 'pr7'
    Write-FixtureFile $wt7 'local.txt' 'local'
    Invoke-FixtureGit $wt7 @('add', '-A') | Out-Null
    Invoke-FixtureGit $wt7 @('commit', '--quiet', '-m', 'local only') | Out-Null
    Assert-True ((Get-Failure { Update-PrBranch 7 }) -match (T 't{e}te distante')) 'A worktree ahead of origin must be refused.'

    # Missing worktree, fork, merged, closed, unknown: refused.
    Assert-True ((Get-Failure { Update-PrBranch 3 }) -match 'Aucun worktree local sur la branche pr3') 'A missing worktree must be refused.'
    Assert-True ((Get-Failure { Update-PrBranch 8 }) -match 'fork') 'A fork must be refused.'
    Assert-True ((Get-Failure { Update-PrBranch 9 }) -match (T 'fusionn{e}e')) 'A merged PR must be refused.'
    Assert-True ((Get-Failure { Update-PrBranch 10 }) -match (T 'ferm{e}e')) 'A closed PR must be refused.'
    Assert-True ((Get-Failure { Update-PrBranch 99 }) -ceq 'La PR #99 est introuvable sur GitHub.') 'An unknown PR must be refused.'

    # Already up to date: nothing to merge, nothing to push.
    $wt11 = New-FixtureWorktree 'pr11'
    $before11 = Get-WorktreeState $wt11
    $script:Pushes.Clear(); $script:Prompts = 0
    $lines = @(Update-PrBranch 11 6>&1 | ForEach-Object { [string]$_ })
    Assert-True (@($lines | Where-Object { $_ -match (T 'd{e}j{a} {a} jour') }).Count -eq 1) 'An up-to-date branch must be reported.'
    Assert-True ((Get-WorktreeState $wt11).Head -ceq $before11.Head -and $script:Pushes.Count -eq 0 -and $script:Prompts -eq 0) 'An up-to-date branch must not change.'
} finally {
    $env:USERPROFILE = $oldUserProfile
    Remove-PrAssemblyDirectory $fakeHome
}

Write-Host 'pr_assembly tests passed.'
