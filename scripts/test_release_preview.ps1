# Exercise Show-NextRelease and Set-DeployedCommit on a disposable Git repository
# with a simulated GitHub boundary and a real failing gh shim.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'release_preview.ps1')

function Assert-True {
    param([bool]$Condition, [string]$Message)

    if (-not $Condition) { throw $Message }
}

function Assert-Contains {
    param([string]$Text, [string]$Expected, [string]$Message)

    $needle = ConvertTo-ReleasePreviewText $Expected
    if (-not $Text.Contains($needle)) {
        throw "$Message`nExpected to find:`n$needle`nIn:`n$Text"
    }
}

function Assert-NotContains {
    param([string]$Text, [string]$Unexpected, [string]$Message)

    $needle = ConvertTo-ReleasePreviewText $Unexpected
    if ($Text.Contains($needle)) {
        throw "$Message`nDid not expect:`n$needle`nIn:`n$Text"
    }
}

function Assert-Throws {
    param([scriptblock]$Action, [string]$ExpectedPattern, [string]$Message)

    $failure = $null
    try { & $Action | Out-Null } catch { $failure = $_.Exception.Message }
    Assert-True ($null -ne $failure) "${Message}: expected an error."
    $pattern = ConvertTo-ReleasePreviewText $ExpectedPattern
    Assert-True ($failure -match $pattern) "${Message}: unexpected error '$failure'."
    return $failure
}

$OnWindows = [IO.Path]::DirectorySeparatorChar -eq '\'
$RealRoot = $script:ReleasePreviewRoot
$TempRoot = Join-Path ([IO.Path]::GetTempPath()) ('release-preview-test-' + [guid]::NewGuid().ToString('N'))
$OriginPath = Join-Path $TempRoot 'origin.git'
$WorkPath = Join-Path $TempRoot 'work'
$HooksPath = Join-Path $TempRoot 'no-hooks'
$StateFile = Join-Path (Join-Path $TempRoot 'state') 'deployed-commit.txt'

function Invoke-TestGit {
    # A simple function: Git options such as -q stay in $args instead of
    # binding to PowerShell parameters.
    $Arguments = @($args | ForEach-Object { [string]$_ })
    $PSNativeCommandUseErrorActionPreference = $false
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & git -C $WorkPath @Arguments 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previous
    }
    if ($code -ne 0) { throw "test git $($Arguments -join ' ') failed: $($output -join "`n")" }
    return @($output | ForEach-Object { [string]$_ })
}

function Write-TestFile {
    param([string]$Path, [string]$Content)

    $full = Join-Path $WorkPath $Path
    $directory = Split-Path -Parent $full
    if (-not (Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
    [IO.File]::WriteAllText($full, $Content.Replace("`r`n", "`n"), [Text.UTF8Encoding]::new($false))
}

function Get-TestHead {
    return ([string](Invoke-TestGit rev-parse HEAD | Select-Object -First 1)).Trim()
}

function Add-TestPullRequest {
    param(
        [int]$Number,
        [string]$Branch,
        [string]$Title,
        [hashtable]$Files,
        [switch]$Squash
    )

    Invoke-TestGit switch -q -c $Branch | Out-Null
    foreach ($path in $Files.Keys) { Write-TestFile $path $Files[$path] }
    Invoke-TestGit add -A | Out-Null
    Invoke-TestGit commit -q -m $Title | Out-Null
    Invoke-TestGit switch -q main | Out-Null
    if ($Squash) {
        Invoke-TestGit merge -q --squash $Branch | Out-Null
        Invoke-TestGit commit -q -m "$Title (#$Number)" | Out-Null
    } else {
        Invoke-TestGit merge -q --no-ff -m "Merge pull request #$Number from fixture-owner/$Branch" -m $Title $Branch | Out-Null
    }
    Invoke-TestGit push -q origin main | Out-Null
    return (Get-TestHead)
}

# --- Simulated GitHub boundary ---
$script:FakeCiConclusion = 'success'
$script:FakeCiStatus = 'completed'
$script:FakeGhError = $null
$script:FakePrBodies = @{}
$script:FakeOpenPrs = @(
    [pscustomobject]@{ number = 401; title = 'feat: wait for the namespace release'; body = "Context.`n`nDo not merge before #236 is deployed.`n" },
    [pscustomobject]@{ number = 402; title = 'docs: template only'; body = '<!-- Do not merge before #1 if needed -->' },
    [pscustomobject]@{ number = 403; title = 'fix: unrelated'; body = 'Nothing to wait for.' }
)

function Invoke-ReleasePreviewGh {
    param([string[]]$Arguments)

    if ($script:FakeGhError) { throw $script:FakeGhError }
    if ($Arguments[0] -eq 'api' -and $Arguments[1] -match '/commits/([0-9a-f]{40})/check-runs') {
        $sha = $Matches[1]
        $runs = @(
            [pscustomobject]@{ id = 1; name = 'ci-ok'; status = 'completed'; conclusion = 'failure'; head_sha = $sha; app = [pscustomobject]@{ slug = 'github-actions' } },
            [pscustomobject]@{ id = 2; name = 'ci-ok'; status = $script:FakeCiStatus; conclusion = $script:FakeCiConclusion; head_sha = $sha; app = [pscustomobject]@{ slug = 'github-actions' } },
            [pscustomobject]@{ id = 3; name = 'ci-ok'; status = 'completed'; conclusion = 'success'; head_sha = $sha; app = [pscustomobject]@{ slug = 'other-app' } }
        )
        return (ConvertTo-Json -InputObject ([pscustomobject]@{ total_count = 3; check_runs = $runs }) -Depth 5)
    }
    if ($Arguments[0] -eq 'pr' -and $Arguments[1] -eq 'list') {
        return (ConvertTo-Json -InputObject @($script:FakeOpenPrs) -Depth 5)
    }
    if ($Arguments[0] -eq 'pr' -and $Arguments[1] -eq 'view') {
        $number = [int]$Arguments[2]
        $body = if ($script:FakePrBodies.ContainsKey($number)) { $script:FakePrBodies[$number] } else { '' }
        return (ConvertTo-Json -InputObject ([pscustomobject]@{ body = $body }))
    }
    throw "Unexpected gh call: $($Arguments -join ' ')"
}

function Get-ReleasePreviewRepository { return 'fixture/REPO' }

function Invoke-Preview {
    param([string]$Since)

    if ($Since) { return ((Show-NextRelease -Since $Since) -join "`n").Replace("`r`n", "`n") }
    return ((Show-NextRelease) -join "`n").Replace("`r`n", "`n")
}

$MigrationHeader = @'
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = []

'@

New-Item -ItemType Directory -Path $TempRoot, $HooksPath | Out-Null
try {
    & git init -q --bare $OriginPath
    & git init -q -b main $WorkPath
    Invoke-TestGit config user.name 'Test Author' | Out-Null
    Invoke-TestGit config user.email 'author@example.invalid' | Out-Null
    Invoke-TestGit config commit.gpgsign false | Out-Null
    Invoke-TestGit config core.hooksPath $HooksPath | Out-Null
    Invoke-TestGit config core.autocrlf false | Out-Null
    Invoke-TestGit remote add origin $OriginPath | Out-Null

    Write-TestFile 'docs/STATUS.md' @'
# Status

- #236 is open, with exceptional migrations `taxonomy.0003_namespace` and `cultures.0002_other_name`.
'@
    Write-TestFile 'docs/operations/deployment-operations.md' "# Deploying`n"
    Write-TestFile 'frontend/src/App.tsx' "export const App = () => null;`n"
    Write-TestFile 'backend/apps/cultures/migrations/0001_initial.py' ($MigrationHeader + "    operations = []`n")
    Write-TestFile 'deploy/scripts/migration_broker.py' "# broker`n"
    Invoke-TestGit add -A | Out-Null
    Invoke-TestGit commit -q -m 'chore: base' | Out-Null
    Invoke-TestGit push -q -u origin main | Out-Null
    $Base = Get-TestHead

    $script:ReleasePreviewRoot = $WorkPath
    $script:ReleasePreviewStateFile = $StateFile

    # --- 1. Real failing gh shim: signed out gh gives clear "inconnu" sections ---
    $shimDir = Join-Path $TempRoot 'shim'
    New-Item -ItemType Directory -Path $shimDir | Out-Null
    if ($OnWindows) {
        [IO.File]::WriteAllLines((Join-Path $shimDir 'gh.cmd'), @('@echo off', 'echo To get started with GitHub CLI, please run: gh auth login 1>&2', 'exit 1'))
    } else {
        $shim = Join-Path $shimDir 'gh'
        [IO.File]::WriteAllLines($shim, @('#!/bin/sh', "echo 'To get started with GitHub CLI, please run: gh auth login' >&2", 'exit 1'))
        & chmod +x $shim
    }
    $fakeGhFunction = ${function:Invoke-ReleasePreviewGh}
    ${function:Invoke-ReleasePreviewGh} = {
        param([string[]]$Arguments)
        return ((Invoke-WorkDayTool gh 'Lecture GitHub' $Arguments) -join "`n")
    }
    $oldPath = $env:PATH
    $env:PATH = $shimDir + [IO.Path]::PathSeparator + $env:PATH
    try {
        $report = Invoke-Preview $Base
    } finally {
        $env:PATH = $oldPath
        ${function:Invoke-ReleasePreviewGh} = $fakeGhFunction
    }
    Assert-Contains $report 'ci-ok sur origin/main' 'Signed-out gh: CI line'
    Assert-Contains $report 'inconnu (gh n''est pas connect^e' 'Signed-out gh: CI must be unknown with the login hint'
    Assert-Contains $report 'PR ouvertes avec Do not merge before : inconnu' 'Signed-out gh: blocked PRs unknown'
    Assert-NotContains $report $shimDir 'Signed-out gh: no local path'

    # --- 2. No change ---
    $report = Invoke-Preview $Base
    Assert-Contains $report 'Rien de nouveau' 'No change: message'
    Assert-Contains $report 'ci-ok sur origin/main' 'No change: CI shown'
    Assert-Contains $report ': vert' 'No change: green CI'
    Assert-NotContains $report 'deploy_vm.ps1' 'No change: no command'

    # --- 3. Unknown commit, missing start, refusal of a non-ancestor ---
    Assert-Throws { Show-NextRelease -Since 'deadbeefdeadbeef' } 'Commit inconnu' 'Unknown commit' | Out-Null
    Assert-Throws { Show-NextRelease -Since '--output=x' } 'Commit invalide' 'Option-like commit' | Out-Null
    Assert-Throws { Show-NextRelease } 'Aucun commit de d^epart' 'No saved commit' | Out-Null
    Invoke-TestGit switch -q -c side | Out-Null
    Write-TestFile 'frontend/src/Side.tsx' "export const Side = 1;`n"
    Invoke-TestGit add -A | Out-Null
    Invoke-TestGit commit -q -m 'feat: side work' | Out-Null
    $SideCommit = Get-TestHead
    Invoke-TestGit switch -q main | Out-Null
    Assert-Throws { Show-NextRelease -Since $SideCommit } 'n''est pas un anc^ctre' 'Non-ancestor -Since' | Out-Null
    Assert-Throws { Set-DeployedCommit $SideCommit } 'n''est pas un anc^ctre' 'Non-ancestor Set-DeployedCommit' | Out-Null
    Assert-True (-not (Test-Path -LiteralPath $StateFile)) 'A refused Set-DeployedCommit must not write the state file.'

    # --- 4. Additive migration, file-based groups ---
    $pr1 = Add-TestPullRequest -Number 1 -Branch 'feat/banner' -Title 'feat(ui): add a banner' -Files @{ 'frontend/src/Banner.tsx' = "export const Banner = 1;`n"; 'frontend/src/Banner.test.tsx' = "test('x', () => {});`n" }
    Add-TestPullRequest -Number 2 -Branch 'fix/service' -Title 'fix(boxes): tighten a service' -Files @{ 'backend/apps/cultures/services.py' = "VALUE = 0`n"; 'backend/apps/cultures/tests/test_services.py' = "# test`n" } | Out-Null
    Add-TestPullRequest -Number 3 -Branch 'docs/guide' -Title 'docs: explain the guide' -Files @{ 'docs/guide.md' = "# Guide`n"; 'scripts/tool.ps1' = "# tool`n" } | Out-Null
    Add-TestPullRequest -Number 4 -Branch 'feat/additive' -Title 'feat(boxes): store notes' -Files @{
        'backend/apps/cultures/migrations/0002_actual_name.py' = $MigrationHeader + @'
    operations = [
        # Additive: a new table and a nullable column.
        migrations.CreateModel(
            name="Note",
            fields=[("id", models.BigAutoField(primary_key=True)), ("text", models.TextField(help_text="a (b) [c], d"))],
        ),
        migrations.AddField(model_name="box", name="label", field=models.CharField(max_length=10, null=True)),
        migrations.AddField(model_name="note", name="rank", field=models.IntegerField(default=0)),
        migrations.AddIndex(model_name="note", index=models.Index(fields=["rank"], name="note_rank")),
        migrations.AddField(model_name="box", name="lang", field=models.CharField(db_default="en", default="en", max_length=5)),
    ]
'@
    } | Out-Null
    $report = Invoke-Preview $Base
    Assert-Contains $report "Prochaine mise en ligne : $($Base.Substring(0, 8))" 'Additive: header'
    Assert-Contains $report "Visible dans l'application`n- add a banner (#1)" 'Additive: frontend PR is visible'
    Assert-Contains $report "Non visible`n- tighten a service (#2)" 'Additive: backend PR is not visible'
    Assert-Contains $report "Outils et documentation`n- explain the guide (#3)" 'Additive: docs and scripts PR is tooling'
    Assert-Contains $report "Non visible`n- tighten a service (#2)`n- store notes (#4)" 'Additive: migration PR is not visible'
    Assert-Contains $report "cultures`n- 0002_actual_name : additive (CreateModel, AddField, AddIndex)" 'Additive: classified additive'
    Assert-NotContains $report 'exceptionnelle' 'Additive: a doc line about another 0002 name must not match'
    Assert-Contains $report "Broker de migration : aucun fichier d'installation modifi^e." 'Additive: broker unchanged'
    Assert-Contains $report '- wait for the namespace release (#401)' 'Additive: blocked PR listed'
    Assert-Contains $report 'Do not merge before #236 is deployed.' 'Additive: blocked note quoted'
    Assert-NotContains $report '#402' 'Additive: a note inside an HTML comment is ignored'
    Assert-NotContains $report '#403' 'Additive: unrelated open PR is not listed'
    $preflight = $report.IndexOf('-UseVerifiedGitHubCi -PreflightOnly')
    $plan = $report.IndexOf('-UseVerifiedGitHubCi -Migration Plan')
    $apply = $report.IndexOf('-UseVerifiedGitHubCi -Migration Apply')
    $deploy = $report.IndexOf(".\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi`n")
    $save = $report.IndexOf('Set-DeployedCommit ')
    Assert-True ($preflight -ge 0 -and $preflight -lt $plan -and $plan -lt $apply -and $apply -lt $deploy -and $deploy -lt $save) "Additive: documented command order.`n$report"
    Assert-NotContains $report 'Attendre ci-ok' 'Additive: no CI wait when green'
    Assert-True ($report -notmatch '(?i)\bs\S{1}re\b|\bsafe\b') 'Never call a migration safe'

    # --- 5. Altering migration and RunPython ---
    Add-TestPullRequest -Number 5 -Branch 'feat/alter' -Title 'feat: alter boxes' -Files @{
        'backend/apps/cultures/migrations/0003_alter.py' = $MigrationHeader + @'
    operations = [
        migrations.AlterField(model_name="box", name="label", field=models.CharField(max_length=20, null=True)),
        migrations.RemoveField(model_name="box", name="old"),
        migrations.AddField(model_name="box", name="code", field=models.CharField(default="x", max_length=5)),
    ]
'@
    } | Out-Null
    $script:FakePrBodies[6] = "<!-- PRs with migrations: state `"Migration path: ordinary`" or `"Migration path: exceptional`" -->`nMigration path: ordinary"
    Add-TestPullRequest -Number 6 -Branch 'feat/backfill' -Title 'feat: backfill accounts' -Files @{
        'backend/apps/accounts/migrations/0002_backfill.py' = $MigrationHeader + @'
    operations = [
        migrations.RunPython(migrations.RunPython.noop, migrations.RunPython.noop),
    ]
'@
    } | Out-Null
    $report = Invoke-Preview $Base
    Assert-Contains $report "accounts`n- 0002_backfill : ^a revoir (RunPython)" 'RunPython: to review'
    Assert-Contains $report '- 0003_alter : ^a revoir (AlterField, RemoveField, AddField NOT NULL sans db_default)' 'Altering: to review with reasons'
    Assert-True ($report.IndexOf('accounts') -lt $report.IndexOf("cultures`n")) 'Migrations are grouped by app in order.'
    Assert-True ($report.IndexOf('0002_actual_name') -lt $report.IndexOf('0003_alter')) 'Migrations are in number order.'
    Assert-NotContains $report 'exceptionnelle selon la PR #6' 'Template comment must not mark a PR exceptional'
    Assert-Contains $report '-Migration Apply' 'Ordinary to-review migrations keep the broker flow'

    # --- 6. Migration listed as exceptional in the documentation ---
    Add-TestPullRequest -Number 7 -Branch 'feat/namespace' -Title 'feat: namespaces' -Files @{
        'backend/apps/taxonomy/migrations/0003_namespace.py' = $MigrationHeader + @'
    operations = [
        migrations.CreateModel(name="Namespace", fields=[("id", models.BigAutoField(primary_key=True))]),
    ]
'@
    } | Out-Null
    $report = Invoke-Preview $Base
    Assert-Contains $report '- 0003_namespace : ^a revoir (exceptionnelle selon la documentation)' 'Documented exceptional: to review'
    Assert-Contains $report 'Migration exceptionnelle : migrateur d^edi^e' 'Documented exceptional: dedicated migrator'
    Assert-NotContains $report '-UseVerifiedGitHubCi -Migration' 'Documented exceptional: no broker command'

    # --- 7. Broker file ---
    Add-TestPullRequest -Number 8 -Branch 'fix/broker' -Title 'fix(deploy): harden the broker' -Files @{ 'deploy/scripts/migration_broker.py' = "# broker v2`n" } | Out-Null
    $report = Invoke-Preview $Base
    Assert-Contains $report 'Broker de migration : ^a r^einstaller par root avant la migration (deploy/scripts/migration_broker.py).' 'Broker: reinstall needed'
    $reinstall = $report.IndexOf((ConvertTo-ReleasePreviewText 'Root sur la VM : r^einstaller le broker de migration'))
    $migrate = $report.IndexOf('Migration exceptionnelle')
    Assert-True ($reinstall -gt $report.IndexOf('-PreflightOnly') -and $reinstall -lt $migrate) "Broker: reinstall comes before the migration.`n$report"

    # --- 8. Reverted PR, Dependabot, squash, CSS only, unclear files ---
    $pr10 = Add-TestPullRequest -Number 10 -Branch 'feat/popup' -Title 'feat(ui): add a popup' -Files @{ 'frontend/src/Popup.tsx' = "export const Popup = 1;`n" }
    Invoke-TestGit switch -q -c 'revert/popup' | Out-Null
    Invoke-TestGit revert --no-edit -m 1 $pr10 | Out-Null
    Invoke-TestGit switch -q main | Out-Null
    Invoke-TestGit merge -q --no-ff -m 'Merge pull request #11 from fixture-owner/revert/popup' -m 'revert(ui): add a popup' 'revert/popup' | Out-Null
    Invoke-TestGit push -q origin main | Out-Null
    Add-TestPullRequest -Number 12 -Branch 'dependabot/npm_and_yarn/vite-9' -Title 'build(deps): bump vite' -Files @{ 'frontend/package.json' = "{}`n" } | Out-Null
    $script:FakePrBodies[13] = 'Migration path: exceptional'
    Add-TestPullRequest -Number 13 -Branch 'fix/squash' -Title 'fix(exports): squash change' -Squash -Files @{
        'backend/apps/exports/migrations/0002_squash.py' = $MigrationHeader + @'
    operations = [
        migrations.CreateModel(name="Export", fields=[("id", models.BigAutoField(primary_key=True))]),
    ]
'@
    } | Out-Null
    Add-TestPullRequest -Number 14 -Branch 'refactor/css' -Title 'refactor(ui): move styles' -Files @{ 'frontend/src/Banner.module.css' = ".a { color: red; }`n" } | Out-Null
    Add-TestPullRequest -Number 15 -Branch 'chore/root' -Title 'chore: root file' -Files @{ 'Makefile' = "all:`n" } | Out-Null
    Add-TestPullRequest -Number 16 -Branch 'revert/deployed' -Title 'revert: restore the old value' -Files @{ 'backend/apps/cultures/services.py' = "VALUE = 1`n" } | Out-Null
    $report = Invoke-Preview $Base
    Assert-Contains $report "Annul^ees dans la plage`n- add a popup (#10), annul^ee par #11" 'Revert: pair listed once'
    Assert-NotContains $report 'popup (#11)' 'Revert: the revert PR is not listed separately'
    Assert-Contains $report 'Dependabot : 1 PR (#12)' 'Dependabot: apart'
    Assert-NotContains $report 'bump vite' 'Dependabot: not in the groups'
    Assert-Contains $report '- squash change (#13)' 'Squash: PR number from the subject'
    Assert-Contains $report "exports`n- 0002_squash : ^a revoir (exceptionnelle selon la PR #13)" 'PR-declared exceptional: to review'
    Assert-Contains $report '- move styles (#14) : CSS seul' 'CSS only: to check'
    Assert-Contains $report '- root file (#15) : fichiers non class^es : Makefile' 'Unclear file: to check'
    Assert-Contains $report '(#16) : annulation, cible ^a v^erifier' 'Revert without a parsable target: to check'
    Assert-NotContains $report 'Test Author' 'No author name'
    Assert-NotContains $report 'fixture-owner' 'No branch owner'
    Assert-NotContains $report $TempRoot 'No local path'

    # --- 9. Large ranges are capped per group ---
    $script:ReleasePreviewGroupLimit = 1
    $report = Invoke-Preview $Base
    $script:ReleasePreviewGroupLimit = 40
    Assert-Contains $report "Non visible`n- tighten a service (#2)`n- et " 'Large range: group capped with a count'

    # --- 10. Red and running CI ---
    $script:FakeCiConclusion = 'failure'
    $report = Invoke-Preview $Base
    Assert-Contains $report ': rouge (failure)' 'Red CI: shown'
    Assert-Contains $report '1. Attendre ci-ok vert' 'Red CI: wait first'
    $script:FakeCiConclusion = $null
    $script:FakeCiStatus = 'in_progress'
    $report = Invoke-Preview $Base
    Assert-Contains $report ': en cours' 'Running CI: shown'
    $script:FakeCiStatus = 'completed'
    $script:FakeCiConclusion = 'success'

    # --- 11. No network: fetch fails, local origin/main is used ---
    Invoke-TestGit remote set-url origin (Join-Path $TempRoot 'missing.git') | Out-Null
    $report = Invoke-Preview $Base
    Invoke-TestGit remote set-url origin $OriginPath | Out-Null
    Assert-Contains $report 'git fetch impossible' 'No network: warning'
    Assert-Contains $report 'Migrations (' 'No network: still a result'

    # --- 12. Set-DeployedCommit and the saved starting point ---
    Set-DeployedCommit $pr1.Substring(0, 10) | Out-Null
    Assert-True ((Test-Path -LiteralPath $StateFile) -and ([IO.File]::ReadAllText($StateFile).Trim() -eq $pr1)) 'Set-DeployedCommit saves the full SHA.'
    Assert-True (-not $StateFile.StartsWith($WorkPath)) 'The state file is outside the repository.'
    $report = Invoke-Preview
    Assert-Contains $report "Point de d^epart : $($pr1.Substring(0, 8)) (commit enregistr^e localement" 'Saved start: used by default'
    Assert-NotContains $report 'add a banner (#1)' 'Saved start: earlier PRs excluded'
    $head = Get-TestHead
    Set-DeployedCommit $head | Out-Null
    Assert-Contains (Invoke-Preview) 'Rien de nouveau' 'Saved start at origin/main: no change'

    # --- 13. The broker file lists match the deployment guide ---
    $guide = [IO.File]::ReadAllText((Join-Path $RealRoot 'docs/operations/deployment-operations.md'))
    foreach ($path in @($script:ReleasePreviewMigrationBrokerFiles) + @($script:ReleasePreviewBackupBrokerFiles)) {
        Assert-True ($guide.Contains("``$path``")) "Deployment guide must list $path."
    }
} finally {
    $script:ReleasePreviewRoot = $RealRoot
    Remove-Item -LiteralPath $TempRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host 'release_preview tests passed.'
