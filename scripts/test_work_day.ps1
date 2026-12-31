# Exercise Show-WorkDay with simulated GitHub responses and real error-path shims.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'work_day.ps1')

function Assert-True {
    param([bool]$Condition, [string]$Message)

    if (-not $Condition) { throw $Message }
}

function Assert-Equal {
    param($Actual, $Expected, [string]$Message)

    if ($Actual -cne $Expected) {
        throw "$Message`nExpected:`n$Expected`nActual:`n$Actual"
    }
}

$LabelMerged = "Fusionn$([char]0x00E9)"
$LabelInProgress = 'En cours'
$FooterHours = "Heures : $([char]0x00E0) compl$([char]0x00E9)ter"
$EmptyDayMsg = "Aucune activit$([char]0x00E9) GitHub enregistr$([char]0x00E9)e pour cette journ$([char]0x00E9)e."
$OnWindows = [IO.Path]::DirectorySeparatorChar -eq '\'

# --- 1. Real Invoke-WorkDayTool error handling via fake gh shims ---
function Test-FakeGhFailure {
    param([string]$StderrLine, [string]$ExpectedPattern, [string]$CaseLabel)

    $fakeDir = Join-Path ([IO.Path]::GetTempPath()) ('work-day-test-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $fakeDir | Out-Null
    if ($OnWindows) {
        $fakeGh = Join-Path $fakeDir 'gh.cmd'
        [IO.File]::WriteAllLines($fakeGh, @(
            '@echo off',
            "echo $StderrLine 1>&2",
            'exit 1'
        ))
    } else {
        $fakeGh = Join-Path $fakeDir 'gh'
        [IO.File]::WriteAllLines($fakeGh, @(
            '#!/bin/sh',
            "echo '$StderrLine' >&2",
            'exit 1'
        ))
        & chmod +x $fakeGh
    }
    $oldPath = $env:PATH
    $env:PATH = $fakeDir
    try {
        $failure = $null
        try {
            Invoke-WorkDayTool gh 'Read GitHub GraphQL' @('api', 'graphql') | Out-Null
        } catch {
            $failure = $_.Exception.Message
        }
        Assert-True ($null -ne $failure) "${CaseLabel}: a failing gh command must throw."
        Assert-True ($failure -match $ExpectedPattern) "${CaseLabel}: unexpected message '$failure'."
        Assert-True ($failure -notmatch [regex]::Escape($fakeDir)) "${CaseLabel}: error must not leak local paths."
    } finally {
        $env:PATH = $oldPath
        Remove-Item -LiteralPath $fakeDir -Recurse -Force
    }
}

Test-FakeGhFailure `
    -StderrLine 'Post https://api.github.com/graphql: dial tcp: lookup api.github.com: no such host' `
    -ExpectedPattern 'inaccessible' `
    -CaseLabel 'Real shim network error'

Test-FakeGhFailure `
    -StderrLine 'To get started with GitHub CLI, please run: gh auth login' `
    -ExpectedPattern 'gh auth login' `
    -CaseLabel 'Real shim signed-out error'

# --- 2. Simulated GitHub GraphQL boundary ---
function New-Author {
    param([string]$Login, [string]$TypeName = 'User')
    [pscustomobject]@{ __typename = $TypeName; login = $Login }
}

function New-MergedNode {
    param(
        [int]$Number,
        [string]$Title,
        [string]$MergedAt,
        [string]$UpdatedAt = $null,
        $Author = $null
    )
    if ([string]::IsNullOrWhiteSpace($UpdatedAt)) { $UpdatedAt = $MergedAt }
    if ($null -eq $Author) { $Author = New-Author 'JaneDoe' }
    [pscustomobject]@{
        number    = $Number
        title     = $Title
        mergedAt  = $MergedAt
        updatedAt = $UpdatedAt
        author    = $Author
    }
}

function New-OpenNode {
    param(
        [int]$Number,
        [string]$Title,
        [string]$UpdatedAt,
        [string[]]$CommitDates,
        $Author = $null,
        [bool]$HasPreviousPage = $false,
        [string]$StartCursor = $null
    )
    if ($null -eq $Author) { $Author = New-Author 'JaneDoe' }
    $commitNodes = @($CommitDates | ForEach-Object {
        [pscustomobject]@{ commit = [pscustomobject]@{ committedDate = $_; authoredDate = $_ } }
    })
    [pscustomobject]@{
        number    = $Number
        title     = $Title
        updatedAt = $UpdatedAt
        author    = $Author
        commits   = [pscustomobject]@{
            pageInfo = [pscustomobject]@{
                hasPreviousPage = $HasPreviousPage
                startCursor     = $StartCursor
            }
            nodes    = $commitNodes
        }
    }
}

function New-PrPageJson {
    param([object[]]$Nodes, [bool]$HasNextPage = $false, [string]$EndCursor = $null)

    $payload = [pscustomobject]@{
        data = [pscustomobject]@{
            repository = [pscustomobject]@{
                pullRequests = [pscustomobject]@{
                    pageInfo = [pscustomobject]@{
                        hasNextPage = $HasNextPage
                        endCursor   = $EndCursor
                    }
                    nodes    = @($Nodes)
                }
            }
        }
    }
    return (ConvertTo-Json $payload -Depth 15 -Compress)
}

function New-CommitPageJson {
    param([string[]]$CommitDates, [bool]$HasPreviousPage = $false, [string]$StartCursor = $null)

    $commitNodes = @($CommitDates | ForEach-Object {
        [pscustomobject]@{ commit = [pscustomobject]@{ committedDate = $_; authoredDate = $_ } }
    })
    $payload = [pscustomobject]@{
        data = [pscustomobject]@{
            repository = [pscustomobject]@{
                pullRequest = [pscustomobject]@{
                    commits = [pscustomobject]@{
                        pageInfo = [pscustomobject]@{
                            hasPreviousPage = $HasPreviousPage
                            startCursor     = $StartCursor
                        }
                        nodes    = $commitNodes
                    }
                }
            }
        }
    }
    return (ConvertTo-Json $payload -Depth 15 -Compress)
}

$script:FakeNowUtc = [DateTimeOffset]::Parse('2026-12-30T15:00:00Z')
$script:MergedPages = @{}
$script:OpenPages = @{}
$script:ExtraCommitPages = @{}
$script:ObservedCursors = [System.Collections.Generic.List[string]]::new()
$script:SimulatedGhError = $null
$script:ClipboardText = $null

function Get-WorkDayNowUtc {
    return $script:FakeNowUtc
}

function Set-WorkDayClipboard {
    param([string]$Text)
    $script:ClipboardText = $Text
}

function Reset-WorkDayFixture {
    $script:MergedPages = @{ '' = (New-PrPageJson @()) }
    $script:OpenPages = @{ '' = (New-PrPageJson @()) }
    $script:ExtraCommitPages = @{}
    $script:ObservedCursors = [System.Collections.Generic.List[string]]::new()
    $script:SimulatedGhError = $null
    $script:ClipboardText = $null
}

function Invoke-WorkDayTool {
    param([string]$Tool, [string]$Label, [string[]]$Arguments)

    # Assert every Git and GitHub call stays strictly read-only.
    if ($Tool -eq 'git') {
        $joined = $Arguments -join ' '
        Assert-True ($joined -match 'remote get-url origin$') "Unexpected non-read-only git call: $joined"
        return 'https://github.com/JaneDoe/POLYPBASE.git'
    }
    Assert-True ($Tool -eq 'gh') "Unexpected tool call: $Tool"
    Assert-True ($Arguments.Length -ge 2 -and $Arguments[0] -eq 'api' -and $Arguments[1] -eq 'graphql') (
        "Unexpected gh call: $($Arguments -join ' ')"
    )
    if ($null -ne $script:SimulatedGhError) {
        throw (Format-WorkDayGhError -ExitCode 1 -Stderr $script:SimulatedGhError -Stdout '')
    }

    $query = ''
    $endCursor = ''
    $beforeCursor = ''
    $prNumber = ''
    for ($i = 0; $i -lt $Arguments.Length; $i++) {
        if ($Arguments[$i] -in @('-f', '-F') -and ($i + 1) -lt $Arguments.Length) {
            $pair = $Arguments[$i + 1]
            if ($pair.StartsWith('query=')) { $query = $pair.Substring(6) }
            elseif ($pair.StartsWith('endCursor=')) { $endCursor = $pair.Substring(10) }
            elseif ($pair.StartsWith('beforeCursor=')) { $beforeCursor = $pair.Substring(13) }
            elseif ($pair.StartsWith('number=')) { $prNumber = $pair.Substring(7) }
        }
    }
    Assert-True ($query -notmatch '(?i)\bmutation\b') 'GraphQL call must be read-only.'

    if ($query -match 'states:\s*\[MERGED\]') {
        $script:ObservedCursors.Add("MERGED:$endCursor")
        if ($script:MergedPages.ContainsKey($endCursor)) { return $script:MergedPages[$endCursor] }
        return (New-PrPageJson @())
    }
    if ($query -match 'states:\s*\[OPEN\]') {
        $script:ObservedCursors.Add("OPEN:$endCursor")
        if ($script:OpenPages.ContainsKey($endCursor)) { return $script:OpenPages[$endCursor] }
        return (New-PrPageJson @())
    }
    if ($query -match 'pullRequest\(number:\s*\$number\)') {
        $key = "${prNumber}:${beforeCursor}"
        $script:ObservedCursors.Add("COMMITS:$key")
        if ($script:ExtraCommitPages.ContainsKey($key)) { return $script:ExtraCommitPages[$key] }
        return (New-CommitPageJson @())
    }
    throw "Unexpected GraphQL query: $query"
}

# --- Scenario A: Several groups, prefix stripping, Dependabot count, -Copy privacy ---
Reset-WorkDayFixture
$bot = New-Author 'dependabot' 'Bot'
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 105 'feat(boxes): show recent comment' '2026-12-30T14:00:00Z'),
    (New-MergedNode 104 'build: bump lodash' '2026-12-30T12:00:00Z' -Author $bot),
    (New-MergedNode 103 'docs: update status' '2026-12-30T10:30:00Z'),
    (New-MergedNode 102 'build(deps): bump ruff' '2026-12-30T09:00:00Z' -Author (New-Author 'app/dependabot' 'User')),
    (New-MergedNode 101 'feat(api)!: tighten payload check' '2026-12-30T08:00:00Z')
)
$script:OpenPages[''] = New-PrPageJson @(
    (New-OpenNode 202 'refactor(ui): simplify header' '2026-12-30T19:00:00Z' @('2026-12-30T18:30:00Z')),
    (New-OpenNode 201 'build: bump vite' '2026-12-30T17:00:00Z' @('2026-12-30T16:45:00Z') -Author $bot),
    (New-OpenNode 200 'fix(boxes): untouched draft commented today' '2026-12-30T16:00:00Z' @('2026-12-28T10:00:00Z'))
)

$out = Show-WorkDay -Date '2026-12-30' -Copy
$expected = @(
    'Travail du 2026-12-30',
    '',
    $LabelMerged,
    '- tighten payload check (#101)',
    '- update status (#103)',
    '- show recent comment (#105)',
    '- 2 PR Dependabot',
    '',
    $LabelInProgress,
    '- simplify header (#202)',
    '- 1 PR Dependabot',
    '',
    $FooterHours
) -join [Environment]::NewLine

Assert-Equal $out $expected 'Several-groups output mismatch.'
Assert-Equal $script:ClipboardText $expected '-Copy must copy the exact plain-text summary.'
Assert-True ($out -notmatch 'Mis en ligne') 'Unproved Mis en ligne group must be omitted.'
Assert-True ($out -notmatch 'JaneDoe') 'Output must not contain any person name or login.'
Assert-True ($out -notmatch 'POLYPBASE|\\|/') 'Output must not contain local paths.'

# --- Scenario B: Empty day ---
Reset-WorkDayFixture
$outEmpty = Show-WorkDay -Date '2026-12-25'
$expectedEmpty = @(
    'Travail du 2026-12-25',
    '',
    $EmptyDayMsg,
    '',
    $FooterHours
) -join [Environment]::NewLine
Assert-Equal $outEmpty $expectedEmpty 'Empty-day output mismatch.'

# --- Scenario C: Work at 1 a.m. (before 5 a.m. belongs to the day before) ---
Reset-WorkDayFixture
# 2026-12-31T00:00:00Z is 2026-12-31 01:00:00 Europe/Paris (winter UTC+1).
# 2026-12-31T03:59:59Z is 2026-12-31 04:59:59 Europe/Paris -> still 2026-12-30.
# 2026-12-31T04:00:00Z is 2026-12-31 05:00:00 Europe/Paris -> belongs to 2026-12-31.
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 303 'feat(boxes): merged at 05:00 Paris' '2026-12-31T04:00:00Z'),
    (New-MergedNode 302 'fix(boxes): merged at 04:59 Paris' '2026-12-31T03:59:59Z'),
    (New-MergedNode 301 'fix(boxes): merged at 01:00 Paris' '2026-12-31T00:00:00Z')
)
$script:OpenPages[''] = New-PrPageJson @(
    (New-OpenNode 304 'chore: commit at 01:30 Paris' '2026-12-31T00:30:00Z' @('2026-12-31T00:30:00Z'))
)

# Default "today" at 01:30 Paris on Dec 31 must resolve to 2026-12-30.
$script:FakeNowUtc = [DateTimeOffset]::Parse('2026-12-31T00:30:00Z')
$out1am = Show-WorkDay
Assert-True ($out1am -match '^Travail du 2026-12-30') "01:30 Paris must map today to 2026-12-30:`n$out1am"
Assert-True ($out1am -match 'merged at 01:00 Paris \(#301\)') '01:00 Paris merge must belong to Dec 30.'
Assert-True ($out1am -match 'merged at 04:59 Paris \(#302\)') '04:59 Paris merge must belong to Dec 30.'
Assert-True ($out1am -notmatch '#303') '05:00 Paris merge must NOT belong to Dec 30.'
Assert-True ($out1am -match 'commit at 01:30 Paris \(#304\)') '01:30 Paris commit must belong to Dec 30.'

$outNextDay = Show-WorkDay -Date '2026-12-31'
Assert-True ($outNextDay -match 'merged at 05:00 Paris \(#303\)') '05:00 Paris merge must belong to Dec 31.'
Assert-True ($outNextDay -notmatch '#301|#302|#304') 'Before-5am items must not repeat on Dec 31.'

# --- Scenario D: Midnight in winter (CET, UTC+1) and summer (CEST, UTC+2) ---
# Winter: 2026-12-30T23:00:00Z = 2026-12-31 00:00 Paris (midnight -> Dec 30).
#         2026-12-30T03:30:00Z = 2026-12-30 04:30 Paris (before 5am -> Dec 29, NOT Dec 30).
Reset-WorkDayFixture
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 402 'fix: winter Paris midnight' '2026-12-30T23:00:00Z'),
    (New-MergedNode 401 'fix: winter 04:30 Paris' '2026-12-30T03:30:00Z')
)
$outWinter = Show-WorkDay -Date '2026-12-30'
Assert-True ($outWinter -match 'winter Paris midnight \(#402\)') 'Winter midnight Paris (23:00Z) must belong to Dec 30.'
Assert-True ($outWinter -notmatch '#401') 'Winter 03:30Z (04:30 Paris) must belong to Dec 29, not Dec 30.'
$outWinterPrev = Show-WorkDay -Date '2026-12-29'
Assert-True ($outWinterPrev -match 'winter 04:30 Paris \(#401\)') 'Winter 03:30Z (04:30 Paris) must appear on Dec 29.'

# Summer: 2026-07-15T22:00:00Z = 2026-07-16 00:00 Paris (midnight -> Jul 15).
#         2026-07-15T03:30:00Z = 2026-07-15 05:30 Paris (after 5am -> Jul 15).
#         2026-07-16T03:00:00Z = 2026-07-16 05:00 Paris (after 5am -> Jul 16, NOT Jul 15).
#         2026-07-15T02:59:59Z = 2026-07-15 04:59:59 Paris (before 5am -> Jul 14, NOT Jul 15).
Reset-WorkDayFixture
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 414 'fix: summer next day 05:00 Paris' '2026-07-16T03:00:00Z'),
    (New-MergedNode 413 'fix: summer Paris midnight' '2026-07-15T22:00:00Z'),
    (New-MergedNode 412 'fix: summer 05:30 Paris' '2026-07-15T03:30:00Z'),
    (New-MergedNode 411 'fix: summer 04:59 Paris' '2026-07-15T02:59:59Z')
)
$outSummer = Show-WorkDay -Date '2026-07-15'
Assert-True ($outSummer -match 'summer Paris midnight \(#413\)') 'Summer midnight Paris (22:00Z) must belong to Jul 15.'
Assert-True ($outSummer -match 'summer 05:30 Paris \(#412\)') 'Summer 03:30Z (05:30 Paris) must belong to Jul 15.'
Assert-True ($outSummer -notmatch '#411') 'Summer 02:59:59Z (04:59:59 Paris) must belong to Jul 14.'
Assert-True ($outSummer -notmatch '#414') 'Summer 03:00Z (05:00 Paris) must belong to Jul 16.'

# --- Scenario E: PR merged the day after its last commit ---
Reset-WorkDayFixture
# PR #501 was committed on 2026-12-29 and merged on 2026-12-30; it is MERGED, not OPEN.
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 501 'feat(boxes): merged day after last commit' '2026-12-30T09:15:00Z')
)
$outCommitDay = Show-WorkDay -Date '2026-12-29'
Assert-True ($outCommitDay -match [regex]::Escape($EmptyDayMsg)) 'Merged PR must not appear on its earlier commit day.'
$outMergeDay = Show-WorkDay -Date '2026-12-30'
Assert-True ($outMergeDay -match [regex]::Escape($LabelMerged)) 'Merged PR must appear under Fusionne on merge day.'
Assert-True ($outMergeDay -match 'merged day after last commit \(#501\)') 'Merged PR #501 missing on merge day.'
Assert-True ($outMergeDay -notmatch [regex]::Escape($LabelInProgress)) 'Merged PR must not appear under En cours.'

# --- Scenario F: More than one page of results (merged PRs, open PRs, and PR commits) ---
Reset-WorkDayFixture
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 602 'feat: page one merged' '2026-12-30T18:00:00Z')
) -HasNextPage $true -EndCursor 'cursor-m2'
$script:MergedPages['cursor-m2'] = New-PrPageJson @(
    (New-MergedNode 601 'fix: page two merged' '2026-12-30T08:00:00Z'),
    (New-MergedNode 600 'fix: older day stops pagination' '2026-12-28T10:00:00Z')
) -HasNextPage $true -EndCursor 'cursor-m3-should-not-fetch'

$script:OpenPages[''] = New-PrPageJson @(
    (New-OpenNode 702 'feat: open PR with older matching commit on page 2' '2026-12-31T10:00:00Z' @('2026-12-31T09:00:00Z') -HasPreviousPage $true -StartCursor 'commit-c2')
) -HasNextPage $true -EndCursor 'cursor-o2'
$script:OpenPages['cursor-o2'] = New-PrPageJson @(
    (New-OpenNode 701 'fix: page two open PR' '2026-12-30T15:00:00Z' @('2026-12-30T14:30:00Z'))
) -HasNextPage $false
$script:ExtraCommitPages['702:commit-c2'] = New-CommitPageJson @('2026-12-30T11:00:00Z') -HasPreviousPage $false

$outPaged = Show-WorkDay -Date '2026-12-30'
Assert-True ($outPaged -match 'page one merged \(#602\)') 'Page 1 merged PR missing.'
Assert-True ($outPaged -match 'page two merged \(#601\)') 'Page 2 merged PR missing.'
Assert-True ($outPaged -notmatch '#600') 'Older-day PR must not be included.'
Assert-True ($outPaged -match 'open PR with older matching commit on page 2 \(#702\)') 'PR with matching commit on commit page 2 missing.'
Assert-True ($outPaged -match 'page two open PR \(#701\)') 'Page 2 open PR missing.'
Assert-True ($script:ObservedCursors -contains 'MERGED:cursor-m2') 'Merged page 2 cursor was not requested.'
Assert-True ($script:ObservedCursors -notcontains 'MERGED:cursor-m3-should-not-fetch') 'Merged pagination should stop once updatedAt < StartUtc.'
Assert-True ($script:ObservedCursors -contains 'OPEN:cursor-o2') 'Open PR page 2 cursor was not requested.'
Assert-True ($script:ObservedCursors -contains 'COMMITS:702:commit-c2') 'Open PR commit page 2 cursor was not requested.'

# --- Scenario G: Period (-From and -To) and date validation ---
Reset-WorkDayFixture
$script:MergedPages[''] = New-PrPageJson @(
    (New-MergedNode 802 'feat: second day work' '2026-12-30T10:00:00Z'),
    (New-MergedNode 801 'feat: first day work' '2026-12-28T10:00:00Z')
)
$outPeriod = Show-WorkDay -From '2026-12-28' -To '2026-12-30'
Assert-True ($outPeriod -match '^Travail du 2026-12-28 au 2026-12-30') "Unexpected period header:`n$outPeriod"
Assert-True ($outPeriod -match 'first day work \(#801\)') 'Start-of-period PR missing.'
Assert-True ($outPeriod -match 'second day work \(#802\)') 'End-of-period PR missing.'

$invalidOrderFailed = $false
try { Show-WorkDay -From '2026-12-30' -To '2026-12-28' | Out-Null } catch { $invalidOrderFailed = $true }
Assert-True $invalidOrderFailed '-From after -To must fail.'

$invalidDateFailed = $false
try { Show-WorkDay -Date '30/12/2026' | Out-Null } catch { $invalidDateFailed = $true }
Assert-True $invalidDateFailed 'Non-ISO date format must fail.'

# --- Scenario H: Network error and signed-out error through Show-WorkDay (clipboard untouched) ---
Reset-WorkDayFixture
$script:SimulatedGhError = 'error connecting to api.github.com: dial tcp: i/o timeout'
$netError = $null
try { Show-WorkDay -Date '2026-12-30' -Copy | Out-Null } catch { $netError = $_.Exception.Message }
Assert-True ($null -ne $netError -and $netError -match 'inaccessible') "Expected network error message, got: $netError"
Assert-True ($null -eq $script:ClipboardText) 'Clipboard must not be modified on network error.'

Reset-WorkDayFixture
$script:SimulatedGhError = 'You are not logged into any GitHub hosts. Run gh auth login to authenticate.'
$authError = $null
try { Show-WorkDay -Date '2026-12-30' -Copy | Out-Null } catch { $authError = $_.Exception.Message }
Assert-True ($null -ne $authError -and $authError -match 'gh auth login') "Expected signed-out error message, got: $authError"
Assert-True ($null -eq $script:ClipboardText) 'Clipboard must not be modified on auth error.'

Write-Host 'WORK_DAY_TESTS_OK'
# pwsh -command propagates $LASTEXITCODE of the last native call (the fake gh),
# so exit explicitly once every assertion has passed.
exit 0
