# Dot-source this file to load the local PR commands without running them.

function Invoke-PrTool {
    param([string]$Tool, [string]$Label, [string[]]$Arguments, [switch]$ShowOutput, [switch]$TestMatch)

    # Use native exit codes consistently in both PowerShell editions, and keep
    # redirected native stderr from becoming a terminating error in 5.1.
    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = 'Continue'
    $command = Get-Command $Tool -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $stderrPath = $null
    try {
        if ($Tool -eq 'git') {
            # Only Git diagnostics may print local checkout paths.
            $output = & $command @Arguments
        } else {
            # Keep gh's own error text for failures without printing it on success.
            $stderrPath = [IO.Path]::GetTempFileName()
            $output = & $command @Arguments 2> $stderrPath
        }
        $code = $LASTEXITCODE
    } finally {
        $stderrText = ''
        if ($null -ne $stderrPath) {
            $stderrText = (@(Get-Content -LiteralPath $stderrPath -ErrorAction SilentlyContinue) -join "`n").Trim()
            Remove-Item -LiteralPath $stderrPath -ErrorAction SilentlyContinue
        }
    }
    if ($TestMatch -and $code -eq 1) { return $false }
    if ($code -ne 0) {
        $detail = if ($stderrText) { "`n$stderrText" } else { '' }
        throw "$Label failed (exit $code).$detail"
    }
    if ($TestMatch) { return $true }
    if ($ShowOutput) { $output | Out-Host } else { $output }
}

function Get-PrMainCheckout {
    $root = Join-Path $env:USERPROFILE 'POLYPBASE'
    $top = Invoke-PrTool git 'Find main checkout' @('-C', $root, 'rev-parse', '--show-toplevel')
    if ([IO.Path]::GetFullPath($top) -ne [IO.Path]::GetFullPath($root)) {
        throw 'The main checkout is not at the expected location.'
    }
    return $root
}

function Get-PrRepository {
    param([string]$Root)

    $remote = Invoke-PrTool git 'Read origin' @('-C', $Root, 'remote', 'get-url', 'origin')
    $result = Invoke-PrTool gh 'Resolve origin repository' @('repo', 'view', $remote, '--json', 'nameWithOwner') |
        ConvertFrom-Json -ErrorAction Stop
    return $result.nameWithOwner
}

function Get-PrSnapshot {
    param([string]$Repository, [int]$Number)

    Invoke-PrTool gh "Read PR #$Number" @(
        'pr', 'view', "$Number", '--repo', $Repository, '--json', 'state,headRefOid,baseRefName,isDraft'
    ) | ConvertFrom-Json -ErrorAction Stop
}

function Assert-PrOpenOnMain {
    param($Pr, [int]$Number)

    if ($Pr.state -ne 'OPEN' -or $Pr.baseRefName -cne 'main' -or $Pr.headRefOid -notmatch '^[a-f0-9]{40}$') {
        throw "PR #$Number is not open on main with a valid head."
    }
}

function Get-PrCheckContexts {
    param([string]$Repository, [int]$Number, [string]$HeadSha)

    # Query every check suite on the PR's last commit, not the rollup alone: the
    # rollup can keep reporting an older green run while a newer run for the same
    # head (for example one started by a PR description edit) is still queued.
    $query = @'
query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state baseRefName headRefOid
      commits(last: 1) { nodes { commit {
        oid
        checkSuites(first: 100, after: $endCursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            databaseId status
            app { slug }
            checkRuns(first: 100) {
              nodes {
                __typename
                name status conclusion databaseId
                checkSuite { app { slug } }
                isRequired(pullRequestNumber: $number)
              }
            }
          }
        }
        statusCheckRollup { contexts(first: 100) {
          nodes {
            __typename
            ... on StatusContext {
              context state createdAt isRequired(pullRequestNumber: $number)
            }
          }
        } }
      } } }
    }
  }
}
'@
    $owner, $name = $Repository -split '/', 2
    $pages = (Invoke-PrTool gh "Read checks for PR #$Number" @(
        'api', 'graphql', '--paginate', '--slurp', '-f', "query=$query",
        '-f', "owner=$owner", '-f', "name=$name", '-F', "number=$Number"
    )) -join "`n" | ConvertFrom-Json -ErrorAction Stop
    foreach ($page in $pages) {
        $pr = $page.data.repository.pullRequest
        Assert-PrOpenOnMain $pr $Number
        $commit = $pr.commits.nodes.commit
        if ($pr.headRefOid -cne $HeadSha -or $commit.oid -cne $HeadSha) {
            throw "PR #$Number changed head while waiting; retry for the new head."
        }
        foreach ($suite in @($commit.checkSuites.nodes)) {
            # Expose the suite itself so the newest run still waits even before
            # its check runs are registered.
            [pscustomobject]@{
                __typename = 'CheckSuite'
                databaseId = $suite.databaseId
                status = $suite.status
                app = $suite.app
            }
            foreach ($run in @($suite.checkRuns.nodes)) { $run }
        }
        foreach ($context in @($commit.statusCheckRollup.contexts.nodes)) {
            if ($context.__typename -eq 'StatusContext') { $context }
        }
    }
}

function Get-PrCheckState {
    param([object[]]$Contexts)

    # Keep only the newest attempt per check provider and name, and the newest
    # suite per provider that owns a required check. An old failed attempt must
    # not block a successful rerun, nor can an old success cover a newer run on
    # the same head that GitHub will still enforce.
    $runs = @($Contexts | Where-Object { $_.__typename -eq 'CheckRun' } |
        Sort-Object databaseId -Descending | Group-Object -Property { $_.checkSuite.app.slug }, name |
        ForEach-Object { $_.Group[0] } | Where-Object isRequired)
    $requiredApps = @($Contexts | Where-Object { $_.__typename -eq 'CheckRun' -and $_.isRequired } |
        ForEach-Object { $_.checkSuite.app.slug } | Sort-Object -Unique)
    $suites = @($Contexts | Where-Object { $_.__typename -eq 'CheckSuite' -and $requiredApps -contains $_.app.slug } |
        Sort-Object databaseId -Descending | Group-Object -Property { $_.app.slug } |
        ForEach-Object { $_.Group[0] })
    $statuses = @($Contexts | Where-Object { $_.__typename -eq 'StatusContext' } |
        Sort-Object createdAt -Descending | Group-Object context |
        ForEach-Object { $_.Group[0] } | Where-Object isRequired)
    # The required gate can be absent entirely while GitHub schedules the run.
    if (-not ($runs | Where-Object { $_.name -ceq 'ci-ok' -and $_.checkSuite.app.slug -eq 'github-actions' })) {
        return 'waiting for ci-ok to appear'
    }
    if (($suites | Where-Object { $_.status -ne 'COMPLETED' }) -or
        ($runs | Where-Object { $_.status -ne 'COMPLETED' }) -or
        ($statuses | Where-Object { $_.state -notin @('SUCCESS', 'FAILURE', 'ERROR') })) {
        return 'waiting for required checks to finish'
    }
    if (($runs | Where-Object { $_.conclusion -ne 'SUCCESS' }) -or
        ($statuses | Where-Object { $_.state -ne 'SUCCESS' })) {
        return 'failed'
    }
    return 'passed'
}

function Wait-PrPoll {
    param([Diagnostics.Stopwatch]$Clock, [int]$TimeoutSeconds, [int]$PollSeconds)

    $remaining = $TimeoutSeconds - $Clock.Elapsed.TotalSeconds
    if ($remaining -le 0) { return $false }
    Start-Sleep -Milliseconds ([int][Math]::Ceiling(1000 * [Math]::Min($PollSeconds, $remaining)))
    return ($Clock.Elapsed.TotalSeconds -lt $TimeoutSeconds)
}

function Wait-PrHeadChecks {
    param([string]$Repository, [int]$Number, [string]$HeadSha, [int]$TimeoutSeconds, [int]$PollSeconds)

    $short = $HeadSha.Substring(0, 7)
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $previous = ''
    do {
        $contexts = @(Get-PrCheckContexts $Repository $Number $HeadSha)
        $state = Get-PrCheckState $contexts
        if ($state -eq 'failed') { throw "PR #$Number ($short): required checks did not pass." }
        if ($clock.Elapsed.TotalSeconds -ge $TimeoutSeconds) { break }
        if ($state -eq 'passed') {
            Write-Host "PR #$Number ($short): required checks passed."
            return $HeadSha
        }
        if ($state -ne $previous) { Write-Host "PR #$Number ($short): $state." }
        $previous = $state
    } while (Wait-PrPoll $clock $TimeoutSeconds $PollSeconds)
    throw "PR #$Number ($short): timed out waiting for required checks."
}

function New-PrWorktree {
    <#
    .SYNOPSIS
    Create a writer worktree from origin/main. Setup optionally installs local dependencies.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]*\z')][string]$Name,
        [Parameter(Mandatory)][string]$Branch,
        [switch]$Setup
    )

    if ($Name -match '^(CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$') { throw 'Choose a non-reserved worktree name.' }
    $base = Join-Path $env:USERPROFILE 'worktrees/POLYPBASE'
    $path = Join-Path (Join-Path $base $Name) 'POLYPBASE'
    if (Test-Path -LiteralPath $path -ErrorAction Stop) { throw 'The worktree path already exists.' }
    $root = Get-PrMainCheckout
    if ($Branch.StartsWith('-')) { throw 'Choose a valid branch name.' }
    $ref = "refs/heads/$Branch"
    Invoke-PrTool git 'Validate branch name' @('check-ref-format', $ref) | Out-Null
    if ((Invoke-PrTool git 'Check local branch' @('-C', $root, 'show-ref', '--verify', '--quiet', $ref) -TestMatch) -or
        (Invoke-PrTool git 'Check remote branch' @('-C', $root, 'ls-remote', '--heads', 'origin', $ref))) {
        throw 'The branch already exists.'
    }
    Invoke-PrTool git 'Fetch origin' @('-C', $root, 'fetch', '--quiet', 'origin')
    Invoke-PrTool git 'Create worktree' @('-C', $root, 'worktree', 'add', '--no-track', '-b', $Branch, $path, 'refs/remotes/origin/main') -ShowOutput
    if ($Setup) {
        Push-Location -LiteralPath $path -ErrorAction Stop
        try {
            Write-Host 'Installing frontend and Python dependencies.'
            Invoke-PrTool npm.cmd 'Install frontend dependencies' @('--prefix', 'frontend', 'ci') | Out-Null
            Invoke-PrTool uv 'Sync Python dependencies' @('sync') | Out-Null
        } finally {
            Pop-Location
        }
    }
}

function Wait-PrChecks {
    <#
    .SYNOPSIS
    Return the checked SHA on success. A merged PR is reported and skipped.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateRange(1, 2147483647)][int]$Number,
        [ValidateRange(1, 2147483647)][int]$TimeoutSeconds = 1800,
        [ValidateRange(1, 60)][int]$PollSeconds = 10
    )

    $repository = Get-PrRepository (Get-PrMainCheckout)
    $pr = Get-PrSnapshot $repository $Number
    if ($pr.state -eq 'MERGED') { Write-Host "PR #$Number is already merged; nothing to check."; return }
    Assert-PrOpenOnMain $pr $Number
    Wait-PrHeadChecks $repository $Number $pr.headRefOid $TimeoutSeconds $PollSeconds
}

function Remove-MergedWorktrees {
    <#
    .SYNOPSIS
    Remove clean writer worktrees whose exact tip was merged and is in origin/main.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param()

    $root = Get-PrMainCheckout
    $repository = Get-PrRepository $root
    if (-not $WhatIfPreference) {
        Invoke-PrTool git 'Fetch origin' @('-C', $root, 'fetch', '--quiet', 'origin')
    }
    $main = Invoke-PrTool git 'Read origin/main' @('-C', $root, 'rev-parse', '--verify', 'refs/remotes/origin/main')
    if ($WhatIfPreference) {
        $remoteMain = Invoke-PrTool git 'Check remote main' @('-C', $root, 'ls-remote', '--heads', 'origin', 'refs/heads/main')
        if (-not $remoteMain -or ($remoteMain -split "`t")[0] -cne $main) {
            throw 'origin/main is stale; fetch origin before previewing cleanup.'
        }
    }
    $base = Join-Path $env:USERPROFILE 'worktrees/POLYPBASE'
    $listing = Invoke-PrTool git 'List worktrees' @('-C', $root, '-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain')
    foreach ($block in (($listing -join "`n") -split "`n`n")) {
        $lines = $block -split "`n"
        if ($lines -match '^(locked|prunable)( |$)') { continue }
        $path = $lines -replace '^worktree ', '' | Select-Object -First 1
        $branch = $lines -cmatch '^branch refs/heads/' -creplace '^branch refs/heads/', ''
        if (-not $branch -or $branch -ceq 'main' -or -not $path) { continue }
        $full = [IO.Path]::GetFullPath($path)
        $parent = Split-Path -LiteralPath $full
        if ($full -eq $root -or (Split-Path -Leaf $full) -ne 'POLYPBASE' -or
            (Split-Path -LiteralPath $parent) -ne $base.Replace('/', '\')) { continue }

        $tip = Invoke-PrTool git 'Read worktree HEAD' @('-C', $full, 'rev-parse', 'HEAD')
        if (Invoke-PrTool git 'Check worktree status' @('-C', $full, 'status', '--porcelain', '--untracked-files=all')) {
            Write-Host "Keep $branch (uncommitted changes)."
            continue
        }
        if (-not (Invoke-PrTool git 'Check worktree ancestry' @('-C', $root, 'merge-base', '--is-ancestor', $tip, $main) -TestMatch)) {
            Write-Host "Keep $branch (commits not in origin/main)."
            continue
        }
        $merged = Invoke-PrTool gh 'Look up merged PRs' @(
            'pr', 'list', '--repo', $repository, '--state', 'merged', '--base', 'main', '--head', $branch,
            '--limit', '100', '--json', 'headRefName,headRefOid,isCrossRepository'
        ) | ConvertFrom-Json -ErrorAction Stop
        if (-not ($merged | Where-Object { -not $_.isCrossRepository -and $_.headRefName -ceq $branch -and $_.headRefOid -ceq $tip })) {
            Write-Host "Keep $branch (no merged PR for this tip)."
            continue
        }
        if ($PSCmdlet.ShouldProcess($branch, 'Remove merged worktree and local branch')) {
            $currentTip = Invoke-PrTool git 'Recheck worktree HEAD' @('-C', $full, 'rev-parse', 'HEAD')
            $currentRef = Invoke-PrTool git 'Recheck worktree branch' @('-C', $full, 'symbolic-ref', '--short', 'HEAD')
            if ($currentTip -cne $tip -or $currentRef -cne $branch) { throw "Worktree $branch changed; nothing removed." }
            Invoke-PrTool git 'Remove worktree' @('-C', $root, 'worktree', 'remove', '--', $full) -ShowOutput
            Invoke-PrTool git 'Delete merged branch' @('-C', $root, 'branch', '-d', '--', $branch) -ShowOutput
        }
    }
}

function Invoke-PrCompletion {
    param([string]$Root, [string]$Repository, [int]$Number, [string]$HeadSha)

    if (Invoke-PrTool git 'Check main checkout status' @('-C', $Root, 'status', '--porcelain', '--untracked-files=all')) {
        throw 'The main checkout has uncommitted changes; nothing merged.'
    }
    $pr = Get-PrSnapshot $Repository $Number
    Assert-PrOpenOnMain $pr $Number
    if ($pr.headRefOid -cne $HeadSha) { throw "PR #$Number changed head; nothing merged." }
    if ($pr.isDraft) {
        Invoke-PrTool gh "Mark PR #$Number ready" @('pr', 'ready', "$Number", '--repo', $Repository) | Out-Null
    }
    Invoke-PrTool gh "Merge PR #$Number" @(
        'pr', 'merge', "$Number", '--repo', $Repository, '--merge', '--match-head-commit', $HeadSha
    ) | Out-Null
    if ((Get-PrSnapshot $Repository $Number).state -ne 'MERGED') { throw "PR #$Number did not report a merge; local checkout unchanged." }
    Write-Host "PR #$Number merged. Updating main."
    Invoke-PrTool git 'Switch to main' @('-C', $Root, 'switch', '--quiet', 'main')
    Invoke-PrTool git 'Fast-forward main' @('-C', $Root, 'pull', '--ff-only', '--quiet', 'origin', 'main')
    Remove-MergedWorktrees
}

function Complete-Pr {
    <#
    .SYNOPSIS
    For the product owner: check and merge one exact PR head, then update main and clean up.
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateRange(1, 2147483647)][int]$Number,
        [ValidateRange(1, 2147483647)][int]$TimeoutSeconds = 1800,
        [ValidateRange(1, 60)][int]$PollSeconds = 10
    )

    $headSha = Wait-PrChecks $Number -TimeoutSeconds $TimeoutSeconds -PollSeconds $PollSeconds
    if (-not $headSha) { throw "PR #$Number was not checked; nothing merged." }
    $root = Get-PrMainCheckout
    Invoke-PrCompletion $root (Get-PrRepository $root) $Number $headSha
}

function Complete-DependabotPrs {
    <#
    .SYNOPSIS
    For the product owner: request one Dependabot rebase at a time, then check and merge the new head.
    #>
    [CmdletBinding(SupportsShouldProcess)]
    param(
        [ValidateRange(1, 2147483647)][int]$RebaseTimeoutSeconds = 600,
        [ValidateRange(1, 2147483647)][int]$TimeoutSeconds = 1800,
        [ValidateRange(1, 60)][int]$PollSeconds = 10
    )

    $root = Get-PrMainCheckout
    $repository = Get-PrRepository $root
    $prs = Invoke-PrTool gh 'List Dependabot PRs' @(
        'pr', 'list', '--repo', $repository, '--state', 'open', '--base', 'main', '--app', 'dependabot',
        '--limit', '1000', '--json', 'number,createdAt'
    ) | ConvertFrom-Json -ErrorAction Stop
    if (-not $prs) { Write-Host 'No open Dependabot PRs on main.'; return }
    $skipped = 0
    foreach ($entry in ($prs | Sort-Object createdAt, number)) {
        $number = $entry.number
        if (-not $PSCmdlet.ShouldProcess("Dependabot PR #$number", 'Request rebase, wait for the new head and checks, then merge')) { continue }
        try {
            $pr = Get-PrSnapshot $repository $number
            Assert-PrOpenOnMain $pr $number
            $oldSha = $pr.headRefOid
            Invoke-PrTool gh "Request rebase for PR #$number" @(
                'pr', 'comment', "$number", '--repo', $repository, '--body', '@dependabot rebase'
            ) | Out-Null
            Write-Host "PR #${number}: waiting for a new head."
            $clock = [Diagnostics.Stopwatch]::StartNew()
            do {
                $pr = Get-PrSnapshot $repository $number
                Assert-PrOpenOnMain $pr $number
                if ($pr.headRefOid -cne $oldSha) { break }
            } while (Wait-PrPoll $clock $RebaseTimeoutSeconds $PollSeconds)
            if ($pr.headRefOid -ceq $oldSha -or $clock.Elapsed.TotalSeconds -ge $RebaseTimeoutSeconds) {
                throw 'Timed out waiting for a new head.'
            }
            $headSha = Wait-PrHeadChecks $repository $number $pr.headRefOid $TimeoutSeconds $PollSeconds
        } catch {
            Write-Warning "Skip PR #$number. $($_.Exception.Message)"
            $skipped++
            continue
        }
        # Stop the batch on merge or local cleanup failure: the state may have changed.
        Invoke-PrCompletion $root $repository $number $headSha
    }
    if ($skipped) { throw "Skipped $skipped Dependabot PR(s)." }
}

function Get-PrMainCheckContexts {
    param($Commit)

    if ($null -eq $Commit) { return }
    $suitesProp = $Commit.PSObject.Properties['checkSuites']
    if ($null -ne $suitesProp -and $null -ne $suitesProp.Value) {
        $nodesProp = $suitesProp.Value.PSObject.Properties['nodes']
        if ($null -ne $nodesProp -and $null -ne $nodesProp.Value) {
            foreach ($suite in @($nodesProp.Value)) {
                if ($null -eq $suite) { continue }
                [pscustomobject]@{
                    __typename = 'CheckSuite'
                    databaseId = $suite.databaseId
                    status = $suite.status
                    app = $suite.app
                }
                $runsProp = $suite.PSObject.Properties['checkRuns']
                if ($null -ne $runsProp -and $null -ne $runsProp.Value) {
                    $runNodesProp = $runsProp.Value.PSObject.Properties['nodes']
                    if ($null -ne $runNodesProp -and $null -ne $runNodesProp.Value) {
                        foreach ($run in @($runNodesProp.Value)) {
                            if ($null -eq $run) { continue }
                            $appSlug = if ($null -ne $run.checkSuite -and $null -ne $run.checkSuite.app) {
                                $run.checkSuite.app.slug
                            } else { '' }
                            [pscustomobject]@{
                                __typename = 'CheckRun'
                                name = $run.name
                                status = $run.status
                                conclusion = $run.conclusion
                                databaseId = $run.databaseId
                                checkSuite = $run.checkSuite
                                isRequired = ($run.name -ceq 'ci-ok' -and $appSlug -eq 'github-actions')
                            }
                        }
                    }
                }
            }
        }
    }
    $rollupProp = $Commit.PSObject.Properties['statusCheckRollup']
    if ($null -ne $rollupProp -and $null -ne $rollupProp.Value) {
        $ctxProp = $rollupProp.Value.PSObject.Properties['contexts']
        if ($null -ne $ctxProp -and $null -ne $ctxProp.Value) {
            $ctxNodesProp = $ctxProp.Value.PSObject.Properties['nodes']
            if ($null -ne $ctxNodesProp -and $null -ne $ctxNodesProp.Value) {
                foreach ($context in @($ctxNodesProp.Value)) {
                    if ($null -ne $context -and $context.__typename -eq 'StatusContext') {
                        [pscustomobject]@{
                            __typename = 'StatusContext'
                            context = $context.context
                            state = $context.state
                            createdAt = $context.createdAt
                            isRequired = $true
                        }
                    }
                }
            }
        }
    }
}

function Get-PrFailedCheckNames {
    param([object[]]$Contexts)

    $latestRuns = @($Contexts | Where-Object { $null -ne $_ -and $_.__typename -eq 'CheckRun' } |
        Sort-Object databaseId -Descending | Group-Object -Property {
            if ($null -ne $_.checkSuite -and $null -ne $_.checkSuite.app) { $_.checkSuite.app.slug } else { '' }
        }, name | ForEach-Object { $_.Group[0] })
    $latestStatuses = @($Contexts | Where-Object { $null -ne $_ -and $_.__typename -eq 'StatusContext' } |
        Sort-Object createdAt -Descending | Group-Object context | ForEach-Object { $_.Group[0] })

    $hardFailConclusions = @('FAILURE', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE')
    $hardFailed = [System.Collections.Generic.List[string]]::new()
    $softFailed = [System.Collections.Generic.List[string]]::new()

    foreach ($run in $latestRuns) {
        if ($run.status -ne 'COMPLETED') { continue }
        if ($run.conclusion -in $hardFailConclusions) {
            $hardFailed.Add([string]$run.name)
        } elseif ([string]$run.conclusion -and $run.conclusion -notin @('SUCCESS', 'SKIPPED', 'NEUTRAL')) {
            $softFailed.Add([string]$run.name)
        }
    }
    foreach ($st in $latestStatuses) {
        if ($st.state -in @('FAILURE', 'ERROR')) {
            $hardFailed.Add([string]$st.context)
        }
    }

    $candidates = if ($hardFailed.Count -gt 0) { @($hardFailed) } else { @($softFailed) }
    $unique = @($candidates | Sort-Object -Unique)
    $specific = @($unique | Where-Object { $_ -cne 'ci-ok' })
    if ($specific.Count -gt 0) { return $specific }
    return $unique
}

function Resolve-PrCheckSummary {
    param([object[]]$Contexts)

    $list = @($Contexts | Where-Object { $null -ne $_ })
    $rawState = Get-PrCheckState $list
    switch ($rawState) {
        'passed' {
            return [pscustomobject]@{ State = 'green'; FailedJobs = @() }
        }
        'failed' {
            return [pscustomobject]@{ State = 'red'; FailedJobs = @(Get-PrFailedCheckNames $list) }
        }
        'waiting for required checks to finish' {
            return [pscustomobject]@{ State = 'running'; FailedJobs = @() }
        }
        default {
            $latestSuites = @($list | Where-Object { $_.__typename -eq 'CheckSuite' } |
                Sort-Object databaseId -Descending | Group-Object -Property {
                    if ($null -ne $_.app) { $_.app.slug } else { '' }
                } | ForEach-Object { $_.Group[0] })
            $latestRuns = @($list | Where-Object { $_.__typename -eq 'CheckRun' } |
                Sort-Object databaseId -Descending | Group-Object -Property {
                    if ($null -ne $_.checkSuite -and $null -ne $_.checkSuite.app) { $_.checkSuite.app.slug } else { '' }
                }, name | ForEach-Object { $_.Group[0] })
            $latestStatuses = @($list | Where-Object { $_.__typename -eq 'StatusContext' } |
                Sort-Object createdAt -Descending | Group-Object context | ForEach-Object { $_.Group[0] })

            if (($latestSuites | Where-Object { $_.status -ne 'COMPLETED' }) -or
                ($latestRuns | Where-Object { $_.status -ne 'COMPLETED' }) -or
                ($latestStatuses | Where-Object { $_.state -notin @('SUCCESS', 'FAILURE', 'ERROR') })) {
                return [pscustomobject]@{ State = 'running'; FailedJobs = @() }
            }
            if ($latestRuns.Count -eq 0 -and $latestStatuses.Count -eq 0) {
                return [pscustomobject]@{ State = 'none'; FailedJobs = @() }
            }
            $failedJobs = @(Get-PrFailedCheckNames $list)
            if ($failedJobs.Count -gt 0) {
                return [pscustomobject]@{ State = 'red'; FailedJobs = $failedJobs }
            }
            return [pscustomobject]@{ State = 'unknown'; FailedJobs = @() }
        }
    }
}

function Format-PrCiLabel {
    param($Summary)

    if ($null -eq $Summary) { return 'CI inconnu' }
    switch ($Summary.State) {
        'green' { return 'CI vert' }
        'red' {
            $jobs = @($Summary.FailedJobs)
            if ($jobs.Count -gt 0) { return ('CI rouge (' + ($jobs -join ', ') + ')') }
            return 'CI rouge'
        }
        'running' { return 'CI en cours' }
        'none' { return 'CI aucun' }
        default { return 'CI inconnu' }
    }
}

function Format-PrShortTitle {
    param([string]$Title, [int]$MaxLength = 50)

    $clean = ([string]$Title -replace '\s+', ' ').Trim()
    if ($clean.Length -le $MaxLength) { return $clean }
    return ($clean.Substring(0, $MaxLength - 3).TrimEnd() + '...')
}

function Format-PrRelativeAge {
    param([string]$Timestamp, [DateTimeOffset]$Now = [DateTimeOffset]::UtcNow)

    if (-not $Timestamp) { return 'date inconnue' }
    $parsed = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse(
        $Timestamp,
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::AssumeUniversal,
        [ref]$parsed
    )) {
        return 'date inconnue'
    }
    $elapsed = $Now - $parsed.ToUniversalTime()
    if ($elapsed.TotalSeconds -lt 60) { return ([char]0x00E0 + " l'instant") }
    if ($elapsed.TotalMinutes -lt 60) { return ('il y a ' + [int][Math]::Floor($elapsed.TotalMinutes) + ' min') }
    if ($elapsed.TotalHours -lt 24) { return ('il y a ' + [int][Math]::Floor($elapsed.TotalHours) + ' h') }
    return ('il y a ' + [int][Math]::Floor($elapsed.TotalDays) + ' j')
}

function Get-PrMergeDependencies {
    param([string]$Body)

    if (-not $Body) { return @() }
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $result = [System.Collections.Generic.List[string]]::new()
    foreach ($match in [regex]::Matches($Body, '(?i)\bDo not merge before\s+#(\d+)')) {
        $ref = '#' + $match.Groups[1].Value
        if ($seen.Add($ref)) { $result.Add($ref) }
    }
    return @($result)
}

function Test-PrDependabotAuthor {
    param($Author)

    if ($null -eq $Author) { return $false }
    $loginProp = $Author.PSObject.Properties['login']
    if ($null -eq $loginProp -or -not $loginProp.Value) { return $false }
    $login = [string]$loginProp.Value
    return ($login -in @('dependabot', 'dependabot[bot]', 'app/dependabot'))
}

function Test-PrGhAuthError {
    param([string]$Message)

    return ($Message -match '(?i)(gh auth login|not logged into|http 401|bad credentials|authentication|unauthorized|token.*(invalid|expired|missing))')
}

function Get-PrStatusSnapshot {
    param([string]$Repository)

    # Keep the GraphQL query free of double quotes so Windows PowerShell 5.1
    # passes it to gh without stripping characters.
    $query = @'
query($owner: String!, $name: String!, $refName: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $refName) {
      target {
        ... on Commit {
          oid
          checkSuites(first: 100) {
            nodes {
              databaseId status
              app { slug }
              checkRuns(first: 100) {
                nodes {
                  __typename name status conclusion databaseId
                  checkSuite { app { slug } }
                }
              }
            }
          }
          statusCheckRollup {
            contexts(first: 100) {
              nodes {
                __typename
                ... on StatusContext {
                  context state createdAt
                }
              }
            }
          }
        }
      }
    }
    pullRequests(states: OPEN, first: 100, after: $endCursor, orderBy: {field: CREATED_AT, direction: ASC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        isDraft
        mergeable
        baseRefName
        headRefName
        headRefOid
        isCrossRepository
        body
        author { __typename login }
        commits(last: 1) {
          nodes {
            commit {
              oid
              committedDate
            }
          }
        }
      }
    }
  }
}
'@
    $owner, $name = $Repository -split '/', 2
    $pages = (Invoke-PrTool gh 'Read main and open PRs' @(
        'api', 'graphql', '--paginate', '--slurp', '-f', "query=$query",
        '-f', "owner=$owner", '-f', "name=$name", '-f', 'refName=refs/heads/main'
    )) -join "`n" | ConvertFrom-Json -ErrorAction Stop

    $mainCommit = $null
    $prs = [System.Collections.Generic.List[object]]::new()
    foreach ($page in @($pages)) {
        if ($null -eq $page) { continue }
        $repo = $page.data.repository
        if ($null -eq $mainCommit -and $null -ne $repo.ref -and $null -ne $repo.ref.target) {
            $mainCommit = $repo.ref.target
        }
        $prNodes = if ($null -ne $repo.pullRequests -and $null -ne $repo.pullRequests.nodes) {
            @($repo.pullRequests.nodes)
        } else { @() }
        foreach ($pr in $prNodes) {
            if ($null -ne $pr) { $prs.Add($pr) }
        }
    }
    [pscustomobject]@{
        MainCommit = $mainCommit
        PullRequests = @($prs)
    }
}

function Get-PrWorktreeLabel {
    param([string]$Branch, [string]$Path, [string]$MainRoot)

    if ($Branch) { return $Branch }
    if ($Path -and $MainRoot) {
        try {
            if ([IO.Path]::GetFullPath($Path) -eq [IO.Path]::GetFullPath($MainRoot)) {
                return 'main'
            }
        } catch {
        }
    }
    if ($Path) {
        $normalized = $Path.TrimEnd('\', '/')
        $leaf = Split-Path -Leaf $normalized
        if ($leaf -eq 'POLYPBASE') {
            $parent = Split-Path -Parent $normalized
            if ($parent) {
                $parentLeaf = Split-Path -Leaf $parent
                if ($parentLeaf) { return $parentLeaf }
            }
        }
        if ($leaf) { return $leaf }
    }
    return 'inconnu'
}

function Get-PrWorktreeAttention {
    param(
        [string]$Root,
        [string]$OriginMainSha,
        [bool]$HasGitHubPrs,
        [System.Collections.Generic.HashSet[string]]$OpenPrBranches
    )

    $eAcute = [char]0x00E9
    $listing = Invoke-PrTool git 'List worktrees' @(
        '-C', $Root, '-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain'
    )
    $originRefs = [System.Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
    try {
        $refLines = Invoke-PrTool git 'Read origin refs' @(
            '-C', $Root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin'
        )
        foreach ($line in @($refLines)) {
            if ($line -match '^(\S+)\s+([a-f0-9]{40})$') {
                $originRefs[$Matches[1]] = $Matches[2]
            }
        }
    } catch {
    }
    if (-not $OriginMainSha -and $originRefs.ContainsKey('refs/remotes/origin/main')) {
        $OriginMainSha = $originRefs['refs/remotes/origin/main']
    }

    $items = [System.Collections.Generic.List[object]]::new()
    foreach ($block in ((@($listing) -join "`n") -split "`n`n")) {
        if (-not $block.Trim()) { continue }
        $lines = @($block -split "`n")
        $worktreeLine = @($lines | Where-Object { $_ -cmatch '^worktree ' } | Select-Object -First 1)
        if ($worktreeLine.Count -eq 0) { continue }
        $path = $worktreeLine[0].Substring(9)
        $branchMatch = @($lines | Where-Object { $_ -cmatch '^branch refs/heads/' } | Select-Object -First 1)
        $branch = if ($branchMatch.Count -gt 0) { $branchMatch[0].Substring(18) } else { '' }
        $label = Get-PrWorktreeLabel -Branch $branch -Path $path -MainRoot $Root
        $isPrunable = [bool]@($lines | Where-Object { $_ -cmatch '^prunable( |$)' }).Count

        if ($isPrunable -or -not (Test-Path -LiteralPath $path -PathType Container)) {
            $items.Add([pscustomobject]@{
                Label = $label
                Reasons = @('worktree illisible')
                Unreadable = $true
            })
            continue
        }

        try {
            $statusLines = @(Invoke-PrTool git "Check worktree status ($label)" @(
                '-C', $path, 'status', '--porcelain=v2', '--branch', '--untracked-files=all'
            ))
        } catch {
            $items.Add([pscustomobject]@{
                Label = $label
                Reasons = @('worktree illisible')
                Unreadable = $true
            })
            continue
        }

        $oid = ''
        $head = $branch
        $hasAb = $false
        $ahead = 0
        $dirtyCount = 0
        foreach ($statusLine in $statusLines) {
            if (-not $statusLine) { continue }
            if ($statusLine.StartsWith('# ')) {
                if ($statusLine -cmatch '^# branch\.oid (\S+)$') { $oid = $Matches[1] }
                elseif ($statusLine -cmatch '^# branch\.head (.+)$') { $head = $Matches[1] }
                elseif ($statusLine -cmatch '^# branch\.ab \+(\d+) -(\d+)$') {
                    $hasAb = $true
                    $ahead = [int]$Matches[1]
                }
            } else {
                $dirtyCount++
            }
        }

        $isDetached = ($head -ceq '(detached)' -or -not $head)
        $effectiveBranch = if ($isDetached) { '' } else { $head }
        $effectiveLabel = Get-PrWorktreeLabel -Branch $effectiveBranch -Path $path -MainRoot $Root

        $unpushedCount = 0
        $unpushedUnknown = $false
        if ($hasAb) {
            $unpushedCount = $ahead
        } elseif ($oid -and $oid -cne '(initial)') {
            $remoteKey = if ($effectiveBranch) { "refs/remotes/origin/$effectiveBranch" } else { '' }
            $compareRef = ''
            $compareSha = ''
            if ($remoteKey -and $originRefs.ContainsKey($remoteKey)) {
                $compareRef = $remoteKey
                $compareSha = $originRefs[$remoteKey]
            } elseif ($OriginMainSha) {
                $compareRef = $OriginMainSha
                $compareSha = $OriginMainSha
            }
            if (-not $compareRef) {
                $unpushedUnknown = $true
            } elseif ($oid -cne $compareSha) {
                try {
                    $countText = (Invoke-PrTool git "Count unpushed commits ($effectiveLabel)" @(
                        '-C', $Root, 'rev-list', '--count', "$compareRef..$oid"
                    ) | Select-Object -First 1)
                    $unpushedCount = [int]$countText
                } catch {
                    $unpushedUnknown = $true
                }
            }
        }

        $reasons = [System.Collections.Generic.List[string]]::new()
        if ($dirtyCount -gt 0) {
            $plural = if ($dirtyCount -gt 1) { 's' } else { '' }
            $reasons.Add("$dirtyCount fichier$plural non commit$eAcute$plural")
        }
        if ($unpushedCount -gt 0) {
            $plural = if ($unpushedCount -gt 1) { 's' } else { '' }
            $reasons.Add("$unpushedCount commit$plural non pouss$eAcute$plural")
        } elseif ($unpushedUnknown) {
            $reasons.Add("commits non pouss${eAcute}s inconnu")
        }
        if ($isDetached) {
            $reasons.Add("HEAD d${eAcute}tach${eAcute}")
        } elseif ($HasGitHubPrs -and $effectiveBranch -cne 'main' -and -not $OpenPrBranches.Contains($effectiveBranch)) {
            $reasons.Add('sans PR')
        }

        if ($reasons.Count -gt 0) {
            $items.Add([pscustomobject]@{
                Label = $effectiveLabel
                Reasons = @($reasons)
                Unreadable = $false
            })
        }
    }
    return @($items)
}

function Set-PrClipboard {
    param([string]$Text)

    Set-Clipboard -Value $Text
}

function Show-PrStatus {
    <#
    .SYNOPSIS
    Display a read-only French summary of main, open PRs, and local worktrees needing attention.
    #>
    [CmdletBinding()]
    param(
        [switch]$Copy
    )

    $eAcute = [char]0x00E9
    $eCircumflex = [char]0x00EA
    $aGrave = [char]0x00E0

    $outputLines = [System.Collections.Generic.List[object]]::new()
    $addLine = {
        param([string]$Text, [string]$Color = '')
        $outputLines.Add([pscustomobject]@{ Text = $Text; Color = $Color })
    }

    $root = Get-PrMainCheckout
    $warnings = [System.Collections.Generic.List[object]]::new()

    # Read-only update: git fetch without --prune.
    try {
        Invoke-PrTool git 'Fetch origin' @('-C', $root, 'fetch', '--quiet', 'origin') | Out-Null
    } catch {
        $warnings.Add([pscustomobject]@{
            Text = "Attention : git fetch a ${eAcute}chou${eAcute} (${eAcute}tat local utilis${eAcute})."
            Color = 'Yellow'
        })
    }

    $localOriginMainSha = ''
    try {
        $localOriginMainSha = [string](Invoke-PrTool git 'Read origin/main' @(
            '-C', $root, 'rev-parse', '--verify', 'refs/remotes/origin/main'
        ) | Select-Object -First 1)
    } catch {
    }

    $githubAvailable = $false
    $githubErrorText = ''
    $mainSha = $localOriginMainSha
    $mainSummary = [pscustomobject]@{ State = 'unknown'; FailedJobs = @() }
    $prEntries = [System.Collections.Generic.List[object]]::new()
    $openPrBranches = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)

    try {
        $repository = Get-PrRepository $root
        $snapshot = Get-PrStatusSnapshot $repository
        $githubAvailable = $true

        if ($null -ne $snapshot.MainCommit) {
            if ($snapshot.MainCommit.oid) { $mainSha = [string]$snapshot.MainCommit.oid }
            $mainContexts = @(Get-PrMainCheckContexts $snapshot.MainCommit)
            $mainSummary = Resolve-PrCheckSummary $mainContexts
        }

        $now = [DateTimeOffset]::UtcNow
        foreach ($pr in @($snapshot.PullRequests)) {
            $isCrossRepo = [bool]$pr.isCrossRepository
            if (-not $isCrossRepo -and $pr.headRefName) {
                $null = $openPrBranches.Add([string]$pr.headRefName)
            }

            $ciSummary = [pscustomobject]@{ State = 'unknown'; FailedJobs = @() }
            if ($pr.baseRefName -ceq 'main' -and $pr.headRefOid -match '^[a-f0-9]{40}$') {
                try {
                    $contexts = @(Get-PrCheckContexts $repository ([int]$pr.number) ([string]$pr.headRefOid))
                    $ciSummary = Resolve-PrCheckSummary $contexts
                } catch {
                    $ciSummary = [pscustomobject]@{ State = 'unknown'; FailedJobs = @() }
                }
            }

            $mergeable = [string]$pr.mergeable
            $conflictState = if ($pr.baseRefName -cne 'main') {
                'other-base'
            } elseif ($mergeable -ceq 'CONFLICTING') {
                'conflicting'
            } elseif ($mergeable -ceq 'MERGEABLE') {
                'clean'
            } else {
                'unknown'
            }

            $commitDate = ''
            if ($null -ne $pr.commits -and $null -ne $pr.commits.nodes) {
                $commitNodes = @($pr.commits.nodes)
                if ($commitNodes.Count -gt 0 -and $null -ne $commitNodes[0].commit) {
                    $commitDate = [string]$commitNodes[0].commit.committedDate
                }
            }

            $priority = if ($ciSummary.State -eq 'red' -or $conflictState -eq 'conflicting') {
                0
            } elseif ($ciSummary.State -eq 'running') {
                1
            } elseif ($ciSummary.State -ne 'green' -or $conflictState -ne 'clean') {
                2
            } else {
                3
            }

            $prEntries.Add([pscustomobject]@{
                Number = [int]$pr.number
                ShortTitle = Format-PrShortTitle ([string]$pr.title)
                IsDraft = [bool]$pr.isDraft
                CiSummary = $ciSummary
                ConflictState = $conflictState
                BaseRefName = [string]$pr.baseRefName
                AgeText = Format-PrRelativeAge -Timestamp $commitDate -Now $now
                Dependencies = @(Get-PrMergeDependencies ([string]$pr.body))
                IsDependabot = Test-PrDependabotAuthor $pr.author
                Priority = $priority
            })
        }
    } catch {
        $message = $_.Exception.Message
        if (Test-PrGhAuthError $message) {
            $githubErrorText = "GitHub : gh non connect${eAcute} (lancez `"gh auth login`")."
        } else {
            $githubErrorText = "GitHub injoignable (v${eAcute}rifiez la connexion ou `"gh auth status`")."
        }
    }

    # Header: short SHA of main and its CI state.
    $mainShort = if ($mainSha -and $mainSha.Length -ge 7) { $mainSha.Substring(0, 7) } else { 'inconnu' }
    $mainCiLabel = Format-PrCiLabel $mainSummary
    $mainColor = switch ($mainSummary.State) {
        'green' { 'Green' }
        'red' { 'Red' }
        default { 'Yellow' }
    }
    & $addLine "main $mainShort | $mainCiLabel" $mainColor

    foreach ($warn in $warnings) {
        & $addLine $warn.Text $warn.Color
    }
    if ($githubErrorText) {
        & $addLine $githubErrorText 'Red'
    }

    $formatPrLine = {
        param($Entry)
        $draftLabel = if ($Entry.IsDraft) { 'brouillon' } else { "pr${eCircumflex}te" }
        $parts = [System.Collections.Generic.List[string]]::new()
        $parts.Add("#$($Entry.Number) $($Entry.ShortTitle)")
        $parts.Add($draftLabel)
        $parts.Add((Format-PrCiLabel $Entry.CiSummary))
        if ($Entry.ConflictState -eq 'conflicting') {
            $parts.Add('conflit')
        } elseif ($Entry.ConflictState -eq 'unknown') {
            $parts.Add('conflit inconnu')
        } elseif ($Entry.ConflictState -eq 'other-base') {
            $parts.Add("base $($Entry.BaseRefName)")
        }
        $parts.Add($Entry.AgeText)
        $deps = @($Entry.Dependencies)
        if ($deps.Count -gt 0) {
            $parts.Add('ne pas fusionner avant ' + ($deps -join ', '))
        }
        $color = if ($Entry.Priority -eq 0) {
            'Red'
        } elseif ($Entry.Priority -eq 3) {
            'Green'
        } else {
            'Yellow'
        }
        [pscustomobject]@{
            Text = '  ' + ($parts -join ' | ')
            Color = $color
        }
    }

    & $addLine '' ''
    if (-not $githubAvailable) {
        & $addLine 'PR ouvertes : inconnu (GitHub indisponible).' 'Yellow'
    } else {
        $regularPrs = @($prEntries | Where-Object { -not $_.IsDependabot } | Sort-Object Priority, Number)
        $dependabotPrs = @($prEntries | Where-Object { $_.IsDependabot } | Sort-Object Priority, Number)

        if ($regularPrs.Count -eq 0 -and $dependabotPrs.Count -eq 0) {
            & $addLine 'Aucune PR ouverte.' 'DarkGray'
        } else {
            if ($regularPrs.Count -gt 0) {
                & $addLine "PR ouvertes ($($regularPrs.Count))" 'Cyan'
                foreach ($entry in $regularPrs) {
                    $formatted = & $formatPrLine $entry
                    & $addLine $formatted.Text $formatted.Color
                }
            } else {
                & $addLine 'PR ouvertes (0)' 'Cyan'
                & $addLine '  Aucune.' 'DarkGray'
            }
            if ($dependabotPrs.Count -gt 0) {
                & $addLine '' ''
                & $addLine "Dependabot ($($dependabotPrs.Count))" 'Cyan'
                foreach ($entry in $dependabotPrs) {
                    $formatted = & $formatPrLine $entry
                    & $addLine $formatted.Text $formatted.Color
                }
            }
        }
    }

    # Local worktrees needing attention.
    & $addLine '' ''
    try {
        $worktrees = @(Get-PrWorktreeAttention -Root $root -OriginMainSha $localOriginMainSha `
            -HasGitHubPrs $githubAvailable -OpenPrBranches $openPrBranches)
        if ($worktrees.Count -eq 0) {
            & $addLine "Worktrees locaux ${aGrave} traiter (0)" 'Cyan'
            & $addLine '  Tous les worktrees sont propres.' 'DarkGray'
        } else {
            & $addLine "Worktrees locaux ${aGrave} traiter ($($worktrees.Count))" 'Cyan'
            foreach ($wt in $worktrees) {
                $wtColor = if ($wt.Unreadable) { 'Red' } else { 'Yellow' }
                & $addLine ("  $($wt.Label) | " + ($wt.Reasons -join ', ')) $wtColor
            }
        }
    } catch {
        & $addLine 'Worktrees locaux : inconnu (impossible de lister les worktrees).' 'Red'
    }

    foreach ($line in $outputLines) {
        if ($line.Color) {
            Write-Host $line.Text -ForegroundColor $line.Color
        } else {
            Write-Host $line.Text
        }
    }

    if ($Copy) {
        $plainText = (@($outputLines | ForEach-Object { $_.Text }) -join [Environment]::NewLine)
        try {
            Set-PrClipboard -Text $plainText
            Write-Host "Copi${eAcute} dans le presse-papiers." -ForegroundColor DarkGray
        } catch {
            Write-Host "Attention : impossible de copier dans le presse-papiers." -ForegroundColor Yellow
        }
    }
}
