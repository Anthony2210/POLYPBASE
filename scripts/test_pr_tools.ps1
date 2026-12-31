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

    # --- Show-PrStatus simulated scenarios and strict read-only verification ---
    $eAcute = [char]0x00E9
    $eCircumflex = [char]0x00EA
    $aGrave = [char]0x00E0

    function New-StatusRunNode {
        param([long]$DatabaseId, [string]$Name, [string]$Status, $Conclusion, [bool]$IsRequired = $false)
        [pscustomobject]@{
            __typename = 'CheckRun'
            name = $Name; status = $Status; conclusion = $Conclusion
            databaseId = $DatabaseId; isRequired = $IsRequired
            checkSuite = [pscustomobject]@{ app = [pscustomobject]@{ slug = 'github-actions' } }
        }
    }

    function New-StatusPrCheckPage {
        param([string]$Sha, [object[]]$Suites)
        $commit = [pscustomobject]@{
            oid = $Sha
            checkSuites = [pscustomobject]@{ nodes = $Suites }
            statusCheckRollup = [pscustomobject]@{ contexts = [pscustomobject]@{ nodes = @() } }
        }
        $page = [pscustomobject]@{
            data = [pscustomobject]@{
                repository = [pscustomobject]@{
                    pullRequest = [pscustomobject]@{
                        state = 'OPEN'; baseRefName = 'main'; headRefOid = $Sha
                        commits = [pscustomobject]@{ nodes = @([pscustomobject]@{ commit = $commit }) }
                    }
                }
            }
        }
        ConvertTo-Json @($page) -Depth 25
    }

    function New-StatusPrNode {
        param(
            [int]$Number,
            [string]$Title,
            [bool]$IsDraft,
            [string]$Mergeable,
            [string]$HeadRefName,
            [string]$HeadRefOid,
            [string]$CommittedDate,
            [string]$Body = '',
            [string]$AuthorLogin = 'reviewer',
            [string]$AuthorType = 'User',
            [string]$BaseRefName = 'main'
        )
        [pscustomobject]@{
            number = $Number
            title = $Title
            isDraft = $IsDraft
            mergeable = $Mergeable
            baseRefName = $BaseRefName
            headRefName = $HeadRefName
            headRefOid = $HeadRefOid
            isCrossRepository = $false
            body = $Body
            author = [pscustomobject]@{ __typename = $AuthorType; login = $AuthorLogin }
            commits = [pscustomobject]@{
                nodes = @([pscustomobject]@{
                    commit = [pscustomobject]@{ oid = $HeadRefOid; committedDate = $CommittedDate }
                })
            }
        }
    }

    function New-StatusSnapshotJson {
        param([string]$MainOid, [object[]]$MainSuites, [object[]]$PrNodes)
        $page = [pscustomobject]@{
            data = [pscustomobject]@{
                repository = [pscustomobject]@{
                    ref = [pscustomobject]@{
                        target = [pscustomobject]@{
                            oid = $MainOid
                            checkSuites = [pscustomobject]@{ nodes = $MainSuites }
                            statusCheckRollup = [pscustomobject]@{ contexts = [pscustomobject]@{ nodes = @() } }
                        }
                    }
                    pullRequests = [pscustomobject]@{
                        pageInfo = [pscustomobject]@{ hasNextPage = $false; endCursor = $null }
                        nodes = $PrNodes
                    }
                }
            }
        }
        ConvertTo-Json @($page) -Depth 25
    }

    function Assert-ReadOnlyCalls {
        param([object[]]$Calls)
        Assert-True ($Calls.Count -gt 0) 'Expected recorded Invoke-PrTool calls.'
        $allowedGitSubcommands = @('rev-parse', 'remote', 'fetch', 'worktree', 'for-each-ref', 'status', 'rev-list')
        foreach ($call in $Calls) {
            $tool = $call.Tool
            $argsList = @($call.Arguments)
            if ($tool -eq 'git') {
                $i = 0
                while ($i -lt $argsList.Count -and ($argsList[$i] -eq '-C' -or $argsList[$i] -eq '-c')) {
                    $i += 2
                }
                Assert-True ($i -lt $argsList.Count) "Missing git subcommand: $($argsList -join ' ')"
                $sub = $argsList[$i]
                Assert-True ($sub -in $allowedGitSubcommands) "Write or disallowed git command invoked: git $($argsList -join ' ')"
                if ($sub -eq 'fetch') {
                    Assert-True (-not ($argsList -contains '--prune') -and -not ($argsList -contains '-p')) "git fetch must never prune: $($argsList -join ' ')"
                }
                if ($sub -eq 'remote') {
                    Assert-True (($i + 1) -lt $argsList.Count -and $argsList[$i + 1] -eq 'get-url') "Only git remote get-url is allowed: $($argsList -join ' ')"
                }
                if ($sub -eq 'worktree') {
                    Assert-True (($i + 1) -lt $argsList.Count -and $argsList[$i + 1] -eq 'list') "Only git worktree list is allowed: $($argsList -join ' ')"
                }
            } elseif ($tool -eq 'gh') {
                $joined = $argsList -join ' '
                $isRepoView = $joined.StartsWith('repo view ')
                $isGraphql = $joined.StartsWith('api graphql ')
                Assert-True ($isRepoView -or $isGraphql) "Write or disallowed gh command invoked: gh $joined"
                if ($isGraphql) {
                    Assert-True ($joined -notmatch '(?i)\bmutation\b') "GraphQL mutation is forbidden: $joined"
                }
            } else {
                throw "Disallowed tool invoked by Show-PrStatus: $tool"
            }
        }
    }

    $mainRoot = Join-Path $fakeHome 'POLYPBASE'
    $wtBase = Join-Path $fakeHome 'worktrees/POLYPBASE'
    $wtClean = Join-Path $wtBase 'clean-pr/POLYPBASE'
    $wtDirty = Join-Path $wtBase 'dirty-wt/POLYPBASE'
    $wtUnpushed = Join-Path $wtBase 'unpushed-wt/POLYPBASE'
    $wtNoPr = Join-Path $wtBase 'no-pr-wt/POLYPBASE'
    $wtBroken = Join-Path $wtBase 'broken-wt/POLYPBASE'
    $wtPrunable = Join-Path $wtBase 'prunable-wt/POLYPBASE'
    foreach ($dir in @($mainRoot, $wtClean, $wtDirty, $wtUnpushed, $wtNoPr, $wtBroken)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }

    $mainSha = '1111111222222233333334444444555555566666'
    $shaGreen = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    $shaRed = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    $shaRunning = 'cccccccccccccccccccccccccccccccccccccccc'
    $shaCancelledGreen = 'dddddddddddddddddddddddddddddddddddddddd'
    $shaConflict = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
    $shaNone = 'ffffffffffffffffffffffffffffffffffffffff'
    $shaDepRed = '1212121212121212121212121212121212121212'
    $shaDepGreen = '3434343434343434343434343434343434343434'
    $shaUnknown = '5656565656565656565656565656565656565656'
    $shaUnpushedTip = '7878787878787878787878787878787878787878'

    $nowUtc = [DateTimeOffset]::UtcNow
    $date2h = $nowUtc.AddHours(-2).ToString('o')
    $date15m = $nowUtc.AddMinutes(-15).ToString('o')
    $date3d = $nowUtc.AddDays(-3).ToString('o')

    $script:RecordedCalls = [System.Collections.Generic.List[object]]::new()
    $script:CopiedText = $null
    $script:MockFetchError = $null
    $script:MockGhError = $null
    $script:MockSnapshotJson = $null
    $script:MockPrChecks = @{}
    $script:MockWorktreeList = @()
    $script:MockWorktreeStatus = @{}
    $script:MockOriginRefs = @("refs/remotes/origin/main $mainSha")
    $script:MockRevListCounts = @{}

    function Set-PrClipboard {
        param([string]$Text)
        $script:CopiedText = $Text
    }

    function Invoke-PrTool {
        param([string]$Tool, [string]$Label, [string[]]$Arguments, [switch]$ShowOutput, [switch]$TestMatch)
        $script:RecordedCalls.Add([pscustomobject]@{ Tool = $Tool; Arguments = @($Arguments) })
        if ($Tool -eq 'git') {
            if ($Arguments -contains 'rev-parse' -and $Arguments -contains '--show-toplevel') {
                return $mainRoot
            }
            if ($Arguments -contains 'remote' -and $Arguments -contains 'get-url') {
                return 'https://github.com/fixture/REPO.git'
            }
            if ($Arguments -contains 'fetch') {
                if ($script:MockFetchError) { throw $script:MockFetchError }
                return ''
            }
            if ($Arguments -contains 'rev-parse' -and $Arguments -contains 'refs/remotes/origin/main') {
                return $mainSha
            }
            if ($Arguments -contains 'worktree' -and $Arguments -contains 'list') {
                return $script:MockWorktreeList
            }
            if ($Arguments -contains 'for-each-ref') {
                return $script:MockOriginRefs
            }
            if ($Arguments -contains 'status') {
                $targetPath = $Arguments[1]
                if ($targetPath -eq $wtBroken) { throw 'Check worktree status failed (exit 128).' }
                if ($script:MockWorktreeStatus.ContainsKey($targetPath)) {
                    return $script:MockWorktreeStatus[$targetPath]
                }
                return @("# branch.oid $mainSha", '# branch.head main', '# branch.ab +0 -0')
            }
            if ($Arguments -contains 'rev-list') {
                $range = $Arguments[$Arguments.Count - 1]
                if ($script:MockRevListCounts.ContainsKey($range)) {
                    return $script:MockRevListCounts[$range]
                }
                return '0'
            }
            throw "Unexpected git command: $($Arguments -join ' ')"
        }
        $joined = $Arguments -join ' '
        if ($script:MockGhError) { throw $script:MockGhError }
        if ($joined.StartsWith('repo view')) { return ('{"nameWithOwner":"' + $Repository + '"}') }
        if ($joined.StartsWith('api graphql')) {
            if ($Arguments -contains 'refName=refs/heads/main') {
                return $script:MockSnapshotJson
            }
            $numArg = @($Arguments | Where-Object { $_ -match '^number=(\d+)$' } | Select-Object -First 1)
            if ($numArg.Count -gt 0 -and $numArg[0] -match '^number=(\d+)$') {
                $prNum = [int]$Matches[1]
                if ($script:MockPrChecks.ContainsKey($prNum)) {
                    return $script:MockPrChecks[$prNum]
                }
            }
        }
        throw "Unexpected command: $Tool $joined"
    }

    # Scenario 1: Full status with green, red, running, cancelled-then-green, conflict,
    # merge condition, none, unknown, Dependabot grouped at end, dirty/unpushed/no-PR/unreadable
    # worktrees, clean worktrees omitted, and -Copy without colors or local paths.
    $mainOkSuite = New-SuiteNode 9001 'COMPLETED' @(
        (New-StatusRunNode 9101 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
    )
    $prsScenario1 = @(
        (New-StatusPrNode 10 'feat: green pr ready to merge' $false 'MERGEABLE' 'feat/green' $shaGreen $date2h)
        (New-StatusPrNode 11 'fix: failing backend test suite' $true 'MERGEABLE' 'fix/red' $shaRed $date15m)
        (New-StatusPrNode 12 'feat: still running checks' $true 'MERGEABLE' 'feat/running' $shaRunning $date15m)
        (New-StatusPrNode 13 'fix: cancelled then green rerun' $false 'MERGEABLE' 'fix/cancelled-green' $shaCancelledGreen $date2h)
        (New-StatusPrNode 14 'feat: conflicting with dependency' $true 'CONFLICTING' 'feat/conflict' $shaConflict $date3d 'Summary. Do not merge before #10 because of migration order.')
        (New-StatusPrNode 15 'chore: no checks reported yet' $true 'MERGEABLE' 'chore/no-ci' $shaNone $date15m)
        (New-StatusPrNode 16 'chore: mergeable still unknown' $false 'UNKNOWN' 'chore/unknown' $shaUnknown $date2h)
        (New-StatusPrNode 20 'build: bump deps green' $false 'MERGEABLE' 'dependabot/green' $shaDepGreen $date3d '' 'dependabot' 'Bot')
        (New-StatusPrNode 21 'build: bump typescript failing' $false 'MERGEABLE' 'dependabot/red' $shaDepRed $date2h '' 'dependabot' 'Bot')
    )
    $script:MockSnapshotJson = New-StatusSnapshotJson $mainSha @($mainOkSuite) $prsScenario1

    $script:MockPrChecks = @{
        10 = New-StatusPrCheckPage $shaGreen @(
            (New-SuiteNode 1001 'COMPLETED' @(
                (New-StatusRunNode 101 'Frontend checks' 'COMPLETED' 'SUCCESS' $false)
                (New-StatusRunNode 102 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
            ))
        )
        11 = New-StatusPrCheckPage $shaRed @(
            (New-SuiteNode 1101 'COMPLETED' @(
                (New-StatusRunNode 111 'Backend checks' 'COMPLETED' 'FAILURE' $false)
                (New-StatusRunNode 112 'Audit catalogue guard' 'COMPLETED' 'FAILURE' $false)
                (New-StatusRunNode 113 'Frontend checks' 'COMPLETED' 'SKIPPED' $false)
                (New-StatusRunNode 114 'ci-ok' 'COMPLETED' 'FAILURE' $true)
            ))
        )
        12 = New-StatusPrCheckPage $shaRunning @(
            (New-SuiteNode 1201 'COMPLETED' @(
                (New-StatusRunNode 121 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
            ))
            (New-SuiteNode 1202 'IN_PROGRESS' @(
                (New-StatusRunNode 122 'Frontend checks' 'IN_PROGRESS' $null $false)
            ))
        )
        13 = New-StatusPrCheckPage $shaCancelledGreen @(
            (New-SuiteNode 1301 'COMPLETED' @(
                (New-StatusRunNode 131 'Frontend checks' 'COMPLETED' 'CANCELLED' $false)
                (New-StatusRunNode 132 'ci-ok' 'COMPLETED' 'CANCELLED' $true)
            ))
            (New-SuiteNode 1302 'COMPLETED' @(
                (New-StatusRunNode 133 'Frontend checks' 'COMPLETED' 'SUCCESS' $false)
                (New-StatusRunNode 134 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
            ))
        )
        14 = New-StatusPrCheckPage $shaConflict @(
            (New-SuiteNode 1401 'COMPLETED' @(
                (New-StatusRunNode 141 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
            ))
        )
        15 = New-StatusPrCheckPage $shaNone @()
        16 = New-StatusPrCheckPage $shaUnknown @(
            (New-SuiteNode 1601 'COMPLETED' @(
                (New-StatusRunNode 161 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
            ))
        )
        20 = New-StatusPrCheckPage $shaDepGreen @(
            (New-SuiteNode 2001 'COMPLETED' @(
                (New-StatusRunNode 201 'ci-ok' 'COMPLETED' 'SUCCESS' $true)
            ))
        )
        21 = New-StatusPrCheckPage $shaDepRed @(
            (New-SuiteNode 2101 'COMPLETED' @(
                (New-StatusRunNode 211 'Frontend checks' 'COMPLETED' 'FAILURE' $false)
                (New-StatusRunNode 212 'ci-ok' 'COMPLETED' 'FAILURE' $true)
            ))
        )
    }

    $script:MockWorktreeList = @(
        "worktree $mainRoot"
        "HEAD $mainSha"
        'branch refs/heads/main'
        ''
        "worktree $wtClean"
        "HEAD $shaGreen"
        'branch refs/heads/feat/green'
        ''
        "worktree $wtDirty"
        "HEAD $shaRed"
        'branch refs/heads/fix/red'
        ''
        "worktree $wtUnpushed"
        "HEAD $shaUnpushedTip"
        'branch refs/heads/feat/running'
        ''
        "worktree $wtNoPr"
        "HEAD $mainSha"
        'branch refs/heads/chore/no-pr-yet'
        ''
        "worktree $wtBroken"
        "HEAD $mainSha"
        'branch refs/heads/fix/broken-wt'
        ''
        "worktree $wtPrunable"
        "HEAD $mainSha"
        'branch refs/heads/fix/prunable-wt'
        'prunable gitdir file points to non-existent location'
    )
    $script:MockWorktreeStatus = @{
        $mainRoot = @("# branch.oid $mainSha", '# branch.head main', '# branch.ab +0 -0')
        $wtClean = @("# branch.oid $shaGreen", '# branch.head feat/green', '# branch.ab +0 -0')
        $wtDirty = @(
            "# branch.oid $shaRed"
            '# branch.head fix/red'
            '# branch.ab +0 -0'
            '1 .M N... 100644 100644 100644 000000 000000 secret_file_never_shown.py'
            '? private_untracked_file.txt'
        )
        $wtUnpushed = @("# branch.oid $shaUnpushedTip", '# branch.head feat/running')
        $wtNoPr = @("# branch.oid $mainSha", '# branch.head chore/no-pr-yet')
    }
    $script:MockRevListCounts = @{
        "$mainSha..$shaUnpushedTip" = '3'
    }

    $script:RecordedCalls.Clear()
    $script:CopiedText = $null
    $records = @(Show-PrStatus -Copy 6>&1)
    Assert-ReadOnlyCalls @($script:RecordedCalls)

    $lines = @($records | ForEach-Object { [string]$_ })
    $joinedOutput = $lines -join "`n"

    # Header shows short SHA of main and green CI.
    Assert-True ($lines[0] -eq 'main 1111111 | CI vert') "Unexpected header: $($lines[0])"

    # Red PR lists specific failed jobs (not just ci-ok).
    $redLine = @($lines | Where-Object { $_ -match '^\s+#11 ' })[0]
    Assert-True ($redLine -match 'brouillon \| CI rouge \(Audit catalogue guard, Backend checks\)') "Unexpected red PR line: $redLine"

    # Cancelled then green is green, not red.
    $cancelledGreenLine = @($lines | Where-Object { $_ -match '^\s+#13 ' })[0]
    Assert-True ($cancelledGreenLine -match "pr${eCircumflex}te \| CI vert") "Cancelled then green must be green: $cancelledGreenLine"

    # Conflict + merge condition appear on PR #14.
    $conflictLine = @($lines | Where-Object { $_ -match '^\s+#14 ' })[0]
    Assert-True ($conflictLine -match 'conflit' -and $conflictLine -match 'ne pas fusionner avant #10') "Missing conflict or merge condition: $conflictLine"

    # Running PR is running, none PR is aucun, unknown mergeable is inconnu and NEVER green.
    $runningLine = @($lines | Where-Object { $_ -match '^\s+#12 ' })[0]
    Assert-True ($runningLine -match 'CI en cours') "Expected running CI: $runningLine"
    $noneLine = @($lines | Where-Object { $_ -match '^\s+#15 ' })[0]
    Assert-True ($noneLine -match 'CI aucun') "Expected CI aucun: $noneLine"
    $unknownRecord = @($records | Where-Object { ([string]$_) -match '^\s+#16 ' })[0]
    Assert-True (([string]$unknownRecord) -match 'conflit inconnu') "Expected conflit inconnu: $unknownRecord"
    Assert-True ($unknownRecord.MessageData.ForegroundColor -ne 'Green') 'Unknown conflict must never be colored Green.'

    # Verify ordering: red/conflict (#11, #14) before running (#12), before unknown/none (#15, #16),
    # before green (#10, #13), then Dependabot grouped at the end (#21 red before #20 green).
    $idx11 = [Array]::IndexOf($lines, $redLine)
    $idx14 = [Array]::IndexOf($lines, $conflictLine)
    $idx12 = [Array]::IndexOf($lines, $runningLine)
    $idx15 = [Array]::IndexOf($lines, $noneLine)
    $idx10 = [Array]::IndexOf($lines, (@($lines | Where-Object { $_ -match '^\s+#10 ' })[0]))
    $idx13 = [Array]::IndexOf($lines, $cancelledGreenLine)
    $idxDepHeader = [Array]::IndexOf($lines, (@($lines | Where-Object { $_ -match '^Dependabot \(2\)' })[0]))
    $idx21 = [Array]::IndexOf($lines, (@($lines | Where-Object { $_ -match '^\s+#21 ' })[0]))
    $idx20 = [Array]::IndexOf($lines, (@($lines | Where-Object { $_ -match '^\s+#20 ' })[0]))
    Assert-True ($idx11 -lt $idx14 -and $idx14 -lt $idx12 -and $idx12 -lt $idx15 -and $idx15 -lt $idx10 -and $idx10 -lt $idx13) "Unexpected regular PR order: $idx11,$idx14,$idx12,$idx15,$idx10,$idx13"
    Assert-True ($idx13 -lt $idxDepHeader -and $idxDepHeader -lt $idx21 -and $idx21 -lt $idx20) "Unexpected Dependabot order: $idx13,$idxDepHeader,$idx21,$idx20"

    # Worktrees: dirty (2 files), unpushed (3 commits), no PR, broken & prunable unreadable;
    # clean main and clean feat/green are NOT listed; filenames and local paths NEVER appear.
    Assert-True ($joinedOutput -match "Worktrees locaux ${aGrave} traiter \(5\)") "Expected 5 worktrees needing attention: $joinedOutput"
    Assert-True ($joinedOutput -match "fix/red \| 2 fichiers non commit${eAcute}s") 'Missing dirty worktree count.'
    Assert-True ($joinedOutput -match "feat/running \| 3 commits non pouss${eAcute}s") 'Missing unpushed commits count.'
    Assert-True ($joinedOutput -match 'chore/no-pr-yet \| sans PR') 'Missing branch without PR.'
    Assert-True ($joinedOutput -match 'fix/broken-wt \| worktree illisible') 'Missing broken worktree.'
    Assert-True ($joinedOutput -match 'fix/prunable-wt \| worktree illisible') 'Missing prunable worktree.'
    Assert-True ($joinedOutput -notmatch '  main \|') 'Clean main worktree must not be listed.'
    Assert-True ($joinedOutput -notmatch '  feat/green \|') 'Clean PR worktree must not be listed.'
    Assert-True ($joinedOutput -notmatch 'secret_file_never_shown|private_untracked_file') 'Worktree filenames must never appear.'
    Assert-True ($joinedOutput -notmatch [regex]::Escape($fakeHome)) 'Local paths must never appear on screen.'

    # -Copy puts plain text in clipboard without ANSI codes, local paths, or confirmation line.
    Assert-True ($null -ne $script:CopiedText -and $script:CopiedText.Length -gt 0) '-Copy must populate clipboard.'
    Assert-True ($script:CopiedText -notmatch ([char]27 + '\[')) 'Clipboard text must not contain ANSI escape codes.'
    Assert-True ($script:CopiedText -notmatch [regex]::Escape($fakeHome)) 'Clipboard text must not contain local paths.'
    Assert-True ($script:CopiedText -notmatch "Copi${eAcute} dans le presse-papiers") 'Clipboard text must not include the confirmation message.'
    Assert-True ($script:CopiedText -match 'main 1111111 \| CI vert') 'Clipboard text must include header.'

    # Scenario 2: Network error (fetch fails + GitHub unreachable): clear message, main CI inconnu
    # (never green), and local worktrees are still shown without false "sans PR".
    $script:MockFetchError = 'Fetch origin failed (exit 128).'
    $script:MockGhError = 'Resolve origin repository failed (exit 1). error connecting to api.github.com'
    $script:RecordedCalls.Clear()
    $netRecords = @(Show-PrStatus 6>&1)
    Assert-ReadOnlyCalls @($script:RecordedCalls)

    $netLines = @($netRecords | ForEach-Object { [string]$_ })
    $netText = $netLines -join "`n"
    Assert-True ($netLines[0] -eq 'main 1111111 | CI inconnu') "Expected main CI inconnu on network error: $($netLines[0])"
    Assert-True ($netRecords[0].MessageData.ForegroundColor -ne 'Green') 'Unknown main CI must never be green.'
    Assert-True ($netText -match "git fetch a ${eAcute}chou${eAcute}") 'Missing fetch failure warning.'
    Assert-True ($netText -match 'GitHub injoignable') 'Missing GitHub unreachable message.'
    Assert-True ($netText -match 'PR ouvertes : inconnu') 'Missing PR ouvertes inconnu line.'
    Assert-True ($netText -match "fix/red \| 2 fichiers non commit${eAcute}s") 'Local dirty worktree must still be shown when offline.'
    Assert-True ($netText -match "feat/running \| 3 commits non pouss${eAcute}s") 'Local unpushed worktree must still be shown when offline.'
    Assert-True ($netText -notmatch 'chore/no-pr-yet \| sans PR') 'Must not falsely claim sans PR when GitHub is unavailable.'

    # Scenario 3: gh signed out: clear auth message, rest still shown.
    $script:MockFetchError = $null
    $script:MockGhError = 'Resolve origin repository failed (exit 1). To get started with GitHub CLI, please run: gh auth login'
    $script:RecordedCalls.Clear()
    $authRecords = @(Show-PrStatus 6>&1)
    Assert-ReadOnlyCalls @($script:RecordedCalls)
    $authText = (@($authRecords | ForEach-Object { [string]$_ }) -join "`n")
    Assert-True ($authText -match "gh non connect${eAcute}") "Missing gh signed-out message: $authText"
    Assert-True ($authText -match 'main 1111111 \| CI inconnu') 'Main CI must be inconnu when gh is signed out.'
    Assert-True ($authText -match 'fix/broken-wt \| worktree illisible') 'Worktrees must still be shown when gh is signed out.'
} finally {
    if ($null -ne $oldUserProfile) { $env:USERPROFILE = $oldUserProfile } else { Remove-Item env:USERPROFILE -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $fakeHome -Recurse -Force
}

Write-Host 'PR_TOOLS_TESTS_OK'
# pwsh -command propagates $LASTEXITCODE of the last native call (the fake gh),
# so exit explicitly once every assertion has passed.
exit 0
