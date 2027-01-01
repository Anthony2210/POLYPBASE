# Dot-source this file to load Test-PrTogether and Update-PrBranch without running them.
# It also loads the shared helpers of pr_tools.ps1 (Git, GitHub, worktrees) and
# work_day.ps1 (French GitHub error messages) from the same folder.

. (Join-Path $PSScriptRoot 'pr_tools.ps1')
. (Join-Path $PSScriptRoot 'work_day.ps1')

$script:PrAssemblyDecisionsPath = 'docs/DECISIONS.md'
$script:PrAssemblyMaxSummaryLines = 15
$script:PrAssemblyOnWindows = [IO.Path]::DirectorySeparatorChar -eq '\'
# Throwaway assembly commits are never pushed: give them a neutral identity and
# never ask for a signature, so a local signing setup cannot block the test.
$script:PrAssemblyGitIdentity = @(
    '-c', 'user.name=pr-assembly', '-c', 'user.email=pr-assembly@localhost.invalid', '-c', 'commit.gpgsign=false'
)
# Conflicts are always written with the base section, and no recorded
# resolution is replayed, so the DECISIONS.md resolution sees the real conflict.
$script:PrAssemblyMergeConfig = @('-c', 'merge.conflictStyle=diff3', '-c', 'rerere.enabled=false')
# Isolated SQLite Django environment from docs/operations/development-qa.md.
# A $null value removes the variable for the child process only.
$script:PrAssemblyDjangoEnvironment = [ordered]@{
    PYTHON_DOTENV_DISABLED = '1'
    POLYPBASE_TEST_POSTGRES = '0'
    POLYPBASE_DEMO = '0'
    DJANGO_DEBUG = '1'
    EMAIL_BACKEND = 'django.core.mail.backends.locmem.EmailBackend'
    EMAIL_DELIVERY_ENABLED = '0'
    PYTHONDONTWRITEBYTECODE = '1'
    POSTGRES_DB = $null
}

function Get-PrAssemblyText {
    param([string]$Text)

    # Keep this source ASCII so Windows PowerShell 5.1 reads it identically
    # regardless of BOM or code page: accents are written as {e}, {a}, ...
    foreach ($pair in @(
        @('{E}', 0x00C9), @('{eg}', 0x00E8), @('{ec}', 0x00EA), @('{e}', 0x00E9), @('{a}', 0x00E0),
        @('{o}', 0x00F4), @('{c}', 0x00E7), @('{u}', 0x00F9), @('{i}', 0x00EE)
    )) {
        $Text = $Text.Replace([string]$pair[0], [string][char]$pair[1])
    }
    return $Text
}

function Write-PrAssemblyLog {
    param([string]$LogPath, [string[]]$Lines)

    if (-not $LogPath) { return }
    $text = (@($Lines) -join [Environment]::NewLine) + [Environment]::NewLine
    [IO.File]::AppendAllText($LogPath, $text, [Text.UTF8Encoding]::new($false))
}

function New-PrAssemblyLogPath {
    $name = 'polypbase-pr-together-{0}-{1}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), ([guid]::NewGuid().ToString('N').Substring(0, 4))
    $path = Join-Path ([IO.Path]::GetTempPath()) $name
    [IO.File]::WriteAllText($path, '', [Text.UTF8Encoding]::new($false))
    return $path
}

function Invoke-PrAssemblyGh {
    param([string]$Label, [string[]]$Arguments, [int]$Number = 0)

    try {
        return Invoke-PrTool gh $Label $Arguments
    } catch [System.Management.Automation.CommandNotFoundException] {
        throw 'GitHub CLI (gh) est introuvable sur PATH.'
    } catch {
        $message = $_.Exception.Message
        if ($Number -gt 0 -and $message -match '(?i)could not resolve to a pullrequest|no pull requests? found') {
            throw ((Get-PrAssemblyText 'La PR #{0} est introuvable sur GitHub.') -f $Number)
        }
        $code = 1
        if ($message -match 'exit (-?\d+)') { $code = [int]$Matches[1] }
        $french = Format-WorkDayGhError -ExitCode $code -Stderr $message -Stdout ''
        if ($french.StartsWith('Impossible de lire')) {
            $french = (Get-PrAssemblyText 'GitHub a refus{e} la commande (code de sortie {0}) : {1}') -f $code, $message
        }
        throw $french
    }
}

function Get-PrAssemblyRepository {
    param([string]$Root)

    $remote = Invoke-PrTool git 'Read origin' @('-C', $Root, 'remote', 'get-url', 'origin')
    $json = Invoke-PrAssemblyGh 'Resolve origin repository' @('repo', 'view', [string]$remote, '--json', 'nameWithOwner')
    $parsed = (@($json) -join "`n") | ConvertFrom-Json -ErrorAction Stop
    $slug = [string](Get-WorkDayProperty $parsed 'nameWithOwner')
    if (-not $slug) { throw (Get-PrAssemblyText 'Impossible de d{e}terminer le d{e}p{o}t GitHub.') }
    return $slug
}

function Get-PrAssemblyPullRequest {
    param([string]$Repository, [int]$Number)

    $json = Invoke-PrAssemblyGh "Read PR #$Number" @(
        'pr', 'view', "$Number", '--repo', $Repository,
        '--json', 'number,title,state,baseRefName,headRefName,headRefOid,isCrossRepository'
    ) -Number $Number
    $pr = (@($json) -join "`n") | ConvertFrom-Json -ErrorAction Stop
    if ([string](Get-WorkDayProperty $pr 'headRefOid') -notmatch '^[a-f0-9]{40}$') {
        throw ((Get-PrAssemblyText 'La PR #{0} n''a pas de t{e}te valide sur GitHub.') -f $Number)
    }
    return $pr
}

function Assert-PrAssemblyOpen {
    param($Pr, [int]$Number)

    $state = [string](Get-WorkDayProperty $Pr 'state')
    if ($state -eq 'MERGED') { throw ((Get-PrAssemblyText 'La PR #{0} est d{e}j{a} fusionn{e}e.') -f $Number) }
    if ($state -ne 'OPEN') { throw ((Get-PrAssemblyText 'La PR #{0} est ferm{e}e.') -f $Number) }
    if ([string](Get-WorkDayProperty $Pr 'baseRefName') -cne 'main') {
        throw ((Get-PrAssemblyText 'La PR #{0} ne cible pas main.') -f $Number)
    }
}

function Invoke-PrAssemblyFetch {
    param([string]$Path, [string[]]$Refspecs = @())

    try {
        Invoke-PrTool git 'Fetch origin' (@('-C', $Path, 'fetch', '--quiet', 'origin') + $Refspecs) | Out-Null
    } catch {
        throw (Get-PrAssemblyText 'git fetch a {e}chou{e} : r{e}seau indisponible ou acc{e}s {a} origin refus{e}. V{e}rifiez la connexion puis r{e}essayez.')
    }
}

function Get-PrAssemblyWorktrees {
    param([string]$Root)

    $listing = Invoke-PrTool git 'List worktrees' @('-C', $Root, '-c', 'core.quotePath=false', 'worktree', 'list', '--porcelain')
    foreach ($block in ((@($listing) -join "`n") -split "`n`n")) {
        $lines = @($block -split "`n")
        $worktreeLine = @($lines | Where-Object { $_ -cmatch '^worktree ' })
        if ($worktreeLine.Count -eq 0) { continue }
        $branchLine = @($lines | Where-Object { $_ -cmatch '^branch refs/heads/' })
        [pscustomobject]@{
            Path = $worktreeLine[0].Substring(9)
            Branch = if ($branchLine.Count -gt 0) { $branchLine[0].Substring(18) } else { '' }
            Prunable = [bool]@($lines | Where-Object { $_ -cmatch '^prunable( |$)' }).Count
        }
    }
}

function Test-PrAssemblySamePath {
    param([string]$Left, [string]$Right)

    if (-not $Left -or -not $Right) { return $false }
    $a = [IO.Path]::GetFullPath($Left).TrimEnd('\', '/')
    $b = [IO.Path]::GetFullPath($Right).TrimEnd('\', '/')
    if ($script:PrAssemblyOnWindows) { return $a -ieq $b }
    return $a -ceq $b
}

function Get-PrAssemblyUnmergedFiles {
    param([string]$Path)

    @(Invoke-PrTool git 'List conflicts' @('-C', $Path, '-c', 'core.quotePath=false', 'diff', '--name-only', '--diff-filter=U') |
        Where-Object { $_ })
}

function Resolve-PrAssemblyDecisions {
    <#
    .SYNOPSIS
    Resolve a diff3-style conflict in docs/DECISIONS.md by keeping the rows of both sides.

    .DESCRIPTION
    Each conflict block may only add rows on either side: when a side changed or
    removed a row of the common base, the file is left untouched and Resolved is
    false. The result must contain no conflict marker and no exact duplicate
    table row. The file keeps its line endings.
    #>
    param([string]$Path)

    $fail = {
        param([string]$Reason)
        [pscustomobject]@{ Resolved = $false; Reason = $Reason; AddedLines = 0 }
    }
    $text = [IO.File]::ReadAllText($Path)
    $newline = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $lines = [System.Collections.Generic.List[string]]::new([string[]][regex]::Split($text, '\r?\n'))
    $trailingNewline = $lines.Count -gt 1 -and $lines[$lines.Count - 1] -eq ''
    if ($trailingNewline) { $lines.RemoveAt($lines.Count - 1) }

    $start = '^<{7}(?: |$)'
    $baseMark = '^\|{7}(?: |$)'
    $middle = '^={7}$'
    $end = '^>{7}(?: |$)'
    $anyMarker = "$start|$baseMark|$middle|$end"

    $out = [System.Collections.Generic.List[string]]::new()
    $ours = [System.Collections.Generic.List[string]]::new()
    $base = [System.Collections.Generic.List[string]]::new()
    $theirs = [System.Collections.Generic.List[string]]::new()
    $mode = 'outside'
    $blocks = 0
    $added = 0
    foreach ($line in $lines) {
        switch ($mode) {
            'outside' {
                if ($line -match $start) {
                    $mode = 'ours'; $ours.Clear(); $base.Clear(); $theirs.Clear()
                } elseif ($line -match $anyMarker) {
                    return (& $fail (Get-PrAssemblyText 'marqueur de conflit isol{e}'))
                } else {
                    $out.Add($line)
                }
            }
            'ours' {
                if ($line -match $baseMark) { $mode = 'base' }
                elseif ($line -match $anyMarker) { return (& $fail (Get-PrAssemblyText 'conflit sans version de base')) }
                else { $ours.Add($line) }
            }
            'base' {
                if ($line -match $middle) { $mode = 'theirs' }
                elseif ($line -match $anyMarker) { return (& $fail (Get-PrAssemblyText 'conflit illisible')) }
                else { $base.Add($line) }
            }
            'theirs' {
                if ($line -match $end) {
                    foreach ($row in $base) {
                        if ($row.Trim() -and (-not $ours.Contains($row) -or -not $theirs.Contains($row))) {
                            return (& $fail (Get-PrAssemblyText 'une ligne existante a {e}t{e} modifi{e}e ou supprim{e}e, r{e}solution manuelle n{e}cessaire'))
                        }
                    }
                    $seen = [System.Collections.Generic.HashSet[string]]::new([string[]]$ours, [StringComparer]::Ordinal)
                    $out.AddRange($ours)
                    foreach ($row in $theirs) {
                        if ($row.Trim() -and $seen.Add($row)) { $out.Add($row); $added++ }
                    }
                    $blocks++
                    $mode = 'outside'
                } elseif ($line -match $anyMarker) {
                    return (& $fail (Get-PrAssemblyText 'conflit illisible'))
                } else {
                    $theirs.Add($line)
                }
            }
        }
    }
    if ($mode -ne 'outside') { return (& $fail (Get-PrAssemblyText 'conflit incomplet')) }
    if ($blocks -eq 0) { return (& $fail (Get-PrAssemblyText 'aucun bloc de conflit trouv{e}')) }

    $rows = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($line in $out) {
        if ($line -match $anyMarker) { return (& $fail (Get-PrAssemblyText 'un marqueur de conflit reste')) }
        if ($line -match '^\|' -and $line -notmatch '^\|(\s*:?-{3,}:?\s*\|)+\s*$' -and -not $rows.Add($line)) {
            $preview = $line
            if ($preview.Length -gt 60) { $preview = $preview.Substring(0, 57) + '...' }
            return (& $fail ((Get-PrAssemblyText 'ligne en double : {0}') -f $preview))
        }
    }
    $result = ($out -join $newline)
    if ($trailingNewline) { $result += $newline }
    [IO.File]::WriteAllText($Path, $result, [Text.UTF8Encoding]::new($false))
    return [pscustomobject]@{ Resolved = $true; Reason = ''; AddedLines = $added }
}

function Complete-PrAssemblyDecisionsMerge {
    param([string]$Path, [string[]]$GitConfig = @())

    # Returns '' after committing the resolved merge, or the refusal reason.
    $resolution = Resolve-PrAssemblyDecisions (Join-Path $Path $script:PrAssemblyDecisionsPath)
    if (-not $resolution.Resolved) { return $resolution.Reason }
    Invoke-PrTool git 'Stage DECISIONS.md' @('-C', $Path, 'add', '--', $script:PrAssemblyDecisionsPath) | Out-Null
    if (@(Get-PrAssemblyUnmergedFiles $Path).Count -gt 0) { return (Get-PrAssemblyText 'des conflits restent') }
    Invoke-PrTool git 'Commit the merge' (@('-C', $Path) + $GitConfig + @('commit', '--quiet', '--no-edit')) | Out-Null
    return ''
}

function Invoke-PrAssemblyNative {
    <#
    .SYNOPSIS
    Run one native command, stream its output to the log, and return the exit code and output.
    #>
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory,
        [string]$LogPath,
        [System.Collections.IDictionary]$Environment = @{}
    )

    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = 'Continue'
    $saved = @{}
    foreach ($name in @($Environment.Keys)) {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $Environment[$name], 'Process')
    }
    $collected = [System.Collections.Generic.List[string]]::new()
    $writer = $null
    $code = -1
    Push-Location -LiteralPath $WorkingDirectory
    try {
        if ($LogPath) {
            $writer = [IO.StreamWriter]::new($LogPath, $true, [Text.UTF8Encoding]::new($false))
            $writer.AutoFlush = $true
            $writer.WriteLine('> ' + ((@((Split-Path -Leaf $FilePath)) + @($Arguments)) -join ' '))
        }
        & $FilePath @Arguments 2>&1 | ForEach-Object {
            $line = [string]$_
            $collected.Add($line)
            if ($null -ne $writer) { $writer.WriteLine($line) }
        }
        $code = $LASTEXITCODE
        if ($null -ne $writer) { $writer.WriteLine("(code de sortie $code)") }
    } finally {
        if ($null -ne $writer) { $writer.Dispose() }
        Pop-Location
        foreach ($name in $saved.Keys) {
            [Environment]::SetEnvironmentVariable($name, $saved[$name], 'Process')
        }
    }
    return [pscustomobject]@{ ExitCode = $code; Output = @($collected) }
}

function Resolve-PrAssemblyTool {
    param([string]$Name)

    $candidates = @($Name)
    if ($script:PrAssemblyOnWindows -and $Name -eq 'npm') { $candidates = @('npm.cmd') }
    $command = Get-Command $candidates -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) { return $null }
    return $command.Source
}

function Get-PrAssemblyVenvPython {
    param([string]$Venv)

    if ($script:PrAssemblyOnWindows) { return (Join-Path (Join-Path $Venv 'Scripts') 'python.exe') }
    return (Join-Path (Join-Path $Venv 'bin') 'python')
}

function Test-PrAssemblySameFile {
    param([string]$Left, [string]$Right)

    if (-not (Test-Path -LiteralPath $Left -PathType Leaf) -or -not (Test-Path -LiteralPath $Right -PathType Leaf)) {
        return $false
    }
    # .NET hashing rather than Get-FileHash, whose module may not autoload in
    # Windows PowerShell 5.1 started from PowerShell 7.
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $leftHash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Left)))
        $rightHash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($Right)))
    } finally {
        $sha.Dispose()
    }
    return $leftHash -ceq $rightHash
}

function ConvertFrom-PrAssemblyLockPackages {
    param([string]$Path)

    # The root package uses an empty key, which Windows PowerShell 5.1 cannot
    # turn into a property: rename it before parsing.
    $text = [IO.File]::ReadAllText($Path) -replace '"packages"\s*:\s*\{\s*""\s*:', '"packages": { "<root>":'
    $parsed = $text | ConvertFrom-Json -ErrorAction Stop
    $packages = Get-WorkDayProperty $parsed 'packages'
    if ($null -eq $packages) { throw 'No packages section.' }
    $map = [System.Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
    foreach ($property in $packages.PSObject.Properties) {
        if ($property.Name -cne '<root>') { $map[$property.Name] = $property.Value }
    }
    return $map
}

function Test-PrAssemblyNpmInstall {
    <#
    .SYNOPSIS
    True when node_modules was installed from exactly this package-lock.json.

    .DESCRIPTION
    Compares the lock with npm's own record of the installation
    (node_modules/.package-lock.json): every installed package must match the
    lock, and every package of the lock must be installed unless it is
    optional (platform-specific packages are skipped by npm).
    #>
    param([string]$LockPath, [string]$ModulesPath)

    $hiddenPath = Join-Path $ModulesPath '.package-lock.json'
    if (-not (Test-Path -LiteralPath $hiddenPath -PathType Leaf)) { return $false }
    try {
        $lock = ConvertFrom-PrAssemblyLockPackages $LockPath
        $installed = ConvertFrom-PrAssemblyLockPackages $hiddenPath
    } catch {
        return $false
    }
    foreach ($key in $installed.Keys) {
        if (-not $lock.ContainsKey($key)) { return $false }
        foreach ($field in @('version', 'resolved', 'integrity')) {
            if ([string](Get-WorkDayProperty $lock[$key] $field) -cne [string](Get-WorkDayProperty $installed[$key] $field)) {
                return $false
            }
        }
    }
    foreach ($key in $lock.Keys) {
        if (-not $installed.ContainsKey($key) -and -not [bool](Get-WorkDayProperty $lock[$key] 'optional')) {
            return $false
        }
    }
    return $true
}

function Get-PrAssemblyInstallCandidates {
    param($State)

    # The main checkout first, then the other local worktrees.
    $paths = [System.Collections.Generic.List[string]]::new()
    $paths.Add($State.Root)
    foreach ($worktree in @(Get-PrAssemblyWorktrees $State.Root)) {
        if ($worktree.Prunable -or (Test-PrAssemblySamePath $worktree.Path $State.Tree) -or
            (Test-PrAssemblySamePath $worktree.Path $State.Root)) { continue }
        if (Test-Path -LiteralPath $worktree.Path -PathType Container) { $paths.Add($worktree.Path) }
    }
    return @($paths)
}

function New-PrAssemblyLink {
    param([string]$Path, [string]$Target)

    $type = if ($script:PrAssemblyOnWindows) { 'Junction' } else { 'SymbolicLink' }
    New-Item -ItemType $type -Path $Path -Target $Target -ErrorAction Stop | Out-Null
}

function Remove-PrAssemblyLink {
    param([string]$Path)

    # Delete the link itself, never what it points to.
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return }
    if ($item -is [IO.DirectoryInfo]) { [IO.Directory]::Delete($Path, $false) } else { [IO.File]::Delete($Path) }
}

function Remove-PrAssemblyDirectory {
    param([string]$Path)

    # Recursive delete that unlinks junctions and symbolic links instead of
    # following them, in both PowerShell editions.
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Remove-PrAssemblyLink $Path; return }
    if ($item -is [IO.DirectoryInfo]) {
        foreach ($child in $item.GetFileSystemInfos()) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                Remove-PrAssemblyLink $child.FullName
            } elseif ($child -is [IO.DirectoryInfo]) {
                Remove-PrAssemblyDirectory $child.FullName
            } else {
                $child.Attributes = [IO.FileAttributes]::Normal
                $child.Delete()
            }
        }
        $item.Delete()
    } else {
        $item.Attributes = [IO.FileAttributes]::Normal
        $item.Delete()
    }
}

function New-PrAssemblyModulesView {
    param($State, [string]$Source, [string]$Target)

    # A real node_modules folder whose packages link to the reused
    # installation: tool caches (.vite, .vitest-cache) land in the temporary
    # folder, so the reused installation is never written to.
    New-Item -ItemType Directory -Path $Target -ErrorAction Stop | Out-Null
    foreach ($entry in @(Get-ChildItem -LiteralPath $Source -Force -Directory)) {
        if ($entry.Name.StartsWith('.') -and $entry.Name -ne '.bin') { continue }
        $link = Join-Path $Target $entry.Name
        $State.Links.Add($link)
        New-PrAssemblyLink -Path $link -Target $entry.FullName
    }
}

function Install-PrAssemblyFrontend {
    param($State, [string]$LogPath)

    $npm = Resolve-PrAssemblyTool 'npm'
    $node = Resolve-PrAssemblyTool 'node'
    if (-not $npm -or -not $node) {
        return [pscustomobject]@{ Ready = $false; Mode = 'missing'; Reason = 'npm ou node introuvable'; Npm = $npm; Node = $node }
    }
    $frontend = Join-Path $State.Tree 'frontend'
    $lock = Join-Path $frontend 'package-lock.json'
    foreach ($candidate in @(Get-PrAssemblyInstallCandidates $State)) {
        $candidateFrontend = Join-Path $candidate 'frontend'
        $modules = Join-Path $candidateFrontend 'node_modules'
        if ((Test-PrAssemblySameFile $lock (Join-Path $candidateFrontend 'package-lock.json')) -and
            (Test-Path -LiteralPath $modules -PathType Container) -and (Test-PrAssemblyNpmInstall $lock $modules)) {
            Write-PrAssemblyLog $LogPath (Get-PrAssemblyText "D{e}pendances frontend r{e}utilis{e}es en lecture seule : $modules")
            New-PrAssemblyModulesView $State $modules (Join-Path $frontend 'node_modules')
            return [pscustomobject]@{ Ready = $true; Mode = 'reused'; Reason = ''; Npm = $npm; Node = $node }
        }
    }
    Write-PrAssemblyLog $LogPath (Get-PrAssemblyText 'Aucune installation frontend identique : npm ci dans la copie temporaire.')
    $result = Invoke-PrAssemblyNative $npm @('ci', '--no-audit', '--no-fund') $frontend $LogPath
    if ($result.ExitCode -ne 0) {
        return [pscustomobject]@{ Ready = $false; Mode = 'failed'; Reason = (Get-PrAssemblyText 'npm ci a {e}chou{e}'); Npm = $npm; Node = $node }
    }
    return [pscustomobject]@{ Ready = $true; Mode = 'installed'; Reason = ''; Npm = $npm; Node = $node }
}

function Install-PrAssemblyPython {
    param($State, [string]$LogPath)

    $uv = Resolve-PrAssemblyTool 'uv'
    if (-not $uv) {
        return [pscustomobject]@{ Ready = $false; Mode = 'missing'; Reason = 'uv introuvable'; Python = $null }
    }
    foreach ($candidate in @(Get-PrAssemblyInstallCandidates $State)) {
        $venv = Join-Path $candidate '.venv'
        $python = Get-PrAssemblyVenvPython $venv
        if (-not (Test-PrAssemblySameFile (Join-Path $State.Tree 'uv.lock') (Join-Path $candidate 'uv.lock')) -or
            -not (Test-PrAssemblySameFile (Join-Path $State.Tree 'pyproject.toml') (Join-Path $candidate 'pyproject.toml')) -or
            -not (Test-Path -LiteralPath $python -PathType Leaf)) { continue }
        # --check never changes the environment; --inexact tolerates extra
        # groups such as the quality tools.
        $check = Invoke-PrAssemblyNative $uv @('sync', '--frozen', '--check', '--inexact') $State.Tree $LogPath @{ UV_PROJECT_ENVIRONMENT = $venv }
        if ($check.ExitCode -eq 0) {
            Write-PrAssemblyLog $LogPath (Get-PrAssemblyText "Environnement Python r{e}utilis{e} en lecture seule : $venv")
            return [pscustomobject]@{ Ready = $true; Mode = 'reused'; Reason = ''; Python = $python }
        }
    }
    Write-PrAssemblyLog $LogPath (Get-PrAssemblyText 'Aucun environnement Python identique : uv sync dans la copie temporaire.')
    $venv = Join-Path $State.Tree '.venv'
    $result = Invoke-PrAssemblyNative $uv @('sync', '--frozen') $State.Tree $LogPath @{ UV_PROJECT_ENVIRONMENT = $venv }
    $python = Get-PrAssemblyVenvPython $venv
    if ($result.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $python -PathType Leaf)) {
        return [pscustomobject]@{ Ready = $false; Mode = 'failed'; Reason = (Get-PrAssemblyText 'uv sync a {e}chou{e}'); Python = $null }
    }
    return [pscustomobject]@{ Ready = $true; Mode = 'installed'; Reason = ''; Python = $python }
}

function Get-PrAssemblyMigrationNames {
    param([string]$BackendPath)

    $names = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $apps = Join-Path $BackendPath 'apps'
    if (-not (Test-Path -LiteralPath $apps -PathType Container)) { return , $names }
    foreach ($app in @(Get-ChildItem -LiteralPath $apps -Directory)) {
        $migrations = Join-Path $app.FullName 'migrations'
        if (-not (Test-Path -LiteralPath $migrations -PathType Container)) { continue }
        foreach ($file in @(Get-ChildItem -LiteralPath $migrations -File -Filter '*.py')) {
            [void]$names.Add($app.Name + '/' + $file.BaseName)
        }
    }
    return , $names
}

function Find-PrAssemblyMigrationDuplicates {
    <#
    .SYNOPSIS
    List migration numbers used twice in an app, except groups already on main.

    .DESCRIPTION
    main can hold historical duplicates already resolved by a merge migration;
    a group is reported only when one of its files is not in -Known.
    #>
    param([string]$BackendPath, [System.Collections.Generic.HashSet[string]]$Known = $null)

    $apps = Join-Path $BackendPath 'apps'
    if (-not (Test-Path -LiteralPath $apps -PathType Container)) { return @() }
    foreach ($app in @(Get-ChildItem -LiteralPath $apps -Directory | Sort-Object Name)) {
        $migrations = Join-Path $app.FullName 'migrations'
        if (-not (Test-Path -LiteralPath $migrations -PathType Container)) { continue }
        $groups = @(Get-ChildItem -LiteralPath $migrations -File -Filter '*.py' |
            Where-Object { $_.Name -match '^\d{4}_.+\.py$' } |
            Group-Object { $_.Name.Substring(0, 4) } | Where-Object { $_.Count -gt 1 } | Sort-Object Name)
        foreach ($group in $groups) {
            if ($null -ne $Known -and -not @($group.Group | Where-Object { -not $Known.Contains($app.Name + '/' + $_.BaseName) }).Count) {
                continue
            }
            $names = @($group.Group | ForEach-Object { $_.BaseName } | Sort-Object) -join ', '
            '{0} {1} ({2})' -f $app.Name, $group.Name, $names
        }
    }
}

function Get-PrAssemblyChecks {
    param([switch]$Full)

    $checks = @(
        [pscustomobject]@{ Name = 'TypeScript'; Needs = 'frontend'; Kind = 'npm'; Arguments = @('run', 'typecheck') }
        [pscustomobject]@{ Name = 'CSS'; Needs = 'frontend'; Kind = 'npm'; Arguments = @('run', 'check:css') }
        [pscustomobject]@{ Name = 'Sections i18n'; Needs = 'frontend'; Kind = 'npm'; Arguments = @('run', 'check:i18n-sections') }
        [pscustomobject]@{ Name = 'Tests scripts'; Needs = 'frontend'; Kind = 'node'; Arguments = @('scripts/run-tests.mjs') }
        [pscustomobject]@{ Name = 'Vitest'; Needs = 'frontend'; Kind = 'npm'; Arguments = @('run', 'test:unit') }
        [pscustomobject]@{ Name = 'Migrations Django'; Needs = 'python'; Kind = 'migrations'; Arguments = @() }
    )
    if ($Full) {
        $checks += [pscustomobject]@{ Name = 'Tests Django (SQLite)'; Needs = 'python'; Kind = 'django-tests'; Arguments = @() }
    }
    return $checks
}

function Invoke-PrAssemblyCheck {
    param($Check, $State, $Install, [string]$LogPath)

    Write-PrAssemblyLog $LogPath @('', "== $($Check.Name) ==")
    $dependency = if ($Check.Needs -eq 'frontend') { $Install.Frontend } else { $Install.Python }
    if (-not $dependency.Ready) {
        return [pscustomobject]@{ Name = $Check.Name; Status = 'skipped'; Seconds = 0; Detail = $dependency.Reason }
    }
    $frontend = Join-Path $State.Tree 'frontend'
    $backend = Join-Path $State.Tree 'backend'
    # Frontend script tests start python, as on CI: put the assembly's Python
    # environment first on PATH for the child processes.
    $frontendEnvironment = @{}
    if ($Install.Python.Ready) {
        $frontendEnvironment['PATH'] = (Split-Path -Parent $Install.Python.Python) + [IO.Path]::PathSeparator + $env:PATH
    }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $detail = ''
    $ok = $true
    switch ($Check.Kind) {
        'npm' {
            $ok = (Invoke-PrAssemblyNative $Install.Frontend.Npm $Check.Arguments $frontend $LogPath $frontendEnvironment).ExitCode -eq 0
        }
        'node' {
            $ok = (Invoke-PrAssemblyNative $Install.Frontend.Node $Check.Arguments $frontend $LogPath $frontendEnvironment).ExitCode -eq 0
        }
        'migrations' {
            $duplicates = @(Find-PrAssemblyMigrationDuplicates $backend $State.MainMigrations)
            $result = Invoke-PrAssemblyNative $Install.Python.Python @(
                '-B', 'manage.py', 'makemigrations', '--check', '--dry-run', '--settings=config.preflight_settings'
            ) $backend $LogPath $script:PrAssemblyDjangoEnvironment
            $output = @($result.Output) -join "`n"
            if ($duplicates.Count -gt 0) {
                $ok = $false
                $detail = (Get-PrAssemblyText 'num{e}ro de migration en double : {0}') -f ($duplicates -join ' ; ')
            } elseif ($output -match 'Conflicting migrations detected') {
                $ok = $false
                $leaves = @([regex]::Matches($output, '\(([^()]+) in ([A-Za-z0-9_]+)\)') |
                    ForEach-Object { '{0} ({1})' -f $_.Groups[2].Value, $_.Groups[1].Value })
                $detail = (Get-PrAssemblyText 'plusieurs migrations finales : {0}') -f ($leaves -join ' ; ')
            } elseif ($result.ExitCode -ne 0) {
                $ok = $false
                if ($output -match 'Migrations for') {
                    $detail = Get-PrAssemblyText 'migration manquante'
                }
            }
            if ($detail) { Write-PrAssemblyLog $LogPath $detail }
        }
        'django-tests' {
            foreach ($shard in @('cultures', 'rest')) {
                $code = (Invoke-PrAssemblyNative $Install.Python.Python @('-B', 'scripts/run_backend_test_shard.py', $shard) `
                    $State.Tree $LogPath $script:PrAssemblyDjangoEnvironment).ExitCode
                if ($code -ne 0) {
                    $ok = $false
                    $detail = (Get-PrAssemblyText 'lot {0} en {e}chec') -f $shard
                }
            }
        }
    }
    $clock.Stop()
    $status = if ($ok) { 'ok' } else { 'failed' }
    return [pscustomobject]@{ Name = $Check.Name; Status = $status; Seconds = $clock.Elapsed.TotalSeconds; Detail = $detail }
}

function New-PrAssemblyState {
    param([string]$Root)

    $base = Join-Path ([IO.Path]::GetTempPath()) ('pb-together-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    return [pscustomobject]@{
        Root = $Root
        Base = $base
        Tree = Join-Path $base 'POLYPBASE'
        Links = [System.Collections.Generic.List[string]]::new()
        MainMigrations = $null
    }
}

function Add-PrAssemblyWorktree {
    param($State, [string]$MainSha)

    New-Item -ItemType Directory -Path $State.Base -ErrorAction Stop | Out-Null
    Invoke-PrTool git 'Create the temporary worktree' @(
        '-C', $State.Root, 'worktree', 'add', '--quiet', '--detach', $State.Tree, $MainSha
    ) | Out-Null
}

function Test-PrAssemblyRegistered {
    param($State)

    foreach ($worktree in @(Get-PrAssemblyWorktrees $State.Root)) {
        if (Test-PrAssemblySamePath $worktree.Path $State.Tree) { return $true }
    }
    return $false
}

function Remove-PrAssemblyWorktree {
    <#
    .SYNOPSIS
    Remove the temporary assembly worktree and its folder, and nothing else. Return $true when nothing is left.
    #>
    param($State)

    for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
            foreach ($link in @($State.Links)) { Remove-PrAssemblyLink $link }
            # Unlink anything left in the node_modules view before Git deletes files.
            $modules = Join-Path (Join-Path $State.Tree 'frontend') 'node_modules'
            if ($State.Links.Count -gt 0 -and (Test-Path -LiteralPath $modules)) { Remove-PrAssemblyDirectory $modules }
            if (Test-PrAssemblyRegistered $State) {
                try {
                    Invoke-PrTool git 'Remove the temporary worktree' @(
                        '-C', $State.Root, 'worktree', 'remove', '--force', '--force', $State.Tree
                    ) | Out-Null
                } catch {
                }
            }
            if (Test-Path -LiteralPath $State.Tree) {
                Remove-PrAssemblyDirectory $State.Tree
                if (Test-PrAssemblyRegistered $State) {
                    Invoke-PrTool git 'Unregister the temporary worktree' @(
                        '-C', $State.Root, 'worktree', 'remove', '--force', '--force', $State.Tree
                    ) | Out-Null
                }
            }
            if (Test-Path -LiteralPath $State.Base) { Remove-PrAssemblyDirectory $State.Base }
        } catch {
            Start-Sleep -Seconds 1
        }
        if (-not (Test-Path -LiteralPath $State.Base) -and -not (Test-PrAssemblyRegistered $State)) { return $true }
    }
    return $false
}

function Add-PrAssemblyPullRequest {
    param($State, $Pr, [string]$MainSha, [string]$LogPath)

    $number = [int]$Pr.number
    $sha = [string]$Pr.headRefOid
    Invoke-PrAssemblyFetch $State.Tree @("refs/pull/$number/head")
    $fetched = [string](Invoke-PrTool git 'Read the fetched PR head' @('-C', $State.Tree, 'rev-parse', '--verify', 'FETCH_HEAD'))
    if ($fetched -cne $sha) {
        throw ((Get-PrAssemblyText 'La PR #{0} a chang{e} pendant le test ; relancez la commande.') -f $number)
    }
    $commits = [int](Invoke-PrTool git 'Count PR commits' @('-C', $State.Tree, 'rev-list', '--count', "$MainSha..$sha"))
    $result = [pscustomobject]@{
        Number = $number; Sha = $sha; Commits = $commits
        Status = 'merged'; Files = @(); WithMain = $false; Reason = ''
    }
    $clean = Invoke-PrTool git "Merge PR #$number" (@('-C', $State.Tree) + $script:PrAssemblyGitIdentity + $script:PrAssemblyMergeConfig + @(
        'merge', '--quiet', '--no-ff', '--no-edit', '-m', "Test assembly: PR #$number", $sha
    )) -TestMatch
    if ($clean) {
        Write-PrAssemblyLog $LogPath "PR #$number ($($sha.Substring(0, 7))) : fusion sans conflit."
        return $result
    }
    $files = @(Get-PrAssemblyUnmergedFiles $State.Tree)
    $result.Files = $files
    $result.WithMain = -not (Invoke-PrTool git 'Test the PR alone on main' @(
        '-C', $State.Tree, 'merge-tree', '--write-tree', '--no-messages', '--name-only', $MainSha, $sha
    ) -TestMatch)
    if ($files.Count -eq 1 -and $files[0] -ceq $script:PrAssemblyDecisionsPath) {
        $reason = Complete-PrAssemblyDecisionsMerge $State.Tree ($script:PrAssemblyGitIdentity)
        if (-not $reason) {
            $result.Status = 'decisions'
            Write-PrAssemblyLog $LogPath (Get-PrAssemblyText "PR #$number : conflit DECISIONS.md r{e}solu dans la copie en gardant les lignes des deux c{o}t{e}s.")
            return $result
        }
        $result.Reason = $reason
    }
    Invoke-PrTool git 'Abort the merge' @('-C', $State.Tree, 'merge', '--abort') | Out-Null
    $result.Status = 'conflict'
    Write-PrAssemblyLog $LogPath ((Get-PrAssemblyText "PR #$number : conflit, PR exclue de l'assemblage : {0} {1}") -f ($files -join ', '), $result.Reason)
    return $result
}

function Format-PrAssemblyDuration {
    param([double]$Seconds)

    $total = [int][Math]::Round($Seconds)
    if ($total -lt 60) { return "$total s" }
    return ('{0} min {1:00} s' -f [int][Math]::Floor($total / 60), ($total % 60))
}

function Format-PrAssemblyFiles {
    param([string[]]$Files)

    $list = @($Files)
    if ($list.Count -le 3) { return ($list -join ', ') }
    return (($list[0..2] -join ', ') + " +$($list.Count - 3)")
}

function Format-PrAssemblySummary {
    <#
    .SYNOPSIS
    Build the French summary (at most 15 lines) as objects with Text and Color.
    #>
    param([string]$MainSha, [object[]]$Prs, [object[]]$Checks, [string]$LogPath)

    $line = { param([string]$Text, [string]$Color = '') [pscustomobject]@{ Text = $Text; Color = $Color } }
    $prList = @($Prs)
    $checkList = @($Checks)
    $tested = @($prList | ForEach-Object {
        $plural = if ($_.Commits -gt 1) { 's' } else { '' }
        '#{0} ({1}, {2} commit{3})' -f $_.Number, $_.Sha.Substring(0, 7), $_.Commits, $plural
    }) -join ', '
    $head = & $line ('Test ensemble : main {0} + {1}' -f $MainSha.Substring(0, 7), $tested) 'Cyan'

    $conflictLines = [System.Collections.Generic.List[object]]::new()
    foreach ($pr in $prList) {
        $where = if ($pr.WithMain) { 'avec main' } else { (Get-PrAssemblyText 'avec les PR pr{e}c{e}dentes') }
        if ($pr.Status -eq 'decisions') {
            $conflictLines.Add((& $line ((Get-PrAssemblyText '#{0} : conflit DECISIONS.md {1}, r{e}solu dans la copie, {a} corriger avant fusion (Update-PrBranch {0})') -f $pr.Number, $where) 'Yellow'))
        } elseif ($pr.Status -eq 'conflict') {
            $why = if ($pr.Reason) { " ($($pr.Reason))" } else { '' }
            $conflictLines.Add((& $line ((Get-PrAssemblyText '#{0} : conflit {1} : {2}{3}, PR exclue du test') -f $pr.Number, $where, (Format-PrAssemblyFiles $pr.Files), $why) 'Red'))
        }
    }
    if ($conflictLines.Count -eq 0) { $conflictLines.Add((& $line 'Conflits : aucun' 'Green')) }

    $checkLines = foreach ($check in $checkList) {
        switch ($check.Status) {
            'ok' { & $line ('  {0} : OK ({1})' -f $check.Name, (Format-PrAssemblyDuration $check.Seconds)) 'Green' }
            'failed' {
                $why = if ($check.Detail) { " : $($check.Detail)" } else { '' }
                & $line ((Get-PrAssemblyText '  {0} : {E}CHEC ({1}){2}') -f $check.Name, (Format-PrAssemblyDuration $check.Seconds), $why) 'Red'
            }
            default { & $line ((Get-PrAssemblyText '  {0} : non lanc{e} ({1})') -f $check.Name, $check.Detail) 'Yellow' }
        }
    }

    $conflicts = @($prList | Where-Object { $_.Status -eq 'conflict' })
    $decisions = @($prList | Where-Object { $_.Status -eq 'decisions' })
    $failed = @($checkList | Where-Object { $_.Status -eq 'failed' })
    $skipped = @($checkList | Where-Object { $_.Status -ne 'ok' -and $_.Status -ne 'failed' })

    if ($failed.Count -gt 0 -or $skipped.Count -gt 0) {
        $order = & $line (Get-PrAssemblyText 'Ordre conseill{e} : aucun avant correction des v{e}rifications') 'Yellow'
    } else {
        $steps = @($prList | Where-Object { $_.Status -ne 'conflict' } | ForEach-Object {
            if ($_.Status -eq 'decisions') { '#{0} (Update-PrBranch {0} juste avant)' -f $_.Number } else { "#$($_.Number)" }
        })
        $steps += @($conflicts | ForEach-Object { (Get-PrAssemblyText '#{0} apr{eg}s r{e}solution de son conflit') -f $_.Number })
        $order = & $line ((Get-PrAssemblyText 'Ordre conseill{e} : {0}') -f ($steps -join ', ')) ''
    }

    $reasons = @()
    if ($conflicts.Count -gt 0) { $reasons += 'conflit de code ' + (@($conflicts | ForEach-Object { "#$($_.Number)" }) -join ', ') }
    if ($failed.Count -gt 0) { $reasons += (Get-PrAssemblyText '{0} v{e}rification(s) en {e}chec') -f $failed.Count }
    if ($skipped.Count -gt 0) { $reasons += (Get-PrAssemblyText '{0} v{e}rification(s) non lanc{e}e(s)') -f $skipped.Count }
    if ($reasons.Count -gt 0) {
        $verdict = & $line ((Get-PrAssemblyText 'Verdict : NON, ne pas fusionner ensemble en l''{e}tat ({0}).') -f ($reasons -join ', ')) 'Red'
    } elseif ($decisions.Count -gt 0) {
        $verdict = & $line ((Get-PrAssemblyText 'Verdict : OK apr{eg}s Update-PrBranch pour DECISIONS.md ({0}).') -f (@($decisions | ForEach-Object { "#$($_.Number)" }) -join ', ')) 'Yellow'
    } else {
        $verdict = & $line (Get-PrAssemblyText 'Verdict : OK, fusionnables ensemble dans cet ordre.') 'Green'
    }
    $logLine = & $line ('Journal complet : ' + $LogPath) 'DarkGray'

    # Keep at most 15 lines: collapse the conflict lines if there are too many.
    $fixed = 1 + @($checkLines).Count + 3
    if ($fixed + $conflictLines.Count -gt $script:PrAssemblyMaxSummaryLines) {
        $short = @($prList | Where-Object { $_.Status -ne 'merged' } | ForEach-Object {
            if ($_.Status -eq 'decisions') { "#$($_.Number) DECISIONS.md" } else { "#$($_.Number) code" }
        }) -join ', '
        $conflictLines = @(& $line ((Get-PrAssemblyText 'Conflits : {0} (d{e}tail dans le journal)') -f $short) 'Red')
    }
    return @($head) + @($conflictLines) + @($checkLines) + @($order, $verdict, $logLine)
}

function Test-PrTogether {
    <#
    .SYNOPSIS
    Test several PRs together on main in a temporary worktree and print a French verdict.

    .DESCRIPTION
    Fetches origin, then merges main and the PRs, in the given order, into a
    temporary detached worktree outside the repository. The main checkout, the
    PR branches and GitHub are never modified. A conflict limited to
    docs/DECISIONS.md is resolved in the copy by keeping the rows of both sides
    and reported as to fix before merge; any other conflict excludes that PR.
    Then runs the checks that can break when PRs are combined: TypeScript, CSS,
    i18n sections, frontend script tests, Vitest and the Django migration check.
    -Full adds the Django tests on isolated SQLite settings. Dependencies are
    reused read-only only when the assembly's lock files match an existing
    installation; otherwise they are installed in the temporary copy. The
    temporary worktree is always removed, also after an error or Ctrl+C.

    .PARAMETER Number
    PR numbers, in the planned merge order.

    .PARAMETER Full
    Also run the Django tests (isolated in-memory SQLite).

    .PARAMETER Copy
    Copy the summary, without the local log path, to the clipboard.

    .EXAMPLE
    Test-PrTogether 307, 314
    #>
    [CmdletBinding()]
    param(
        [Parameter(Mandatory, Position = 0)][ValidateCount(1, 10)][ValidateRange(1, 2147483647)][int[]]$Number,
        [switch]$Full,
        [switch]$Copy
    )

    $numbers = @($Number)
    if (@($numbers | Sort-Object -Unique).Count -ne $numbers.Count) {
        throw (Get-PrAssemblyText 'Chaque PR ne doit appara{i}tre qu''une fois.')
    }
    $root = Get-PrMainCheckout
    $logPath = New-PrAssemblyLogPath
    Write-Host ('Journal complet : ' + $logPath) -ForegroundColor DarkGray
    Write-PrAssemblyLog $logPath ('Test-PrTogether ' + ($numbers -join ', ') + $(if ($Full) { ' -Full' } else { '' }))

    $repository = Get-PrAssemblyRepository $root
    Invoke-PrAssemblyFetch $root
    $mainSha = [string](Invoke-PrTool git 'Read origin/main' @('-C', $root, 'rev-parse', '--verify', 'refs/remotes/origin/main'))
    $prs = foreach ($n in $numbers) {
        $pr = Get-PrAssemblyPullRequest $repository $n
        Assert-PrAssemblyOpen $pr $n
        $pr
    }
    Write-PrAssemblyLog $logPath "main $mainSha"

    $state = New-PrAssemblyState $root
    $results = @()
    $checks = @()
    try {
        try {
            Write-Host (Get-PrAssemblyText 'Assemblage de main et des PR dans une copie temporaire...') -ForegroundColor DarkGray
            Add-PrAssemblyWorktree $state $mainSha
            $state.MainMigrations = Get-PrAssemblyMigrationNames (Join-Path $state.Tree 'backend')
            $results = @(foreach ($pr in @($prs)) { Add-PrAssemblyPullRequest $state $pr $mainSha $logPath })
            Write-Host (Get-PrAssemblyText 'Installation des d{e}pendances...') -ForegroundColor DarkGray
            $install = [pscustomobject]@{
                Frontend = Install-PrAssemblyFrontend $state $logPath
                Python = Install-PrAssemblyPython $state $logPath
            }
            $checks = @(foreach ($check in @(Get-PrAssemblyChecks -Full:$Full)) {
                Write-Host "  $($check.Name)..." -ForegroundColor DarkGray
                Invoke-PrAssemblyCheck $check $state $install $logPath
            })
        } catch {
            Write-PrAssemblyLog $logPath ('Erreur : ' + $_.Exception.Message)
            throw
        }
    } finally {
        if (-not (Remove-PrAssemblyWorktree $state)) {
            $warning = (Get-PrAssemblyText 'Nettoyage incomplet : supprimez le dossier temporaire {0} puis lancez git worktree prune.') -f $state.Base
            Write-PrAssemblyLog $logPath $warning
            Write-Warning $warning
        }
    }

    $summary = @(Format-PrAssemblySummary -MainSha $mainSha -Prs $results -Checks $checks -LogPath $logPath)
    Write-PrAssemblyLog $logPath (@('', (Get-PrAssemblyText 'R{e}sum{e}')) + @($summary | ForEach-Object { $_.Text }))
    Write-Host ''
    foreach ($entry in $summary) {
        if ($entry.Color) { Write-Host $entry.Text -ForegroundColor $entry.Color } else { Write-Host $entry.Text }
    }
    if ($Copy) {
        $plain = @($summary | Select-Object -SkipLast 1 | ForEach-Object { $_.Text }) -join [Environment]::NewLine
        try {
            Set-PrClipboard -Text $plain
            Write-Host (Get-PrAssemblyText 'Copi{e} dans le presse-papiers.') -ForegroundColor DarkGray
        } catch {
            Write-Host 'Attention : impossible de copier dans le presse-papiers.' -ForegroundColor Yellow
        }
    }
}

function Read-PrAssemblyConfirmation {
    param([string]$Prompt)

    $answer = Read-Host -Prompt $Prompt
    return ([string]$answer).Trim() -match '^(?i:o|oui|y|yes)$'
}

function Undo-PrAssemblyMerge {
    param([string]$Path, [string]$Head)

    Invoke-PrTool git 'Abort the merge' @('-C', $Path, 'merge', '--abort') | Out-Null
    $now = [string](Invoke-PrTool git 'Read HEAD' @('-C', $Path, 'rev-parse', 'HEAD'))
    $dirty = Invoke-PrTool git 'Check worktree status' @('-C', $Path, 'status', '--porcelain', '--untracked-files=all')
    if ($now -cne $Head -or $dirty) {
        Write-Warning (Get-PrAssemblyText 'Le worktree ne correspond pas exactement {a} son {e}tat initial ; v{e}rifiez git status.')
    }
}

function Update-PrBranch {
    <#
    .SYNOPSIS
    Merge origin/main into a PR branch in its local worktree, then ask before a normal push.

    .DESCRIPTION
    Refuses when the PR's local worktree is missing, not clean, or not at the
    remote head, and when the PR is from a fork, merged or closed. Merges
    origin/main without rebasing. A conflict limited to docs/DECISIONS.md is
    resolved by keeping every row of both sides, checked for leftover markers
    and exact duplicate rows, then committed. Any other conflict aborts the
    merge, leaves the worktree as it was and lists the files. Shows the result
    and asks before pushing; never forces a push.

    .EXAMPLE
    Update-PrBranch 307
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory, Position = 0)][ValidateRange(1, 2147483647)][int]$Number)

    $root = Get-PrMainCheckout
    $repository = Get-PrAssemblyRepository $root
    $pr = Get-PrAssemblyPullRequest $repository $Number
    Assert-PrAssemblyOpen $pr $Number
    if ([bool](Get-WorkDayProperty $pr 'isCrossRepository')) {
        throw ((Get-PrAssemblyText 'La PR #{0} vient d''un fork : sa branche ne se met pas {a} jour d''ici.') -f $Number)
    }
    $branch = [string](Get-WorkDayProperty $pr 'headRefName')
    $worktree = @(Get-PrAssemblyWorktrees $root | Where-Object { $_.Branch -ceq $branch -and -not $_.Prunable }) | Select-Object -First 1
    if ($null -eq $worktree -or -not (Test-Path -LiteralPath $worktree.Path -PathType Container)) {
        throw ((Get-PrAssemblyText 'Aucun worktree local sur la branche {0} (PR #{1}) : ouvrez-le puis relancez.') -f $branch, $Number)
    }
    $path = $worktree.Path
    if (Invoke-PrTool git 'Check worktree status' @('-C', $path, 'status', '--porcelain', '--untracked-files=all')) {
        throw ((Get-PrAssemblyText 'Le worktree de la PR #{0} a des modifications non commit{e}es ; rien n''a {e}t{e} modifi{e}.') -f $Number)
    }
    if (Invoke-PrTool git 'Check for a merge in progress' @('-C', $path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD') -TestMatch) {
        throw ((Get-PrAssemblyText 'Une fusion est d{e}j{a} en cours dans le worktree de la PR #{0}.') -f $Number)
    }
    Invoke-PrAssemblyFetch $path
    $head = [string](Invoke-PrTool git 'Read HEAD' @('-C', $path, 'rev-parse', 'HEAD'))
    try {
        $remoteHead = [string](Invoke-PrTool git 'Read the remote branch' @('-C', $path, 'rev-parse', '--verify', '--quiet', "refs/remotes/origin/$branch"))
    } catch {
        throw ((Get-PrAssemblyText 'La branche origin/{0} est introuvable.') -f $branch)
    }
    if ($head -cne $remoteHead -or $head -cne [string]$pr.headRefOid) {
        throw ((Get-PrAssemblyText 'Le worktree de la PR #{0} n''est pas {a} la t{e}te distante (local {1}, origin {2}) ; poussez ou r{e}cup{e}rez d''abord. Rien n''a {e}t{e} modifi{e}.') -f $Number, $head.Substring(0, 7), $remoteHead.Substring(0, [Math]::Min(7, $remoteHead.Length)))
    }
    $main = [string](Invoke-PrTool git 'Read origin/main' @('-C', $path, 'rev-parse', '--verify', 'refs/remotes/origin/main'))
    if (Invoke-PrTool git 'Check main ancestry' @('-C', $path, 'merge-base', '--is-ancestor', $main, $head) -TestMatch) {
        Write-Host ((Get-PrAssemblyText 'PR #{0} : d{e}j{a} {a} jour avec main ({1}), rien {a} faire.') -f $Number, $main.Substring(0, 7))
        return
    }
    $behind = [int](Invoke-PrTool git 'Count main commits' @('-C', $path, 'rev-list', '--count', "$head..$main"))

    $decisionsResolved = $false
    try {
        $clean = Invoke-PrTool git 'Merge origin/main' (@('-C', $path) + $script:PrAssemblyMergeConfig + @(
            'merge', '--quiet', '--no-ff', '--no-edit', 'refs/remotes/origin/main'
        )) -TestMatch
    } catch {
        if (Invoke-PrTool git 'Check for a merge in progress' @('-C', $path, 'rev-parse', '-q', '--verify', 'MERGE_HEAD') -TestMatch) {
            Undo-PrAssemblyMerge $path $head
        }
        throw ((Get-PrAssemblyText 'La fusion de origin/main a {e}chou{e} : {0}') -f $_.Exception.Message)
    }
    if (-not $clean) {
        $files = @(Get-PrAssemblyUnmergedFiles $path)
        if ($files.Count -eq 1 -and $files[0] -ceq $script:PrAssemblyDecisionsPath) {
            $reason = Complete-PrAssemblyDecisionsMerge $path
            if ($reason) {
                Undo-PrAssemblyMerge $path $head
                throw ((Get-PrAssemblyText 'Conflit DECISIONS.md non r{e}solu automatiquement ({0}) : fusion annul{e}e, worktree laiss{e} tel quel.') -f $reason)
            }
            $decisionsResolved = $true
        } else {
            Undo-PrAssemblyMerge $path $head
            throw ((Get-PrAssemblyText 'Conflit hors DECISIONS.md : fusion annul{e}e, worktree laiss{e} tel quel. Fichiers en conflit : {0}') -f ($files -join ', '))
        }
    }

    $newHead = [string](Invoke-PrTool git 'Read HEAD' @('-C', $path, 'rev-parse', 'HEAD'))
    $stat = [string](@(Invoke-PrTool git 'Summarize the merge' @('-C', $path, 'diff', '--shortstat', $head, $newHead)) -join ' ')
    $plural = if ($behind -gt 1) { 's' } else { '' }
    Write-Host ((Get-PrAssemblyText 'PR #{0} ({1}) : origin/main ({2}) fusionn{e}, {3} commit{4} de main, nouveau commit {5}.') -f $Number, $branch, $main.Substring(0, 7), $behind, $plural, $newHead.Substring(0, 7)) -ForegroundColor Green
    if ($stat.Trim()) { Write-Host ('  ' + $stat.Trim()) }
    if ($decisionsResolved) {
        Write-Host (Get-PrAssemblyText '  docs/DECISIONS.md : conflit r{e}solu en gardant les lignes des deux c{o}t{e}s, sans marqueur ni ligne en double.') -ForegroundColor Yellow
    }

    if (-not (Read-PrAssemblyConfirmation ((Get-PrAssemblyText 'Pousser {0} vers origin maintenant ? (o/N)') -f $branch))) {
        Write-Host ((Get-PrAssemblyText 'Rien n''a {e}t{e} pouss{e}. Le commit de fusion reste local ; pour le pousser plus tard : git push origin {0}') -f $branch)
        return
    }
    try {
        Invoke-PrTool git 'Push the branch' @('-C', $path, 'push', 'origin', "refs/heads/${branch}:refs/heads/$branch") | Out-Null
    } catch {
        throw ((Get-PrAssemblyText 'Push refus{e} par origin pour {0} (la branche distante a peut-{e}tre boug{e}). Rien n''a {e}t{e} forc{e} ; le commit de fusion reste local.') -f $branch)
    }
    Write-Host ((Get-PrAssemblyText 'Pouss{e} : origin/{0} est {a} {1}.') -f $branch, $newHead.Substring(0, 7)) -ForegroundColor Green
}
