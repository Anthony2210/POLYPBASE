# Exercise Wait-PrChecks with a mocked gh, and the real Invoke-PrTool error path.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'pr_tools.ps1')

function Assert-True {

    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

$HeadSha = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0'
$Repository = 'fixture/REPO'
$OnWindows = [IO.Path]::DirectorySeparatorChar -eq '\'

# The real Invoke-PrTool must surface gh's own error text when gh fails.
$fakeDir = Join-Path ([IO.Path]::GetTempPath()) ('pr-tools-test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fakeDir | Out-Null
if ($OnWindows) {
    $fakeGh = Join-Path $fakeDir 'gh.cmd'
    [IO.File]::WriteAllLines($fakeGh, @(
        '@echo off',
        'echo gh-error: required status check ci-ok is not passing 1>&2',
        'exit 1'
    ))
} else {
    $fakeGh = Join-Path $fakeDir 'gh'
    [IO.File]::WriteAllLines($fakeGh, @(
        '#!/bin/sh',
        'echo "gh-error: required status check ci-ok is not passing" >&2',
        'exit 1'
    ))
    & chmod +x $fakeGh
}
$oldPath = $env:PATH
$env:PATH = $fakeDir
try {
    $failure = $null
    try {
        Invoke-PrTool gh 'Merge PR #7' @(
            'pr', 'merge', '7', '--repo', $Repository, '--merge', '--match-head-commit', $HeadSha
        ) | Out-Null
    } catch {
        $failure = $_.Exception.Message
    }
    Assert-True ($null -ne $failure) 'A failing gh command must throw.'
    Assert-True ($failure -match [regex]::Escape('Merge PR #7 failed (exit 1).')) "Missing label and exit code: $failure"
    Assert-True ($failure -match 'gh-error: required status check ci-ok is not passing') "gh's own error text is missing: $failure"
} finally {
    $env:PATH = $oldPath
    Remove-Item -LiteralPath $fakeDir -Recurse -Force
}

# Mocked gh boundary: Wait-PrChecks scenarios. The rollup keeps reporting the old
# green ci-ok, exactly what GitHub can show while a newer run is still running.
function New-RunNode {

    param([long]$DatabaseId, [string]$Name, [string]$Status, $Conclusion)
    [pscustomobject]@{
        __typename = 'CheckRun'
        name = $Name; status = $Status; conclusion = $Conclusion
        databaseId = $DatabaseId; isRequired = $true
        checkSuite = [pscustomobject]@{ app = [pscustomobject]@{ slug = 'github-actions' } }
    }
}

function New-SuiteNode {

    param([long]$DatabaseId, [string]$Status, [object[]]$Runs)
    [pscustomobject]@{
        databaseId = $DatabaseId; status = $Status
        app = [pscustomobject]@{ slug = 'github-actions' }
        checkRuns = [pscustomobject]@{ nodes = $Runs }
    }
}

function New-CheckPage {

    param([object[]]$Suites)
    $staleRollup = @([pscustomobject]@{
        __typename = 'CheckRun'; name = 'ci-ok'; status = 'COMPLETED'; conclusion = 'SUCCESS'
        databaseId = 100; isRequired = $true
        checkSuite = [pscustomobject]@{ app = [pscustomobject]@{ slug = 'github-actions' } }
    })
    $commit = [pscustomobject]@{
        oid = $HeadSha
        checkSuites = [pscustomobject]@{ nodes = $Suites }
        statusCheckRollup = [pscustomobject]@{ contexts = [pscustomobject]@{ nodes = $staleRollup } }
    }
    $page = [pscustomobject]@{
        data = [pscustomobject]@{
            repository = [pscustomobject]@{
                pullRequest = [pscustomobject]@{
                    state = 'OPEN'; baseRefName = 'main'; headRefOid = $HeadSha
                    commits = [pscustomobject]@{ nodes = @([pscustomobject]@{ commit = $commit }) }
                }
            }
        }
    }
    ConvertTo-Json @($page) -Depth 25
}

$script:GraphqlQueue = [System.Collections.Generic.List[object]]::new()
$script:GraphqlCalls = 0
$script:PrViewJson = ('{"state":"OPEN","headRefOid":"' + $HeadSha + '","baseRefName":"main","isDraft":false}')

function Invoke-PrTool {

    param([string]$Tool, [string]$Label, [string[]]$Arguments, [switch]$ShowOutput, [switch]$TestMatch)
    if ($Tool -eq 'git') {
        if ($Arguments -contains 'rev-parse' -and $Arguments -contains '--show-toplevel') {
            return (Join-Path $env:USERPROFILE 'POLYPBASE')
        }
        if ($Arguments -contains 'remote' -and $Arguments -contains 'get-url') {
            return 'https://github.com/fixture/REPO.git'
        }
        return ''
    }
    $joined = $Arguments -join ' '
    if ($joined.StartsWith('repo view')) { return ('{"nameWithOwner":"' + $Repository + '"}') }
    if ($joined.StartsWith('pr view')) { return $script:PrViewJson }
    if ($joined.StartsWith('api graphql')) {
        $script:GraphqlCalls++
        $response = $script:GraphqlQueue[0]
        if ($script:GraphqlQueue.Count -gt 1) { $script:GraphqlQueue.RemoveAt(0) }
        return $response
    }
    throw "Unexpected command: $Tool $joined"
}

$fakeHome = Join-Path ([IO.Path]::GetTempPath()) ('pr-tools-home-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fakeHome | Out-Null
$oldUserProfile = Get-Content env:USERPROFILE -ErrorAction SilentlyContinue
$env:USERPROFILE = $fakeHome
try {
    $oldSuite = New-SuiteNode 1000 'COMPLETED' @((New-RunNode 100 'ci-ok' 'COMPLETED' 'SUCCESS'))
    $inProgressSuite = New-SuiteNode 2000 'IN_PROGRESS' @((New-RunNode 200 'ci-ok' 'IN_PROGRESS' $null))
    $failedSuite = New-SuiteNode 2000 'COMPLETED' @((New-RunNode 200 'ci-ok' 'COMPLETED' 'FAILURE'))
    $successSuite = New-SuiteNode 2000 'COMPLETED' @((New-RunNode 200 'ci-ok' 'COMPLETED' 'SUCCESS'))
    $oldFailedSuite = New-SuiteNode 1000 'COMPLETED' @((New-RunNode 100 'ci-ok' 'COMPLETED' 'FAILURE'))

    # An old success with a newer run in progress must wait, then pass on the newest success.
    $script:GraphqlQueue = [System.Collections.Generic.List[object]]::new()
    $script:GraphqlQueue.AddRange(@(
        (New-CheckPage @($oldSuite, $inProgressSuite))
        (New-CheckPage @($oldSuite, $inProgressSuite))
        (New-CheckPage @($oldSuite, $successSuite))
    ))
    $script:GraphqlCalls = 0
    $checked = Wait-PrChecks 7 -TimeoutSeconds 30 -PollSeconds 1
    Assert-True ($checked -ceq $HeadSha) "Wait-PrChecks returned '$checked' instead of the head."
    Assert-True ($script:GraphqlCalls -eq 3) "Expected 3 polls while the newer run was in progress, got $script:GraphqlCalls."

    # A newer failure must fail even when the rollup still reports the old success.
    $script:GraphqlQueue = [System.Collections.Generic.List[object]]::new()
    $script:GraphqlQueue.Add((New-CheckPage @($oldSuite, $failedSuite)))
    $script:GraphqlCalls = 0
    $failure = $null
    try { Wait-PrChecks 7 -TimeoutSeconds 30 -PollSeconds 1 | Out-Null }
    catch { $failure = $_.Exception.Message }
    Assert-True ($null -ne $failure -and $failure -match 'required checks did not pass') "Expected a failure, got: $failure"
    Assert-True ($script:GraphqlCalls -eq 1) "A failed newest run must not keep polling, got $script:GraphqlCalls calls."

    # The newest success passes even after an older failure.
    $script:GraphqlQueue = [System.Collections.Generic.List[object]]::new()
    $script:GraphqlQueue.Add((New-CheckPage @($oldFailedSuite, $successSuite)))
    $script:GraphqlCalls = 0
    $checked = Wait-PrChecks 7 -TimeoutSeconds 30 -PollSeconds 1
    Assert-True ($checked -ceq $HeadSha) "The newest success must pass, got '$checked'."
    Assert-True ($script:GraphqlCalls -eq 1) "A passing newest run must not keep polling, got $script:GraphqlCalls calls."

    # A run that stays in progress must wait until the timeout instead of passing.
    $script:GraphqlQueue = [System.Collections.Generic.List[object]]::new()
    $script:GraphqlQueue.Add((New-CheckPage @($oldSuite, $inProgressSuite)))
    $script:GraphqlCalls = 0
    $failure = $null
    try { Wait-PrChecks 7 -TimeoutSeconds 1 -PollSeconds 1 | Out-Null }
    catch { $failure = $_.Exception.Message }
    Assert-True ($null -ne $failure -and $failure -match 'timed out waiting for required checks') "Expected a timeout, got: $failure"
} finally {
    if ($null -ne $oldUserProfile) { $env:USERPROFILE = $oldUserProfile } else { Remove-Item env:USERPROFILE -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $fakeHome -Recurse -Force
}

Write-Host 'PR_TOOLS_TESTS_OK'
# pwsh -command propagates $LASTEXITCODE of the last native call (the fake gh),
# so exit explicitly once every assertion has passed.
exit 0
