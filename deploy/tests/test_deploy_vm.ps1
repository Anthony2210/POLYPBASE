# Parse and exercise selected blocks only. Never invoke the deployment script.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$deployPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'deploy_vm.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($deployPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -ne 0) {
    throw ($parseErrors | Out-String)
}
$source = [System.IO.File]::ReadAllText($deployPath)

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

foreach ($name in @('Write-Step', 'Invoke-NativeCommand', 'Invoke-RemoteCommand', 'Show-RemoteDiagnostics', 'Get-GitHubRepositorySlug', 'Invoke-GitHubApi', 'Assert-VerifiedGitHubCi')) {
    $definition = $ast.Find({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    Assert-True ($null -ne $definition) "Function not found: $name"
    . ([scriptblock]::Create($definition.Extent.Text))
}

# The obsolete migration approval parameter must no longer be bindable.
Assert-True (-not ($ast.ParamBlock.Parameters.Name.VariablePath.UserPath -contains 'ReviewedMigrationApproval')) `
    'Obsolete migration approval parameter remains bindable.'

# A local PowerShell child is a native-output fixture, not plink or SSH.
$nativeShell = (Get-Process -Id $PID).Path
Invoke-NativeCommand -Label 'Test native success' -FilePath $nativeShell -Arguments @(
    '-NoProfile', '-NonInteractive', '-Command', '[Console]::WriteLine(''NATIVE_SUCCESS_VISIBLE''); exit 0'
) | Out-Null
$failureCaught = $false
try {
    Invoke-NativeCommand -Label 'Test native failure' -FilePath $nativeShell -Arguments @(
        '-NoProfile', '-NonInteractive', '-Command', '[Console]::WriteLine(''NATIVE_FAILURE_VISIBLE''); exit 7'
    ) | Out-Null
}
catch {
    $failureCaught = $_.Exception.Message -match 'failed with exit code 7'
}
Assert-True $failureCaught 'Native exit status was not propagated.'
Invoke-NativeCommand -Label 'Test native stderr' -FilePath $nativeShell -Arguments @(
    '-NoProfile', '-NonInteractive', '-Command', '[Console]::Error.WriteLine(''NATIVE_STDERR_VISIBLE''); exit 0'
) | Out-Null
$captured = Invoke-NativeCommand -Label 'Test capture contract' -FilePath $nativeShell -Arguments @(
    '-NoProfile', '-NonInteractive', '-Command', '[Console]::WriteLine(''CAPTURE_VALUE''); exit 0'
) -Capture
Assert-True ($captured -ceq 'CAPTURE_VALUE') 'Captured output contract changed.'

# Exercise only the three local Django command ASTs, never the deployment body.
$djangoCommands = @($ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.CommandAst] -and
        $node.GetCommandName() -eq 'Invoke-NativeCommand' -and
        $node.Extent.Text.Contains('backend\manage.py')
}, $true))
Assert-True ($djangoCommands.Count -eq 3) 'Expected exactly three Django preflight commands.'
$uvPath = 'fake-uv-never-executed'
$script:DjangoArguments = @()
function Invoke-NativeCommand {
    param([string]$Label, [string]$FilePath, [string[]]$Arguments, [switch]$Capture)
    Assert-True ($FilePath -ceq $uvPath) 'Unexpected Django executable.'
    $script:DjangoArguments += ,$Arguments
}
foreach ($command in $djangoCommands) {
    & ([scriptblock]::Create($command.Extent.Text))
}
Assert-True ($script:DjangoArguments[0][3] -ceq 'check') 'System checks were removed.'
Assert-True ($script:DjangoArguments[1][3] -ceq 'makemigrations') 'Migration drift checks were removed.'
Assert-True ($script:DjangoArguments[1] -contains '--check') 'Migration drift must fail.'
Assert-True ($script:DjangoArguments[1] -contains '--dry-run') 'Migration drift must not write files.'
Assert-True ($script:DjangoArguments[2][3] -ceq 'test') 'Backend tests were removed.'
foreach ($app in @('accounts', 'audit', 'cultures', 'exports', 'measurements', 'organizations', 'taxonomy')) {
    Assert-True ($script:DjangoArguments[2] -contains "apps.$app") "Missing backend coverage: $app"
}
foreach ($arguments in $script:DjangoArguments) {
    $selectors = @($arguments | Where-Object { $_ -like '--settings*' })
    Assert-True ($selectors.Count -eq 1) 'Each command needs exactly one settings selector.'
    Assert-True ($selectors[0] -ceq '--settings=config.preflight_settings') 'Django preflight must force isolated settings.'
    # Prove native argument forwarding on the current PowerShell version too.
    $fixturePath = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString() + '.ps1')
    try {
        [System.IO.File]::WriteAllText($fixturePath, '[Console]::WriteLine($args[-1])')
        $selector = & $nativeShell -NoProfile -NonInteractive -File $fixturePath @arguments
        Assert-True ($LASTEXITCODE -eq 0 -and $selector -ceq '--settings=config.preflight_settings') 'Native child lost the settings selector.'
    }
    finally {
        Remove-Item -LiteralPath $fixturePath -ErrorAction SilentlyContinue
    }
}
Assert-True (-not $source.Contains("`$env:POSTGRES_DB = ''")) 'Do not rely on empty environment variables.'
Write-Host ('PREFLIGHT_ARGUMENTS_OK PowerShell ' + $PSVersionTable.PSVersion)

# Replace only the native boundary. The real remote wrapper and diagnostics run
# with a fake transport so no VM, network, key file or production tool is used.
function Invoke-NativeCommand {
    param([string]$Label, [string]$FilePath, [string[]]$Arguments, [switch]$Capture)
    $script:ObservedArguments = $Arguments
    if ($Label -eq 'Service status') {
        Write-Host 'SERVICE_DIAGNOSTIC_VISIBLE'
        throw 'Fixture inactive service'
    }
    if ($Label -eq 'Recent application logs') {
        Write-Host 'JOURNAL_DIAGNOSTIC_VISIBLE'
    }
}
$script:PlinkPath = 'fake-plink-never-executed'
$script:ResolvedKeyPath = 'fake-key-never-read'
$VmUser = 'fixture-user'
$VmHost = 'fixture-host.invalid'
$HostKeyFingerprint = 'fixture-host-key'
$remoteScript = '/tmp/fixture-executor.sh'

$prepareStart = $source.IndexOf('    $prepareCommand = "sudo -n -u polypbase')
$prepareEnd = $source.IndexOf("    Invoke-RemoteCommand -Label 'Restart Polypbase'", $prepareStart)
$prepare = [scriptblock]::Create($source.Substring($prepareStart, $prepareEnd - $prepareStart))
$targetCommit = '23a9f3edd37da19d2d11d4378009f339e6d14db8'
& $prepare
$expected = "sudo -n -u polypbase /bin/bash $remoteScript $targetCommit"
Assert-True ($script:ObservedArguments[-1] -ceq $expected) 'Unexpected migration approval argument was passed.'
Assert-True ($script:ObservedArguments[0] -ceq '-batch') 'Plink batch safeguard changed.'
Assert-True ($script:ObservedArguments[1] -ceq '-hostkey') 'Plink host-key safeguard changed.'
Show-RemoteDiagnostics

# Verified fast mode: the GitHub API boundary is replaced by an in-memory fixture.
$slug = 'owner/repo'
$sha = $targetCommit
function New-CiFixture {
    param([hashtable]$Run = @{}, [object[]]$Jobs = $null)
    $runObject = @{
        id = 42; head_sha = $sha; head_branch = 'main'; event = 'push'
        path = '.github/workflows/ci.yml'; status = 'completed'; conclusion = 'success'
        repository = @{ full_name = $slug }; head_repository = @{ full_name = $slug }
    }
    foreach ($key in $Run.Keys) { $runObject[$key] = $Run[$key] }
    if ($null -eq $Jobs) {
        $Jobs = @(
            @{ name = 'Frontend checks'; head_sha = $sha; status = 'completed'; conclusion = 'success' },
            @{ name = 'Backend checks'; head_sha = $sha; status = 'completed'; conclusion = 'success' }
        )
    }
    $script:CiRuns = [pscustomobject]@{ workflow_runs = @([pscustomobject]$runObject) }
    $script:CiJobs = [pscustomobject]@{ total_count = $Jobs.Count; jobs = @($Jobs | ForEach-Object { [pscustomobject]$_ }) }
}
function Invoke-GitHubApi {
    param([string]$Path)
    if ($script:CiApiDown) { throw 'Fixture GitHub API unavailable' }
    if ($Path -like "repos/$slug/actions/runs?head_sha=$sha*") { return $script:CiRuns }
    if ($Path -like "repos/$slug/actions/runs/42/jobs*") { return $script:CiJobs }
    throw "Unexpected API path: $Path"
}
function Assert-FastModeRefused {
    param([string]$Case)
    $refused = $false
    try { Assert-VerifiedGitHubCi -Slug $slug -TargetCommit $sha | Out-Null }
    catch { $refused = $_.Exception.Message -match 'Verified fast mode refused' }
    Assert-True $refused "Fast mode must fail closed: $Case"
}

$script:CiApiDown = $false
New-CiFixture
$verifiedRun = Assert-VerifiedGitHubCi -Slug $slug -TargetCommit $sha
Assert-True ($verifiedRun.id -eq 42) 'Valid CI was not accepted.'

New-CiFixture -Run @{ conclusion = 'failure' }
Assert-FastModeRefused 'failed run'
New-CiFixture -Run @{ status = 'in_progress'; conclusion = $null }
Assert-FastModeRefused 'incomplete run'
New-CiFixture -Run @{ head_sha = ('c' * 40) }
Assert-FastModeRefused 'wrong commit'
New-CiFixture -Run @{ head_branch = 'feature' }
Assert-FastModeRefused 'wrong branch'
New-CiFixture -Run @{ event = 'pull_request' }
Assert-FastModeRefused 'wrong event'
New-CiFixture -Run @{ path = '.github/workflows/other.yml' }
Assert-FastModeRefused 'unofficial workflow'
New-CiFixture -Run @{ head_repository = @{ full_name = 'fork/repo' } }
Assert-FastModeRefused 'fork run'
New-CiFixture -Jobs @(@{ name = 'Backend checks'; head_sha = $sha; status = 'completed'; conclusion = 'success' })
Assert-FastModeRefused 'missing frontend job'
New-CiFixture -Jobs @(@{ name = 'Frontend checks'; head_sha = $sha; status = 'completed'; conclusion = 'success' })
Assert-FastModeRefused 'missing backend job'
New-CiFixture -Jobs @(
    @{ name = 'Frontend checks'; head_sha = $sha; status = 'completed'; conclusion = 'success' },
    @{ name = 'Backend checks'; head_sha = $sha; status = 'completed'; conclusion = 'skipped' }
)
Assert-FastModeRefused 'skipped job'
New-CiFixture
$script:CiJobs.total_count = 150
Assert-FastModeRefused 'truncated job list'
New-CiFixture
$script:CiRuns = [pscustomobject]@{ workflow_runs = @($script:CiRuns.workflow_runs[0], $script:CiRuns.workflow_runs[0]) }
Assert-FastModeRefused 'ambiguous runs'
New-CiFixture
$script:CiRuns = [pscustomobject]@{ workflow_runs = @() }
Assert-FastModeRefused 'no run'
New-CiFixture
$script:CiApiDown = $true
Assert-FastModeRefused 'unavailable API'
$script:CiApiDown = $false

Assert-True ((Get-GitHubRepositorySlug -RemoteUrl 'https://github.com/Anthony2210/POLYPBASE.git') -ceq 'Anthony2210/POLYPBASE') 'HTTPS remote slug.'
Assert-True ((Get-GitHubRepositorySlug -RemoteUrl 'git@github.com:Anthony2210/POLYPBASE.git') -ceq 'Anthony2210/POLYPBASE') 'SSH remote slug.'
$slugRejected = $false
try { Get-GitHubRepositorySlug -RemoteUrl 'https://example.com/a/b.git' | Out-Null } catch { $slugRejected = $true }
Assert-True $slugRejected 'Non-GitHub remote must be rejected.'

# Structure: the flag is opt-in and only the two redundant local steps are gated.
Assert-True ($ast.ParamBlock.Parameters.Name.VariablePath.UserPath -contains 'UseVerifiedGitHubCi') 'Flag missing.'
$flag = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'UseVerifiedGitHubCi' }
Assert-True ($flag.StaticType -eq [System.Management.Automation.SwitchParameter]) 'Flag must be an opt-in switch.'
$gates = @($ast.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.IfStatementAst] -and
        $node.Clauses[0].Item1.Extent.Text -ceq '-not $UseVerifiedGitHubCi'
}, $true))
Assert-True ($gates.Count -eq 1) 'Exactly one skip gate expected.'
$gateText = $gates[0].Extent.Text
Assert-True ($gateText.Contains("'Django test suite'") -and $gateText.Contains("'Frontend production build'")) 'Gate must cover tests and build.'
Assert-True (-not $gateText.Contains("'check'") -and -not $gateText.Contains('makemigrations')) 'Checks and drift must stay ungated.'
Assert-True (([regex]::Matches($source, "'Django test suite'")).Count -eq 1) 'Test step must exist once.'
Assert-True (-not $source.Contains('ReviewedMigrationApproval')) 'Obsolete migration approval parameter remains.'

# Migration broker client: opt-in, CI-verified, read-only plan available, and
# strictly before (never inside) the deploy path. The transport stays faked.
$migrationParameter = $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -eq 'Migration' }
Assert-True ($null -ne $migrationParameter) 'Migration parameter missing.'
$validateSet = @($migrationParameter.Attributes | Where-Object { $_.TypeName.Name -eq 'ValidateSet' })
Assert-True ($validateSet.Count -eq 1) 'Migration must be a ValidateSet.'
$allowed = @($validateSet[0].PositionalArguments | ForEach-Object { $_.Value })
Assert-True ((($allowed | Sort-Object) -join ',') -ceq 'Apply,Plan') 'Migration accepts only Plan and Apply.'

$guardStart = $source.IndexOf('if ($Migration -and -not $UseVerifiedGitHubCi) {')
$guardEnd = $source.IndexOf('if ([string]::IsNullOrWhiteSpace($Repository))', $guardStart)
$guard = [scriptblock]::Create($source.Substring($guardStart, $guardEnd - $guardStart))
foreach ($case in @(
    @{ Migration = 'Apply'; UseVerifiedGitHubCi = $false; PreflightOnly = $false; Refused = $true },
    @{ Migration = 'Plan'; UseVerifiedGitHubCi = $false; PreflightOnly = $false; Refused = $true },
    @{ Migration = 'Plan'; UseVerifiedGitHubCi = $true; PreflightOnly = $true; Refused = $true },
    @{ Migration = 'Apply'; UseVerifiedGitHubCi = $true; PreflightOnly = $false; Refused = $false },
    @{ Migration = ''; UseVerifiedGitHubCi = $false; PreflightOnly = $false; Refused = $false }
)) {
    $Migration = $case.Migration
    $UseVerifiedGitHubCi = $case.UseVerifiedGitHubCi
    $PreflightOnly = $case.PreflightOnly
    $refused = $false
    try { & $guard } catch { $refused = $true }
    Assert-True ($refused -eq $case.Refused) "Migration guard mismatch for $($case | ConvertTo-Json -Compress)."
}

$clientStart = $source.IndexOf('    if ($Migration) {', $guardEnd)
$uploadStep = $source.IndexOf("    Write-Step 'Upload verified deployment executor'")
$preflightReturn = $source.IndexOf('    if ($PreflightOnly) {', $guardEnd)
Assert-True ($preflightReturn -lt $clientStart -and $clientStart -lt $uploadStep) 'Migration client must sit after preflight and before any deploy step.'
$client = [scriptblock]::Create($source.Substring($clientStart, $uploadStep - $clientStart))
function Invoke-NativeCommand {
    param([string]$Label, [string]$FilePath, [string[]]$Arguments, [switch]$Capture)
    $script:MigrationCalls += ,$Arguments
}
foreach ($mode in @('Plan', 'Apply')) {
    $script:MigrationCalls = @()
    $Migration = $mode
    & $client | Out-Null
    Assert-True ($script:MigrationCalls.Count -eq 1) "Exactly one remote call expected for $mode."
    $call = $script:MigrationCalls[0]
    $expected = "sudo -n /usr/local/libexec/polypbase-migration-broker $($mode.ToLowerInvariant()) $targetCommit"
    Assert-True ($call[-1] -ceq $expected) "Unexpected broker command for ${mode}: $($call[-1])"
    Assert-True ($call[1] -ceq '-hostkey') 'Plink host-key pinning changed for the broker.'
    if ($mode -eq 'Plan') {
        Assert-True ($call[0] -ceq '-batch') 'Plan mode must stay batch and non-interactive.'
        Assert-True ($call -notcontains '-t') 'Plan mode must not allocate a pty.'
    }
    else {
        Assert-True ($call[0] -ceq '-t') 'Apply mode needs -t so the typed confirmation reaches the broker.'
        Assert-True ($call -notcontains '-batch') 'Apply mode must not use -batch, which never forwards stdin.'
    }
}
$clientText = $source.Substring($clientStart, $uploadStep - $clientStart)
foreach ($forbidden in @('pscp', 'systemctl', 'deploy_release', 'polypbase_migrator', 'PASSWORD', 'Read-Host')) {
    Assert-True (-not $clientText.Contains($forbidden)) "Migration client must not use $forbidden."
}
Write-Host 'MIGRATION_CLIENT_OK'

Write-Host 'POWERSHELL_TESTS_OK'
