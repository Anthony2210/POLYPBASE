# Dot-source this file to load Show-WorkDay without running it.

# Build French labels from Unicode code points so Windows PowerShell 5.1 reads
# this ASCII source identically regardless of BOM or system code page.
$script:WorkDayLabelMerged = "Fusionn$([char]0x00E9)"
$script:WorkDayLabelInProgress = 'En cours'
$script:WorkDayFooterHours = "Heures : $([char]0x00E0) compl$([char]0x00E9)ter"
$script:WorkDayEmptyDay = "Aucune activit$([char]0x00E9) GitHub enregistr$([char]0x00E9)e pour cette journ$([char]0x00E9)e."
$script:WorkDayEmptyPeriod = "Aucune activit$([char]0x00E9) GitHub enregistr$([char]0x00E9)e pour cette p$([char]0x00E9)riode."
$script:WorkDayCopiedNotice = "Copi$([char]0x00E9) dans le presse-papiers."
$script:WorkDayRoot = Split-Path -Parent $PSScriptRoot

function Get-WorkDayProperty {
    param($Object, [string]$Name)

    if ($null -eq $Object) { return $null }
    $prop = $Object.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $null }
    return $prop.Value
}

function Get-WorkDayTimeZone {
    # PowerShell 7 on Linux/Windows accepts IANA IDs; Windows PowerShell 5.1
    # uses Windows timezone IDs where 'Romance Standard Time' is Europe/Paris.
    foreach ($id in @('Europe/Paris', 'Romance Standard Time')) {
        try {
            return [TimeZoneInfo]::FindSystemTimeZoneById($id)
        } catch [TimeZoneNotFoundException] {
            continue
        }
    }
    throw 'Could not load the Europe/Paris time zone.'
}

function Get-WorkDayNowUtc {
    return [DateTimeOffset]::UtcNow
}

function Get-WorkDayCurrentDate {
    param([TimeZoneInfo]$TimeZone)

    $parisNow = [TimeZoneInfo]::ConvertTime((Get-WorkDayNowUtc), $TimeZone)
    if ($parisNow.Hour -lt 5) {
        return $parisNow.Date.AddDays(-1)
    }
    return $parisNow.Date
}

function ConvertTo-WorkDayDate {
    param([string]$Value, [string]$ParameterName)

    $parsed = [DateTime]::MinValue
    $ok = [DateTime]::TryParseExact(
        $Value,
        'yyyy-MM-dd',
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::None,
        [ref]$parsed
    )
    if (-not $ok) {
        throw "Invalid -$ParameterName value '$Value'. Use YYYY-MM-DD (for example 2026-12-30)."
    }
    return $parsed.Date
}

function Get-WorkDayWindow {
    param([DateTime]$FromDate, [DateTime]$ToDate, [TimeZoneInfo]$TimeZone)

    # A work-day starts at 05:00 Europe/Paris (inclusive) and ends at 05:00 the
    # next day (exclusive), so late-night work before 05:00 counts on the day
    # before. 05:00 is outside both EU DST transitions (02:00/03:00).
    $startLocal = [DateTime]::new($FromDate.Year, $FromDate.Month, $FromDate.Day, 5, 0, 0, [DateTimeKind]::Unspecified)
    $endDay = $ToDate.AddDays(1)
    $endLocal = [DateTime]::new($endDay.Year, $endDay.Month, $endDay.Day, 5, 0, 0, [DateTimeKind]::Unspecified)
    $startUtc = [DateTimeOffset]::new($startLocal, $TimeZone.GetUtcOffset($startLocal)).ToUniversalTime()
    $endUtc = [DateTimeOffset]::new($endLocal, $TimeZone.GetUtcOffset($endLocal)).ToUniversalTime()
    return [pscustomobject]@{
        StartUtc = $startUtc
        EndUtc   = $endUtc
    }
}

function ConvertTo-WorkDayUtc {
    param($Value)

    if ($null -eq $Value) { return $null }
    if ($Value -is [DateTimeOffset]) {
        return $Value.ToUniversalTime()
    }
    # PowerShell 7 ConvertFrom-Json turns ISO-8601 strings into [DateTime];
    # Windows PowerShell 5.1 keeps them as [string]. Handle both explicitly so
    # UTC offsets are never dropped through culture-dependent stringification.
    if ($Value -is [DateTime]) {
        if ($Value.Kind -eq [DateTimeKind]::Unspecified) {
            throw "Timestamp '$Value' has no time zone offset."
        }
        return ([DateTimeOffset]$Value).ToUniversalTime()
    }
    $text = [string]$Value
    if ([string]::IsNullOrWhiteSpace($text)) { return $null }
    $parsed = [DateTimeOffset]::MinValue
    if ([DateTimeOffset]::TryParse(
        $text,
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::RoundtripKind,
        [ref]$parsed
    )) {
        return $parsed.ToUniversalTime()
    }
    throw "Could not parse timestamp '$text'."
}

function Format-WorkDayGhError {
    param([int]$ExitCode, [string]$Stderr, [string]$Stdout)

    $combined = (($Stderr, $Stdout) -join "`n").Trim()
    if ($combined -match '(?i)gh auth login|not logged into|to get started with github cli|authentication required|requires authentication|bad credentials|http 401|no oauth token|token.*expired') {
        return "gh n'est pas connect$([char]0x00E9) $([char]0x00E0) GitHub. Ex$([char]0x00E9)cutez `"gh auth login`" puis r$([char]0x00E9)essayez."
    }
    if ($combined -match '(?i)error connecting to|no such host|could not resolve host|dial tcp|connection refused|connection reset|network is unreachable|host is unreachable|no route to host|i/o timeout|tls handshake timeout|context deadline exceeded|temporary failure in name resolution|getaddrinfo|wsarecv|wsasend|unexpected eof|:\s*eof\b') {
        return "GitHub est inaccessible (erreur r$([char]0x00E9)seau). V$([char]0x00E9)rifiez la connexion puis r$([char]0x00E9)essayez."
    }
    return "Impossible de lire les donn$([char]0x00E9)es GitHub (code de sortie $ExitCode)."
}

function Invoke-WorkDayTool {
    param([string]$Tool, [string]$Label, [string[]]$Arguments)

    # Keep redirected native stderr from becoming a terminating error in 5.1,
    # and always rely on $LASTEXITCODE.
    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = 'Continue'
    $command = Get-Command $Tool -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        if ($Tool -eq 'gh') {
            throw 'GitHub CLI (gh) est introuvable sur PATH.'
        }
        throw "$Tool est introuvable sur PATH."
    }
    $stderrPath = [IO.Path]::GetTempFileName()
    try {
        $output = & $command @Arguments 2> $stderrPath
        $code = $LASTEXITCODE
    } finally {
        $stderrText = (@(Get-Content -LiteralPath $stderrPath -ErrorAction SilentlyContinue) -join "`n").Trim()
        Remove-Item -LiteralPath $stderrPath -ErrorAction SilentlyContinue
    }
    if ($code -ne 0) {
        if ($Tool -eq 'gh') {
            throw (Format-WorkDayGhError -ExitCode $code -Stderr $stderrText -Stdout (@($output) -join "`n"))
        }
        throw "$Label a $([char]0x00E9)chou$([char]0x00E9) (code de sortie $code)."
    }
    return $output
}

function Get-WorkDayRepository {
    $remoteLines = @(Invoke-WorkDayTool git "Lecture du d$([char]0x00E9)p$([char]0x00F4)t origin" @('-C', $script:WorkDayRoot, 'remote', 'get-url', 'origin'))
    $remote = ($remoteLines -join "`n").Trim()
    if ($remote -imatch '\A(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?\z') {
        return $Matches[1]
    }
    $json = (Invoke-WorkDayTool gh 'Resolve origin repository' @('repo', 'view', $remote, '--json', 'nameWithOwner')) -join "`n"
    $parsed = $json | ConvertFrom-Json -ErrorAction Stop
    $slug = Get-WorkDayProperty $parsed 'nameWithOwner'
    if ([string]::IsNullOrWhiteSpace($slug)) {
        throw "Impossible de d$([char]0x00E9)terminer le d$([char]0x00E9)p$([char]0x00F4)t GitHub."
    }
    return $slug
}

function Invoke-WorkDayGraphql {
    param([string]$Query, [hashtable]$Variables)

    $argsList = [System.Collections.Generic.List[string]]::new()
    $argsList.Add('api')
    $argsList.Add('graphql')
    $argsList.Add('-f')
    $argsList.Add("query=$Query")
    foreach ($key in ($Variables.Keys | Sort-Object)) {
        $value = $Variables[$key]
        if ($null -eq $value) { continue }
        if ($value -is [int]) {
            $argsList.Add('-F')
            $argsList.Add("$key=$value")
        } else {
            $argsList.Add('-f')
            $argsList.Add("$key=$value")
        }
    }
    $raw = (Invoke-WorkDayTool gh 'Read GitHub GraphQL' $argsList.ToArray()) -join "`n"
    if ([string]::IsNullOrWhiteSpace($raw)) {
        throw "R$([char]0x00E9)ponse GitHub vide."
    }
    $parsed = $raw | ConvertFrom-Json -ErrorAction Stop
    $errors = @(Get-WorkDayProperty $parsed 'errors' | Where-Object { $null -ne $_ })
    if ($errors.Count -gt 0) {
        $firstMessage = [string](Get-WorkDayProperty $errors[0] 'message')
        if ($firstMessage -match '(?i)bad credentials|authentication|unauthorized') {
            throw (Format-WorkDayGhError -ExitCode 1 -Stderr $firstMessage -Stdout '')
        }
        throw "GitHub a renvoy$([char]0x00E9) une erreur GraphQL."
    }
    return $parsed
}

function Test-WorkDayDependabot {
    param($Author)

    if ($null -eq $Author) { return $false }
    $login = [string](Get-WorkDayProperty $Author 'login')
    if ([string]::IsNullOrWhiteSpace($login)) { return $false }
    $lower = $login.ToLowerInvariant()
    if ($lower -in @('dependabot[bot]', 'app/dependabot')) { return $true }
    $typeName = [string](Get-WorkDayProperty $Author '__typename')
    if ($lower -eq 'dependabot' -and ($typeName -eq 'Bot' -or [string]::IsNullOrWhiteSpace($typeName))) {
        return $true
    }
    return $false
}

function Format-WorkDayTitle {
    param([string]$Title)

    $singleLine = ([string]$Title -replace '\s+', ' ').Trim()
    $stripped = ($singleLine -replace '^(?:feat|fix|perf|refactor|test|docs|ci|build|chore|revert|style)(?:\([^)]+\))?!?\s*:\s*', '').Trim()
    if ([string]::IsNullOrWhiteSpace($stripped)) {
        return $singleLine
    }
    return $stripped
}

function Get-WorkDayMergedPullRequests {
    param([string]$Owner, [string]$Name, [DateTimeOffset]$StartUtc, [DateTimeOffset]$EndUtc)

    $query = @'
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      states: [MERGED]
      first: 100
      after: $endCursor
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        mergedAt
        updatedAt
        author { __typename login }
      }
    }
  }
}
'@
    $results = [System.Collections.Generic.List[object]]::new()
    $cursor = $null
    $seenCursors = @{}
    while ($true) {
        $vars = @{ owner = $Owner; name = $Name }
        if ($null -ne $cursor) { $vars['endCursor'] = $cursor }
        $page = Invoke-WorkDayGraphql -Query $query -Variables $vars
        $data = Get-WorkDayProperty $page 'data'
        $repo = Get-WorkDayProperty $data 'repository'
        $connection = Get-WorkDayProperty $repo 'pullRequests'
        if ($null -eq $connection) { break }

        $stopAfterPage = $false
        foreach ($node in @(Get-WorkDayProperty $connection 'nodes' | Where-Object { $null -ne $_ })) {
            $updatedAt = ConvertTo-WorkDayUtc (Get-WorkDayProperty $node 'updatedAt')
            if ($null -ne $updatedAt -and $updatedAt -lt $StartUtc) {
                # Results are sorted by UPDATED_AT DESC and mergedAt <= updatedAt,
                # so no later entry can have mergedAt >= StartUtc.
                $stopAfterPage = $true
                break
            }
            $mergedAt = ConvertTo-WorkDayUtc (Get-WorkDayProperty $node 'mergedAt')
            if ($null -ne $mergedAt -and $mergedAt -ge $StartUtc -and $mergedAt -lt $EndUtc) {
                $results.Add([pscustomobject]@{
                    Number       = [int](Get-WorkDayProperty $node 'number')
                    Title        = [string](Get-WorkDayProperty $node 'title')
                    SortKey      = $mergedAt
                    IsDependabot = Test-WorkDayDependabot (Get-WorkDayProperty $node 'author')
                })
            }
        }
        if ($stopAfterPage) { break }

        $pageInfo = Get-WorkDayProperty $connection 'pageInfo'
        $hasNext = [bool](Get-WorkDayProperty $pageInfo 'hasNextPage')
        $nextCursor = [string](Get-WorkDayProperty $pageInfo 'endCursor')
        if (-not $hasNext -or [string]::IsNullOrWhiteSpace($nextCursor) -or $seenCursors.ContainsKey($nextCursor)) {
            break
        }
        $seenCursors[$nextCursor] = $true
        $cursor = $nextCursor
    }
    return @($results | Sort-Object SortKey, Number)
}

function Find-WorkDayCommitInWindow {
    param(
        [string]$Owner,
        [string]$Name,
        [int]$Number,
        $InitialCommits,
        [DateTimeOffset]$StartUtc,
        [DateTimeOffset]$EndUtc
    )

    $latestMatch = $null
    $commitsConnection = $InitialCommits
    $seenCursors = @{}
    $moreQuery = @'
query($owner: String!, $name: String!, $number: Int!, $beforeCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 100, before: $beforeCursor) {
        pageInfo { hasPreviousPage startCursor }
        nodes {
          commit { committedDate authoredDate }
        }
      }
    }
  }
}
'@
    while ($null -ne $commitsConnection) {
        foreach ($entry in @(Get-WorkDayProperty $commitsConnection 'nodes' | Where-Object { $null -ne $_ })) {
            $commit = Get-WorkDayProperty $entry 'commit'
            if ($null -eq $commit) { continue }
            $rawDate = Get-WorkDayProperty $commit 'committedDate'
            if ($null -eq $rawDate) {
                $rawDate = Get-WorkDayProperty $commit 'authoredDate'
            }
            $commitUtc = ConvertTo-WorkDayUtc $rawDate
            if ($null -ne $commitUtc -and $commitUtc -ge $StartUtc -and $commitUtc -lt $EndUtc) {
                if ($null -eq $latestMatch -or $commitUtc -gt $latestMatch) {
                    $latestMatch = $commitUtc
                }
            }
        }
        if ($null -ne $latestMatch) {
            return $latestMatch
        }

        $pageInfo = Get-WorkDayProperty $commitsConnection 'pageInfo'
        $hasPrev = [bool](Get-WorkDayProperty $pageInfo 'hasPreviousPage')
        $prevCursor = [string](Get-WorkDayProperty $pageInfo 'startCursor')
        if (-not $hasPrev -or [string]::IsNullOrWhiteSpace($prevCursor) -or $seenCursors.ContainsKey($prevCursor)) {
            break
        }
        $seenCursors[$prevCursor] = $true
        $page = Invoke-WorkDayGraphql -Query $moreQuery -Variables @{
            owner        = $Owner
            name         = $Name
            number       = $Number
            beforeCursor = $prevCursor
        }
        $data = Get-WorkDayProperty $page 'data'
        $repo = Get-WorkDayProperty $data 'repository'
        $pr = Get-WorkDayProperty $repo 'pullRequest'
        $commitsConnection = Get-WorkDayProperty $pr 'commits'
    }
    return $latestMatch
}

function Get-WorkDayOpenPullRequests {
    param([string]$Owner, [string]$Name, [DateTimeOffset]$StartUtc, [DateTimeOffset]$EndUtc)

    $query = @'
query($owner: String!, $name: String!, $endCursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(
      states: [OPEN]
      first: 100
      after: $endCursor
      orderBy: { field: UPDATED_AT, direction: DESC }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        updatedAt
        author { __typename login }
        commits(last: 100) {
          pageInfo { hasPreviousPage startCursor }
          nodes {
            commit { committedDate authoredDate }
          }
        }
      }
    }
  }
}
'@
    $results = [System.Collections.Generic.List[object]]::new()
    $cursor = $null
    $seenCursors = @{}
    while ($true) {
        $vars = @{ owner = $Owner; name = $Name }
        if ($null -ne $cursor) { $vars['endCursor'] = $cursor }
        $page = Invoke-WorkDayGraphql -Query $query -Variables $vars
        $data = Get-WorkDayProperty $page 'data'
        $repo = Get-WorkDayProperty $data 'repository'
        $connection = Get-WorkDayProperty $repo 'pullRequests'
        if ($null -eq $connection) { break }

        $stopAfterPage = $false
        foreach ($node in @(Get-WorkDayProperty $connection 'nodes' | Where-Object { $null -ne $_ })) {
            $updatedAt = ConvertTo-WorkDayUtc (Get-WorkDayProperty $node 'updatedAt')
            if ($null -ne $updatedAt -and $updatedAt -lt $StartUtc) {
                $stopAfterPage = $true
                break
            }
            $number = [int](Get-WorkDayProperty $node 'number')
            $matchUtc = Find-WorkDayCommitInWindow `
                -Owner $Owner `
                -Name $Name `
                -Number $number `
                -InitialCommits (Get-WorkDayProperty $node 'commits') `
                -StartUtc $StartUtc `
                -EndUtc $EndUtc
            if ($null -ne $matchUtc) {
                $results.Add([pscustomobject]@{
                    Number       = $number
                    Title        = [string](Get-WorkDayProperty $node 'title')
                    SortKey      = $matchUtc
                    IsDependabot = Test-WorkDayDependabot (Get-WorkDayProperty $node 'author')
                })
            }
        }
        if ($stopAfterPage) { break }

        $pageInfo = Get-WorkDayProperty $connection 'pageInfo'
        $hasNext = [bool](Get-WorkDayProperty $pageInfo 'hasNextPage')
        $nextCursor = [string](Get-WorkDayProperty $pageInfo 'endCursor')
        if (-not $hasNext -or [string]::IsNullOrWhiteSpace($nextCursor) -or $seenCursors.ContainsKey($nextCursor)) {
            break
        }
        $seenCursors[$nextCursor] = $true
        $cursor = $nextCursor
    }
    return @($results | Sort-Object SortKey, Number)
}

function Format-WorkDayGroupLines {
    param([string]$Heading, [object[]]$Items)

    $itemsList = @($Items | Where-Object { $null -ne $_ })
    if ($itemsList.Count -eq 0) { return @() }

    $lines = [System.Collections.Generic.List[string]]::new()
    $lines.Add($Heading)
    $dependabotCount = 0
    foreach ($item in $itemsList) {
        if ($item.IsDependabot) {
            $dependabotCount++
            continue
        }
        $cleanTitle = Format-WorkDayTitle $item.Title
        $lines.Add("- $cleanTitle (#$($item.Number))")
    }
    if ($dependabotCount -gt 0) {
        $lines.Add("- $dependabotCount PR Dependabot")
    }
    return $lines.ToArray()
}

function Set-WorkDayClipboard {
    param([string]$Text)

    $cmd = Get-Command Set-Clipboard -ErrorAction SilentlyContinue
    if ($null -eq $cmd) {
        throw 'Set-Clipboard est indisponible dans cette session PowerShell.'
    }
    Set-Clipboard -Value $Text -ErrorAction Stop
}

function Show-WorkDay {
    <#
    .SYNOPSIS
    List the GitHub pull request work for a day or period in Europe/Paris time.

    .DESCRIPTION
    Read-only summary of pull requests merged ("Fusionne") and open pull requests
    with commits ("En cours") in the selected Europe/Paris work-day window, where
    work before 05:00 counts toward the previous day. Dependabot PRs are grouped
    on one count line per section. The "Mis en ligne" section is omitted because
    Polypbase deployments run over SSH (deploy/deploy_vm.ps1) and leave no proof
    in Git or GitHub. Hours are never estimated; output ends with
    "Heures : a completer".

    .PARAMETER Date
    Single work-day to inspect, formatted as YYYY-MM-DD (default: today).

    .PARAMETER From
    Start date of a period, formatted as YYYY-MM-DD (inclusive).

    .PARAMETER To
    End date of a period, formatted as YYYY-MM-DD (inclusive; default: today).

    .PARAMETER Copy
    Copy the plain-text summary (no local paths, no person names) to the clipboard.

    .EXAMPLE
    Show-WorkDay

    .EXAMPLE
    Show-WorkDay -Date 2026-12-30 -Copy

    .EXAMPLE
    Show-WorkDay -From 2026-12-28 -To 2026-12-30
    #>
    [CmdletBinding(DefaultParameterSetName = 'SingleDay')]
    param(
        [Parameter(Position = 0, ParameterSetName = 'SingleDay')]
        [string]$Date,

        [Parameter(Mandatory, ParameterSetName = 'Period')]
        [string]$From,

        [Parameter(ParameterSetName = 'Period')]
        [string]$To,

        [switch]$Copy
    )

    $timeZone = Get-WorkDayTimeZone
    $today = Get-WorkDayCurrentDate -TimeZone $timeZone
    if ($PSCmdlet.ParameterSetName -eq 'Period') {
        $fromDate = ConvertTo-WorkDayDate -Value $From -ParameterName 'From'
        $toDate = if ([string]::IsNullOrWhiteSpace($To)) {
            $today
        } else {
            ConvertTo-WorkDayDate -Value $To -ParameterName 'To'
        }
        if ($fromDate -gt $toDate) {
            throw "La date -From ($($fromDate.ToString('yyyy-MM-dd'))) doit $([char]0x00EA)tre ant$([char]0x00E9)rieure ou $([char]0x00E9)gale $([char]0x00E0) -To ($($toDate.ToString('yyyy-MM-dd')))."
        }
    } else {
        $targetDay = if ([string]::IsNullOrWhiteSpace($Date)) {
            $today
        } else {
            ConvertTo-WorkDayDate -Value $Date -ParameterName 'Date'
        }
        $fromDate = $targetDay
        $toDate = $targetDay
    }

    $window = Get-WorkDayWindow -FromDate $fromDate -ToDate $toDate -TimeZone $timeZone
    $repository = Get-WorkDayRepository
    $owner, $name = $repository -split '/', 2

    # Deployments run via SSH (deploy/deploy_vm.ps1) and create no Git tag,
    # GitHub Deployment, or GitHub Release, so "Mis en ligne" cannot be proved
    # from Git or GitHub and is intentionally omitted.
    $merged = @(Get-WorkDayMergedPullRequests -Owner $owner -Name $name -StartUtc $window.StartUtc -EndUtc $window.EndUtc)
    $inProgress = @(Get-WorkDayOpenPullRequests -Owner $owner -Name $name -StartUtc $window.StartUtc -EndUtc $window.EndUtc)

    $isSingleDay = ($fromDate -eq $toDate)
    $header = if ($isSingleDay) {
        "Travail du $($fromDate.ToString('yyyy-MM-dd'))"
    } else {
        "Travail du $($fromDate.ToString('yyyy-MM-dd')) au $($toDate.ToString('yyyy-MM-dd'))"
    }

    $blocks = [System.Collections.Generic.List[string]]::new()
    $blocks.Add($header)

    $mergedLines = @(Format-WorkDayGroupLines -Heading $script:WorkDayLabelMerged -Items $merged)
    if ($mergedLines.Count -gt 0) {
        $blocks.Add(($mergedLines -join [Environment]::NewLine))
    }

    $inProgressLines = @(Format-WorkDayGroupLines -Heading $script:WorkDayLabelInProgress -Items $inProgress)
    if ($inProgressLines.Count -gt 0) {
        $blocks.Add(($inProgressLines -join [Environment]::NewLine))
    }

    if ($mergedLines.Count -eq 0 -and $inProgressLines.Count -eq 0) {
        $emptyMessage = if ($isSingleDay) { $script:WorkDayEmptyDay } else { $script:WorkDayEmptyPeriod }
        $blocks.Add($emptyMessage)
    }

    $blocks.Add($script:WorkDayFooterHours)
    $report = $blocks -join ([Environment]::NewLine + [Environment]::NewLine)

    if ($Copy) {
        Set-WorkDayClipboard -Text $report
    }
    Write-Output $report
    if ($Copy) {
        Write-Host $script:WorkDayCopiedNotice
    }
}
