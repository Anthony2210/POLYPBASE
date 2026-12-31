# Dot-source this file to load Show-NextRelease and Set-DeployedCommit without running them.
#
# Read-only release preview: Git and GitHub only. It never contacts the VM,
# production or Neon, and never runs deploy/deploy_vm.ps1. Its only writes are
# `git fetch origin main` and the local deployed-commit file of Set-DeployedCommit,
# kept outside the repository.

# Reuse the GitHub error messages, Dependabot detection, title cleanup and
# clipboard helper of Show-WorkDay.
. (Join-Path $PSScriptRoot 'work_day.ps1')

$script:ReleasePreviewRoot = Split-Path -Parent $PSScriptRoot

function Get-ReleasePreviewDefaultStateFile {
    $base = $env:LOCALAPPDATA
    if ([string]::IsNullOrWhiteSpace($base)) {
        $base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.local/state'
    }
    return (Join-Path (Join-Path $base 'Polypbase') 'deployed-commit.txt')
}

$script:ReleasePreviewStateFile = Get-ReleasePreviewDefaultStateFile

# Files whose change requires root to reinstall the migration broker before the
# next -Migration run: the installed copies listed in "One-time root
# installation" of docs/operations/deployment-operations.md.
$script:ReleasePreviewMigrationBrokerFiles = @(
    'deploy/scripts/migration_broker.py',
    'deploy/migration-broker/migration-broker.json.example',
    'deploy/migration-broker/sudoers',
    'deploy/migration-broker/pg_hba.conf',
    'deploy/migration-broker/pg_ident.conf'
)

# Files root installs and pins for the deployment backup broker (installation
# contract in deploy/scripts/trusted_deployment_backup.py).
$script:ReleasePreviewBackupBrokerFiles = @(
    'deploy/scripts/trusted_deployment_backup.py',
    'deploy/scripts/backup_database.py',
    'backend/config/database_backup.py'
)

$script:ReleasePreviewGroupLimit = 40

# The source stays ASCII so Windows PowerShell 5.1 reads it identically without
# a BOM: static French text marks accented letters with a caret.
# Pairs, not a hashtable: PowerShell hashtable keys ignore case.
$script:ReleasePreviewAccents = @(
    @('^e', [char]0x00E9),
    @('^g', [char]0x00E8),
    @('^c', [char]0x00EA),
    @('^a', [char]0x00E0),
    @('^o', [char]0x00F4),
    @('^i', [char]0x00EE),
    @('^s', [char]0x00E7),
    @('^E', [char]0x00C9),
    @('^A', [char]0x00C0)
)

function ConvertTo-ReleasePreviewText {
    param([string]$Text)

    $result = $Text
    foreach ($pair in $script:ReleasePreviewAccents) {
        $result = $result.Replace([string]$pair[0], [string]$pair[1])
    }
    return $result
}

function Invoke-ReleasePreviewGit {
    param([string[]]$Arguments, [int[]]$AllowedExitCodes = @(0))

    $PSNativeCommandUseErrorActionPreference = $false
    $ErrorActionPreference = 'Continue'
    $command = Get-Command git -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $command) {
        throw 'git est introuvable sur PATH.'
    }
    $allArguments = @('-C', $script:ReleasePreviewRoot, '-c', 'core.quotePath=false') + $Arguments
    $stderrPath = [IO.Path]::GetTempFileName()
    $previousEncoding = $null
    try {
        try {
            $previousEncoding = [Console]::OutputEncoding
            [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
        } catch {
            $previousEncoding = $null
        }
        $output = @(& $command @allArguments 2> $stderrPath)
        $code = $LASTEXITCODE
    } finally {
        if ($null -ne $previousEncoding) {
            try { [Console]::OutputEncoding = $previousEncoding } catch { }
        }
        Remove-Item -LiteralPath $stderrPath -ErrorAction SilentlyContinue
    }
    if ($AllowedExitCodes -notcontains $code) {
        # Git stderr can name local paths, so only the subcommand is reported.
        throw (ConvertTo-ReleasePreviewText "git $($Arguments[0]) a ^echou^e (code de sortie $code).")
    }
    return [pscustomobject]@{
        Code  = $code
        Lines = @($output | ForEach-Object { [string]$_ })
    }
}

function Invoke-ReleasePreviewGh {
    param([string[]]$Arguments)

    return ((Invoke-WorkDayTool gh 'Lecture GitHub' $Arguments) -join "`n")
}

function Get-ReleasePreviewRepository {
    $remote = Invoke-ReleasePreviewGit @('remote', 'get-url', 'origin') -AllowedExitCodes @(0, 2, 128)
    $url = ($remote.Lines -join "`n").Trim()
    if ($remote.Code -eq 0 -and $url -imatch '\A(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?\z') {
        return $Matches[1]
    }
    return $null
}

function Update-ReleasePreviewOrigin {
    try {
        $result = Invoke-ReleasePreviewGit @('fetch', '--quiet', 'origin', 'main') -AllowedExitCodes @(0, 1, 128)
        return ($result.Code -eq 0)
    } catch {
        return $false
    }
}

function Resolve-ReleasePreviewCommit {
    param([string]$Value)

    $text = ([string]$Value).Trim()
    if ([string]::IsNullOrWhiteSpace($text) -or $text.StartsWith('-') -or $text -notmatch '\A[A-Za-z0-9._/~^@{}-]+\z') {
        throw (ConvertTo-ReleasePreviewText "Commit invalide : '$text'.")
    }
    $result = Invoke-ReleasePreviewGit @('rev-parse', '--verify', '--quiet', "$text^{commit}") -AllowedExitCodes @(0, 1, 128)
    $sha = ($result.Lines -join '').Trim()
    if ($result.Code -ne 0 -or $sha -notmatch '\A[0-9a-f]{40}\z') {
        throw (ConvertTo-ReleasePreviewText "Commit inconnu : '$text'. V^erifiez l'identifiant, ou lancez git fetch puis r^eessayez.")
    }
    return $sha
}

function Get-ReleasePreviewOriginMain {
    $result = Invoke-ReleasePreviewGit @('rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main^{commit}') -AllowedExitCodes @(0, 1, 128)
    $sha = ($result.Lines -join '').Trim()
    if ($result.Code -ne 0 -or $sha -notmatch '\A[0-9a-f]{40}\z') {
        throw (ConvertTo-ReleasePreviewText 'origin/main est introuvable dans ce d^ep^ot. Lancez git fetch origin main puis r^eessayez.')
    }
    return $sha
}

function Test-ReleasePreviewAncestor {
    param([string]$Ancestor, [string]$Descendant)

    $result = Invoke-ReleasePreviewGit @('merge-base', '--is-ancestor', $Ancestor, $Descendant) -AllowedExitCodes @(0, 1)
    return ($result.Code -eq 0)
}

function Assert-ReleasePreviewAncestor {
    param([string]$Sha, [string]$Target)

    if (-not (Test-ReleasePreviewAncestor $Sha $Target)) {
        throw (ConvertTo-ReleasePreviewText "Le commit $($Sha.Substring(0, 8)) n'est pas un anc^ctre d'origin/main ($($Target.Substring(0, 8))). Refus : utilisez un commit de main.")
    }
}

function Get-ReleasePreviewFileCategory {
    param([string]$Path)

    $p = $Path.Replace('\', '/')
    if ($p -match '\A(docs|scripts|\.github|\.agents|\.claude|\.githooks|deploy/tests|frontend/e2e|frontend/scripts)/' -or
        $p -match '\.md\z' -or
        $p -match '(\A|/)(tests?|__tests__|test-utils)/' -or
        $p -match '\.(test|spec)\.[cm]?[jt]sx?\z' -or
        $p -match '(\A|/)test_[^/]*\.py\z' -or
        $p -match '(\A|/)conftest\.py\z' -or
        $p -match '\Afrontend/src/i18n/(glossary|duplicate-exceptions)\.json\z' -or
        $p -match '\Afrontend/(biome\.jsonc?|vitest\.config\.[^/]+|playwright\.config\.[^/]+)\z' -or
        $p -match '\A\.(gitignore|gitattributes|editorconfig)\z') {
        return 'tools'
    }
    if ($p -match '\Abackend/(.+/)?(locale|templates)/') {
        return 'unclear'
    }
    if ($p -match '\Afrontend/(src|public)/' -or $p -eq 'frontend/index.html') {
        return 'visible'
    }
    if ($p -match '\A(backend|deploy)/' -or
        $p -in @('pyproject.toml', 'uv.lock', '.python-version', 'frontend/package.json', 'frontend/package-lock.json') -or
        $p -match '\Afrontend/(vite\.config\.[^/]+|tsconfig[^/]*\.json)\z') {
        return 'hidden'
    }
    return 'unclear'
}

function Get-ReleasePreviewEntryGroup {
    param([string[]]$Files)

    $files = @($Files | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($files.Count -eq 0) {
        return [pscustomobject]@{ Group = 'check'; Note = 'aucun fichier modifi^e' }
    }
    $byCategory = @{}
    foreach ($file in $files) {
        $category = Get-ReleasePreviewFileCategory $file
        if (-not $byCategory.ContainsKey($category)) {
            $byCategory[$category] = [System.Collections.Generic.List[string]]::new()
        }
        $byCategory[$category].Add($file)
    }
    if ($byCategory.ContainsKey('visible')) {
        $visible = @($byCategory['visible'])
        $cssOnly = @($visible | Where-Object { $_ -notmatch '\.css\z' }).Count -eq 0
        if ($cssOnly) {
            return [pscustomobject]@{ Group = 'check'; Note = 'CSS seul, rendu peut-^ctre inchang^e' }
        }
        return [pscustomobject]@{ Group = 'visible'; Note = $null }
    }
    if ($byCategory.ContainsKey('unclear')) {
        $sample = @($byCategory['unclear'] | Select-Object -First 3) -join ', '
        return [pscustomobject]@{ Group = 'check'; Note = "fichiers non class^es : $sample" }
    }
    if ($byCategory.ContainsKey('hidden')) {
        return [pscustomobject]@{ Group = 'hidden'; Note = $null }
    }
    return [pscustomobject]@{ Group = 'tools'; Note = $null }
}

function Get-ReleasePreviewEntries {
    param([string]$Since, [string]$Target)

    # One first-parent pass: each merge or squash commit on main with its files
    # against the previous main commit, so large ranges stay a single Git call.
    $log = Invoke-ReleasePreviewGit @(
        'log', '--first-parent', '-m', '--reverse', '--name-only',
        '--format=%x1e%H%x1f%an%x1f%ae%x1f%s%x1f%b%x1f',
        "$Since..$Target"
    )
    $entries = [System.Collections.Generic.List[object]]::new()
    $text = $log.Lines -join "`n"
    foreach ($record in ($text -split [char]0x1e)) {
        if ([string]::IsNullOrWhiteSpace($record)) { continue }
        $fields = $record -split [char]0x1f
        if ($fields.Count -lt 6) { continue }
        $sha = $fields[0].Trim()
        if ($sha -notmatch '\A[0-9a-f]{40}\z') { continue }
        $authorName = $fields[1]
        $authorEmail = $fields[2]
        $subject = $fields[3].Trim()
        $body = $fields[4]
        $files = @($fields[5] -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        $number = $null
        $branch = ''
        $title = $subject
        if ($subject -match '\AMerge pull request #(\d+) from (\S+)') {
            $number = [int]$Matches[1]
            $branch = $Matches[2]
            $firstBodyLine = @($body -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Select-Object -First 1)
            if ($firstBodyLine.Count -gt 0) { $title = $firstBodyLine[0] }
        } elseif ($subject -match '\A(.*\S)\s+\(#(\d+)\)\z') {
            $number = [int]$Matches[2]
            $title = $Matches[1]
        }
        $isDependabot = ($branch -match '(\A|/)dependabot/') -or ($authorName -match '(?i)dependabot') -or ($authorEmail -match '(?i)dependabot')
        $entries.Add([pscustomobject]@{
            Sha          = $sha
            Number       = $number
            Title        = $title
            Files        = $files
            IsDependabot = [bool]$isDependabot
            IsRevert     = ($title -match '\A(?i:revert)\b')
            Reverts      = [System.Collections.Generic.List[object]]::new()
            RevertedBy   = $null
        })
    }
    return $entries.ToArray()
}

function Find-ReleasePreviewEntryIndex {
    param([object[]]$Entries, [string]$Sha)

    # First-parent commits are in ancestry order, so the first one containing
    # the commit is found by binary search.
    $low = 0
    $high = $Entries.Count - 1
    $found = -1
    while ($low -le $high) {
        $mid = [int][Math]::Floor(($low + $high) / 2)
        if (Test-ReleasePreviewAncestor $Sha $Entries[$mid].Sha) {
            $found = $mid
            $high = $mid - 1
        } else {
            $low = $mid + 1
        }
    }
    return $found
}

function Add-ReleasePreviewReverts {
    param([object[]]$Entries, [string]$Since, [string]$Target)

    if ($Entries.Count -eq 0) { return }
    $log = Invoke-ReleasePreviewGit @(
        'log', '--format=%x1e%H%x1f%B', '--grep=This reverts commit', "$Since..$Target"
    )
    foreach ($record in (($log.Lines -join "`n") -split [char]0x1e)) {
        if ([string]::IsNullOrWhiteSpace($record)) { continue }
        $parts = $record -split [char]0x1f, 2
        if ($parts.Count -lt 2) { continue }
        $revertSha = $parts[0].Trim()
        $revertIndex = Find-ReleasePreviewEntryIndex $Entries $revertSha
        if ($revertIndex -lt 0) { continue }
        $revertEntry = $Entries[$revertIndex]
        foreach ($match in [regex]::Matches($parts[1], 'This reverts commit ([0-9a-f]{7,40})')) {
            $target = $null
            try {
                $target = Resolve-ReleasePreviewCommit $match.Groups[1].Value
            } catch {
                $target = $null
            }
            if ($null -eq $target) {
                $revertEntry.Reverts.Add([pscustomobject]@{ Kind = 'unknown'; Entry = $null })
                continue
            }
            if (Test-ReleasePreviewAncestor $target $Since) {
                $revertEntry.Reverts.Add([pscustomobject]@{ Kind = 'deployed'; Entry = $null })
                continue
            }
            $targetIndex = Find-ReleasePreviewEntryIndex $Entries $target
            if ($targetIndex -lt 0 -or $targetIndex -eq $revertIndex) {
                $revertEntry.Reverts.Add([pscustomobject]@{ Kind = 'unknown'; Entry = $null })
                continue
            }
            $revertEntry.Reverts.Add([pscustomobject]@{ Kind = 'range'; Entry = $Entries[$targetIndex] })
            $Entries[$targetIndex].RevertedBy = $revertEntry
        }
    }
}

function Get-ReleasePreviewPythonList {
    param([string]$Source, [int]$Start)

    # Split the Python list that opens just before $Start into its top-level
    # items, skipping strings and comments. Returns $null when it cannot.
    $items = [System.Collections.Generic.List[string]]::new()
    $depth = 1
    $itemStart = $Start
    $i = $Start
    $n = $Source.Length
    while ($i -lt $n) {
        $c = $Source[$i]
        if ($c -eq '#') {
            $newline = $Source.IndexOf("`n", $i)
            if ($newline -lt 0) { return $null }
            $i = $newline + 1
            continue
        }
        if ($c -eq '"' -or $c -eq "'") {
            $triple = [string]::new($c, 3)
            if ($i + 2 -lt $n -and $Source.Substring($i, 3) -eq $triple) {
                $end = $Source.IndexOf($triple, $i + 3)
                if ($end -lt 0) { return $null }
                $i = $end + 3
                continue
            }
            $i++
            while ($i -lt $n -and $Source[$i] -ne $c) {
                if ($Source[$i] -eq "`n") { return $null }
                if ($Source[$i] -eq '\') { $i++ }
                $i++
            }
            if ($i -ge $n) { return $null }
            $i++
            continue
        }
        if ('([{'.IndexOf($c) -ge 0) {
            $depth++
        } elseif (')]}'.IndexOf($c) -ge 0) {
            $depth--
            if ($depth -eq 0) {
                $last = $Source.Substring($itemStart, $i - $itemStart)
                if ($last.Trim()) { $items.Add($last) }
                return $items.ToArray()
            }
        } elseif ($c -eq ',' -and $depth -eq 1) {
            $items.Add($Source.Substring($itemStart, $i - $itemStart))
            $itemStart = $i + 1
        }
        $i++
    }
    return $null
}

function Get-ReleasePreviewMigrationAnalysis {
    param([string]$Source)

    $reasons = [System.Collections.Generic.List[string]]::new()
    $additiveOps = [System.Collections.Generic.List[string]]::new()
    $operationsMatch = [regex]::Match($Source, '(?m)^\s*operations\s*=\s*\[')
    $items = $null
    if ($operationsMatch.Success) {
        $items = Get-ReleasePreviewPythonList -Source $Source -Start ($operationsMatch.Index + $operationsMatch.Length)
    }
    if ($null -eq $items) {
        $reasons.Add('op^erations illisibles')
    } else {
        $operations = @($items | ForEach-Object { ($_ -replace '(?m)^\s*#.*$', '').Trim() } | Where-Object { $_ })
        if ($operations.Count -eq 0) {
            $reasons.Add('aucune op^eration lue')
        }
        $createdModels = @{}
        foreach ($operation in $operations) {
            if ($operation -match '\Amigrations\.CreateModel\s*\(' -and $operation -match '\bname\s*=\s*["'']([^"'']+)["'']') {
                $createdModels[$Matches[1].ToLowerInvariant()] = $true
            }
        }
        foreach ($operation in $operations) {
            if ($operation -notmatch '\A([A-Za-z_][\w.]*)\s*\(') {
                $reasons.Add('op^eration non reconnue')
                continue
            }
            $callee = $Matches[1]
            if ($callee -notmatch '\Amigrations\.(\w+)\z') {
                $reasons.Add("op^eration personnalis^ee $callee")
                continue
            }
            $name = $Matches[1]
            $model = $null
            if ($operation -match '\bmodel_name\s*=\s*["'']([^"'']+)["'']') {
                $model = $Matches[1].ToLowerInvariant()
            }
            $onNewModel = $null -ne $model -and $createdModels.ContainsKey($model)
            switch ($name) {
                'CreateModel' { $additiveOps.Add($name) }
                'AddField' {
                    if ($onNewModel -or $operation -match '\bnull\s*=\s*True\b' -or $operation -match '\bManyToManyField\b' -or $operation -match '\bdb_default\s*=') {
                        $additiveOps.Add($name)
                    } else {
                        $reasons.Add('AddField NOT NULL sans db_default')
                    }
                }
                { $_ -in @('AddIndex', 'AddConstraint') } {
                    if ($onNewModel) { $additiveOps.Add($name) } else { $reasons.Add("$name sur une table existante") }
                }
                default { $reasons.Add($name) }
            }
        }
    }
    foreach ($runner in @('RunPython', 'RunSQL')) {
        if ($Source -match "\b$runner\b" -and -not $reasons.Contains($runner)) {
            $reasons.Add($runner)
        }
    }
    return [pscustomobject]@{
        Reasons     = @($reasons | Select-Object -Unique)
        AdditiveOps = @($additiveOps | Select-Object -Unique)
    }
}

function Get-ReleasePreviewDocumentedMigration {
    param([string]$Target, [string]$App, [string]$Name)

    $number, $rest = $Name -split '_', 2
    $suffix = if ($rest) { "(_$([regex]::Escape($rest)))?" } else { '' }
    $pattern = "(^|[^A-Za-z0-9_.])$([regex]::Escape($App))\.$number$suffix([^A-Za-z0-9_]|$)"
    $grep = Invoke-ReleasePreviewGit @('grep', '-n', '-I', '-i', '-E', '-e', $pattern, $Target, '--', 'docs') -AllowedExitCodes @(0, 1)
    $exceptional = $false
    $guide = $false
    foreach ($line in $grep.Lines) {
        if ($line -notmatch '\A[^:]+:([^:]+):\d+:(.*)\z') { continue }
        $path = $Matches[1]
        $content = $Matches[2]
        if ($content -match '(?i)exception') { $exceptional = $true }
        if ($path -eq 'docs/operations/deployment-operations.md') { $guide = $true }
    }
    return [pscustomobject]@{ Exceptional = $exceptional; Guide = $guide }
}

function Get-ReleasePreviewPrMigrationPath {
    param([string]$Repository, [int]$Number)

    if ([string]::IsNullOrWhiteSpace($Repository)) { return 'unknown' }
    try {
        $json = Invoke-ReleasePreviewGh @('pr', 'view', "$Number", '--repo', $Repository, '--json', 'body')
        $body = [string](Get-WorkDayProperty ($json | ConvertFrom-Json -ErrorAction Stop) 'body')
    } catch {
        return 'unknown'
    }
    # The PR template quotes both values inside an HTML comment; ignore it.
    $visible = [regex]::Replace($body, '<!--[\s\S]*?-->', '')
    if ($visible -match '(?im)Migration path\W*exceptional') { return 'exceptional' }
    if ($visible -match '(?im)Migration path\W*ordinary') { return 'ordinary' }
    return 'missing'
}

function Get-ReleasePreviewMigrations {
    param([string]$Since, [string]$Target, [object[]]$Entries, [string]$Repository)

    $diff = Invoke-ReleasePreviewGit @('diff', '--name-status', '--no-renames', $Since, $Target, '--', 'backend/apps')
    $migrations = [System.Collections.Generic.List[object]]::new()
    $prPaths = @{}
    foreach ($line in $diff.Lines) {
        if ($line -notmatch '\A([AMD])\t(backend/apps/([^/]+)/migrations/(\d{4}_[A-Za-z0-9_]+)\.py)\z') { continue }
        $status = $Matches[1]
        $path = $Matches[2]
        $app = $Matches[3]
        $name = $Matches[4]
        $reasons = [System.Collections.Generic.List[string]]::new()
        $additiveOps = @()
        $exceptional = $false
        if ($status -eq 'A') {
            $source = (Invoke-ReleasePreviewGit @('show', "${Target}:$path")).Lines -join "`n"
            $analysis = Get-ReleasePreviewMigrationAnalysis $source
            foreach ($reason in $analysis.Reasons) { $reasons.Add($reason) }
            $additiveOps = $analysis.AdditiveOps
        } elseif ($status -eq 'M') {
            $reasons.Add('migration existante modifi^ee')
        } else {
            $reasons.Add('migration existante supprim^ee')
        }
        $documented = Get-ReleasePreviewDocumentedMigration -Target $Target -App $app -Name $name
        if ($documented.Exceptional) {
            $reasons.Add('exceptionnelle selon la documentation')
            $exceptional = $true
        }
        if ($documented.Guide) {
            $reasons.Add('proc^edure dans le guide de d^eploiement')
        }
        $owner = @($Entries | Where-Object { $_.Number -and ($_.Files -contains $path) } | Select-Object -First 1)
        if ($owner.Count -gt 0) {
            $number = [int]$owner[0].Number
            if (-not $prPaths.ContainsKey($number)) {
                $prPaths[$number] = Get-ReleasePreviewPrMigrationPath -Repository $Repository -Number $number
            }
            if ($prPaths[$number] -eq 'exceptional') {
                $reasons.Add("exceptionnelle selon la PR #$number")
                $exceptional = $true
            }
        }
        $migrations.Add([pscustomobject]@{
            App         = $app
            Name        = $name
            Reasons     = @($reasons | Select-Object -Unique)
            AdditiveOps = $additiveOps
            Exceptional = $exceptional
        })
    }
    return @($migrations | Sort-Object App, Name)
}

function Get-ReleasePreviewChangedFiles {
    param([string]$Since, [string]$Target, [string[]]$Paths)

    $diff = Invoke-ReleasePreviewGit (@('diff', '--name-only', '--no-renames', $Since, $Target, '--') + $Paths)
    return @($diff.Lines | Where-Object { $_ })
}

function Get-ReleasePreviewCiState {
    param([string]$Repository, [string]$Target)

    if ([string]::IsNullOrWhiteSpace($Repository)) {
        return [pscustomobject]@{ State = 'unknown'; Detail = 'origin n''est pas un d^ep^ot github.com' }
    }
    try {
        $json = Invoke-ReleasePreviewGh @('api', "repos/$Repository/commits/$Target/check-runs?check_name=ci-ok&per_page=100")
        $parsed = $json | ConvertFrom-Json -ErrorAction Stop
    } catch {
        return [pscustomobject]@{ State = 'unknown'; Detail = $_.Exception.Message }
    }
    $runs = @(@(Get-WorkDayProperty $parsed 'check_runs') | Where-Object {
        $null -ne $_ -and
        [string](Get-WorkDayProperty $_ 'name') -ceq 'ci-ok' -and
        [string](Get-WorkDayProperty (Get-WorkDayProperty $_ 'app') 'slug') -eq 'github-actions' -and
        [string](Get-WorkDayProperty $_ 'head_sha') -eq $Target
    } | Sort-Object { [long](Get-WorkDayProperty $_ 'id') } -Descending)
    if ($runs.Count -eq 0) {
        return [pscustomobject]@{ State = 'missing'; Detail = $null }
    }
    $latest = $runs[0]
    $status = [string](Get-WorkDayProperty $latest 'status')
    $conclusion = [string](Get-WorkDayProperty $latest 'conclusion')
    if ($status -ne 'completed') {
        return [pscustomobject]@{ State = 'running'; Detail = $status }
    }
    if ($conclusion -eq 'success') {
        return [pscustomobject]@{ State = 'green'; Detail = $null }
    }
    return [pscustomobject]@{ State = 'red'; Detail = $conclusion }
}

function Get-ReleasePreviewBlockedPullRequests {
    param([string]$Repository)

    if ([string]::IsNullOrWhiteSpace($Repository)) {
        return [pscustomobject]@{ Ok = $false; Detail = 'origin n''est pas un d^ep^ot github.com'; Items = @() }
    }
    try {
        $json = Invoke-ReleasePreviewGh @('pr', 'list', '--repo', $Repository, '--state', 'open', '--limit', '300', '--json', 'number,title,body')
        $parsed = $json | ConvertFrom-Json -ErrorAction Stop
    } catch {
        return [pscustomobject]@{ Ok = $false; Detail = $_.Exception.Message; Items = @() }
    }
    $items = [System.Collections.Generic.List[object]]::new()
    foreach ($pr in @($parsed)) {
        if ($null -eq $pr) { continue }
        $body = [regex]::Replace([string](Get-WorkDayProperty $pr 'body'), '<!--[\s\S]*?-->', '')
        $notes = @([regex]::Matches($body, '(?i)\b(?:do not merge before|ne pas fusionner avant)\b[^\r\n]*') | ForEach-Object {
            $note = ($_.Value -replace '\s+', ' ').Trim()
            if ($note.Length -gt 100) { $note = $note.Substring(0, 100).TrimEnd() + ' [...]' }
            $note
        } | Select-Object -Unique)
        if ($notes.Count -eq 0) { continue }
        $items.Add([pscustomobject]@{
            Number = [int](Get-WorkDayProperty $pr 'number')
            Title  = [string](Get-WorkDayProperty $pr 'title')
            Notes  = $notes
        })
    }
    return [pscustomobject]@{ Ok = $true; Detail = $null; Items = @($items | Sort-Object Number) }
}

function Format-ReleasePreviewEntryLabel {
    param($Entry)

    $title = Format-WorkDayTitle $Entry.Title
    if ($null -ne $Entry.Number) {
        return "$title (#$($Entry.Number))"
    }
    return "$title (commit direct $($Entry.Sha.Substring(0, 8)))"
}

function Format-ReleasePreviewReference {
    param($Entry)

    if ($null -ne $Entry.Number) { return "#$($Entry.Number)" }
    return $Entry.Sha.Substring(0, 8)
}

function Add-ReleasePreviewGroup {
    param([System.Collections.Generic.List[string]]$Lines, [string]$Heading, [string[]]$Items)

    $list = @($Items | Where-Object { $_ })
    if ($list.Count -eq 0) { return }
    $Lines.Add('')
    $Lines.Add($Heading)
    $shown = @($list | Select-Object -First $script:ReleasePreviewGroupLimit)
    foreach ($item in $shown) { $Lines.Add("- $item") }
    if ($list.Count -gt $shown.Count) {
        $Lines.Add((ConvertTo-ReleasePreviewText "- et $($list.Count - $shown.Count) autres (liste compl^ete : git log --first-parent)"))
    }
}

function Format-ReleasePreviewReport {
    param(
        [string]$Since,
        [string]$SinceSource,
        [string]$Target,
        [bool]$Fetched,
        [object[]]$Entries,
        [object[]]$Migrations,
        [string[]]$MigrationBrokerChanges,
        [string[]]$BackupBrokerChanges,
        $Ci,
        $Blocked
    )

    $t = { param($s) ConvertTo-ReleasePreviewText $s }
    $sinceShort = $Since.Substring(0, 8)
    $targetShort = $Target.Substring(0, 8)
    $lines = [System.Collections.Generic.List[string]]::new()
    $prCount = @($Entries | Where-Object { $null -ne $_.Number }).Count
    $lines.Add((& $t "Prochaine mise en ligne : $sinceShort -> $targetShort ($prCount PR)"))
    $sourceLabel = if ($SinceSource -eq 'saved') { 'commit enregistr^e localement' } else { '-Since' }
    $lines.Add((& $t "Point de d^epart : $sinceShort ($sourceLabel, non v^erifi^e sur la VM)"))
    if (-not $Fetched) {
        $lines.Add((& $t "Attention : git fetch impossible, origin/main local non rafra^ichi ($targetShort)."))
    }
    $ciLabel = switch ($Ci.State) {
        'green' { 'vert' }
        'red' { "rouge ($($Ci.Detail))" }
        'running' { 'en cours' }
        'missing' { 'absent' }
        default { "inconnu ($($Ci.Detail))" }
    }
    $lines.Add((& $t "ci-ok sur origin/main ($targetShort) : $ciLabel"))

    if ($Since -eq $Target) {
        $lines.Add('')
        $lines.Add((& $t 'Rien de nouveau : origin/main est d^ej^a le commit de d^epart. Aucune commande ^a lancer.'))
        Add-ReleasePreviewBlocked -Lines $lines -Blocked $Blocked
        return ($lines -join [Environment]::NewLine)
    }

    $visible = [System.Collections.Generic.List[string]]::new()
    $hidden = [System.Collections.Generic.List[string]]::new()
    $tools = [System.Collections.Generic.List[string]]::new()
    $check = [System.Collections.Generic.List[string]]::new()
    $reverted = [System.Collections.Generic.List[string]]::new()
    $dependabot = [System.Collections.Generic.List[string]]::new()
    foreach ($entry in $Entries) {
        if ($null -ne $entry.RevertedBy) {
            $reverted.Add("$(Format-ReleasePreviewEntryLabel $entry)$(& $t ', annul^ee par ')$(Format-ReleasePreviewReference $entry.RevertedBy)")
            continue
        }
        $rangeReverts = @($entry.Reverts | Where-Object { $_.Kind -eq 'range' })
        if ($rangeReverts.Count -gt 0 -and $rangeReverts.Count -eq @($entry.Reverts).Count) {
            # Listed with the PR it reverts.
            continue
        }
        if ($entry.IsDependabot) {
            $dependabot.Add((Format-ReleasePreviewReference $entry))
            continue
        }
        $label = Format-ReleasePreviewEntryLabel $entry
        $notes = [System.Collections.Generic.List[string]]::new()
        $reverts = @($entry.Reverts)
        if (@($reverts | Where-Object { $_.Kind -eq 'deployed' }).Count -gt 0) {
            $notes.Add('annule une modification d^ej^a en ligne')
        }
        if (($entry.IsRevert -and $reverts.Count -eq 0) -or @($reverts | Where-Object { $_.Kind -eq 'unknown' }).Count -gt 0) {
            $notes.Add('annulation, cible ^a v^erifier')
        }
        $group = Get-ReleasePreviewEntryGroup $entry.Files
        if ($group.Note) { $notes.Add($group.Note) }
        # Only static text carries accent markers; titles are kept verbatim.
        if ($notes.Count -gt 0) { $label = "$label : $(& $t ($notes -join ', '))" }
        switch ($group.Group) {
            'visible' { $visible.Add($label) }
            'hidden' { $hidden.Add($label) }
            'tools' { $tools.Add($label) }
            default { $check.Add($label) }
        }
    }
    Add-ReleasePreviewGroup $lines (& $t "Visible dans l'application") $visible.ToArray()
    Add-ReleasePreviewGroup $lines 'Non visible' $hidden.ToArray()
    Add-ReleasePreviewGroup $lines 'Outils et documentation' $tools.ToArray()
    Add-ReleasePreviewGroup $lines (& $t '^A v^erifier') $check.ToArray()
    Add-ReleasePreviewGroup $lines (& $t 'Annul^ees dans la plage') $reverted.ToArray()
    if ($dependabot.Count -gt 0) {
        $lines.Add('')
        $lines.Add("Dependabot : $($dependabot.Count) PR ($($dependabot -join ', '))")
    }

    $lines.Add('')
    $migrationList = @($Migrations)
    if ($migrationList.Count -eq 0) {
        $lines.Add((& $t 'Migrations : aucune nouvelle migration.'))
    } else {
        $lines.Add("Migrations ($($migrationList.Count))")
        foreach ($group in ($migrationList | Group-Object App)) {
            $lines.Add($group.Name)
            foreach ($migration in $group.Group) {
                if (@($migration.Reasons).Count -eq 0) {
                    $lines.Add("- $($migration.Name) : additive ($(@($migration.AdditiveOps) -join ', '))")
                } else {
                    $lines.Add((& $t "- $($migration.Name) : ^a revoir ($(@($migration.Reasons) -join ', '))"))
                }
            }
        }
        $lines.Add((& $t "Aucune migration n'est d^eclar^ee sans risque : relire le plan du broker avant Apply."))
    }

    $lines.Add('')
    if (@($MigrationBrokerChanges).Count -gt 0) {
        $lines.Add((& $t "Broker de migration : ^a r^einstaller par root avant la migration ($(@($MigrationBrokerChanges) -join ', '))."))
    } else {
        $lines.Add((& $t "Broker de migration : aucun fichier d'installation modifi^e."))
    }
    if (@($BackupBrokerChanges).Count -gt 0) {
        $lines.Add((& $t "Broker de sauvegarde : fichiers install^es modifi^es, r^einstallation et nouvel ^epinglage par root ^a d^ecider ($(@($BackupBrokerChanges) -join ', '))."))
    } else {
        $lines.Add((& $t "Broker de sauvegarde : aucun fichier install^e modifi^e."))
    }

    Add-ReleasePreviewBlocked -Lines $lines -Blocked $Blocked

    $lines.Add('')
    $lines.Add((& $t "Commandes dans l'ordre (texte seul, ^a lancer ^a la main depuis le checkout principal sur main, align^e sur origin/main) :"))
    $steps = [System.Collections.Generic.List[string]]::new()
    if ($Ci.State -ne 'green') {
        $steps.Add((& $t "Attendre ci-ok vert sur $targetShort : -UseVerifiedGitHubCi et le broker refusent sinon."))
    }
    $steps.Add('.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi -PreflightOnly')
    if ($migrationList.Count -gt 0) {
        if (@($MigrationBrokerChanges).Count -gt 0) {
            $steps.Add((& $t 'Root sur la VM : r^einstaller le broker de migration (guide de d^eploiement, One-time root installation).'))
        }
        if (@($migrationList | Where-Object { $_.Exceptional }).Count -gt 0) {
            $steps.Add((& $t 'Migration exceptionnelle : migrateur d^edi^e, pas -Migration Apply (guide de d^eploiement, Schema readiness and the two migration paths).'))
        } else {
            $steps.Add('.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi -Migration Plan')
            $steps.Add('.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi -Migration Apply')
        }
    }
    if (@($BackupBrokerChanges).Count -gt 0) {
        $steps.Add((& $t 'Root sur la VM, si d^ecid^e : r^einstaller et r^e^epingler le broker de sauvegarde (guide de d^eploiement, Deployment backup broker).'))
    }
    $steps.Add('.\deploy\deploy_vm.ps1 -UseVerifiedGitHubCi')
    $steps.Add((& $t "Apr^gs le succ^gs : Set-DeployedCommit $Target"))
    for ($index = 0; $index -lt $steps.Count; $index++) {
        $lines.Add("$($index + 1). $($steps[$index])")
    }
    return ($lines -join [Environment]::NewLine)
}

function Add-ReleasePreviewBlocked {
    param([System.Collections.Generic.List[string]]$Lines, $Blocked)

    $Lines.Add('')
    if (-not $Blocked.Ok) {
        $Lines.Add((ConvertTo-ReleasePreviewText "PR ouvertes avec Do not merge before : inconnu ($($Blocked.Detail))"))
        return
    }
    $items = @($Blocked.Items)
    if ($items.Count -eq 0) {
        $Lines.Add('PR ouvertes avec Do not merge before : aucune.')
        return
    }
    $Lines.Add('PR ouvertes avec Do not merge before')
    foreach ($item in $items) {
        $Lines.Add("- $(Format-WorkDayTitle $item.Title) (#$($item.Number)) : $(@($item.Notes) -join ' ; ')")
    }
}

function Get-ReleasePreviewSavedCommit {
    $path = $script:ReleasePreviewStateFile
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
    $value = ([IO.File]::ReadAllText($path)).Trim()
    if ($value -notmatch '\A[0-9a-f]{40}\z') {
        throw (ConvertTo-ReleasePreviewText 'Le commit enregistr^e localement est illisible. Relancez Set-DeployedCommit <commit>.')
    }
    return $value
}

function Set-DeployedCommit {
    <#
    .SYNOPSIS
    Save locally, outside the repository, the commit that is now in production.

    .DESCRIPTION
    Run it after a successful deploy/deploy_vm.ps1. The commit must exist and be
    an ancestor of (or equal to) origin/main. This is only a local note used as
    the default starting point of Show-NextRelease: it is never checked against
    the VM.

    .PARAMETER Commit
    The deployed commit (full or short SHA, or any Git revision).
    #>
    [CmdletBinding()]
    param([Parameter(Mandatory, Position = 0)][string]$Commit)

    $fetched = Update-ReleasePreviewOrigin
    $target = Get-ReleasePreviewOriginMain
    $sha = Resolve-ReleasePreviewCommit $Commit
    Assert-ReleasePreviewAncestor -Sha $sha -Target $target
    $path = $script:ReleasePreviewStateFile
    $directory = Split-Path -Parent $path
    if (-not (Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
    [IO.File]::WriteAllText($path, "$sha`n", [Text.ASCIIEncoding]::new())
    if (-not $fetched) {
        Write-Host (ConvertTo-ReleasePreviewText 'Attention : git fetch impossible, contr^ole fait sur origin/main local.')
    }
    Write-Host (ConvertTo-ReleasePreviewText "Commit d^eploy^e enregistr^e localement : $($sha.Substring(0, 8)) (non v^erifi^e sur la VM).")
}

function Show-NextRelease {
    <#
    .SYNOPSIS
    Summarize, read-only, what the next deployment of origin/main would ship.

    .DESCRIPTION
    Lists the pull requests merged since the starting commit, grouped from their
    changed files; the new migrations by app with "additive" or "a revoir"; whether
    the migration broker must be reinstalled; ci-ok on the exact origin/main
    commit; open PRs marked "Do not merge before"; then the documented commands
    in order, as text. It only reads Git and GitHub, never contacts the VM or
    production, and never runs the commands it prints.

    .PARAMETER Since
    Starting commit (what production runs). Defaults to the commit saved with
    Set-DeployedCommit. Must be an ancestor of origin/main.

    .PARAMETER Copy
    Also copy the plain-text summary to the clipboard.

    .EXAMPLE
    Show-NextRelease -Since 000e4475 -Copy
    #>
    [CmdletBinding()]
    param(
        [Parameter(Position = 0)][string]$Since,
        [switch]$Copy
    )

    $fetched = Update-ReleasePreviewOrigin
    $target = Get-ReleasePreviewOriginMain
    if ([string]::IsNullOrWhiteSpace($Since)) {
        $saved = Get-ReleasePreviewSavedCommit
        if ($null -eq $saved) {
            throw (ConvertTo-ReleasePreviewText "Aucun commit de d^epart : utilisez -Since <commit>, ou enregistrez-le apr^es un d^eploiement avec Set-DeployedCommit <commit>.")
        }
        $sinceSha = Resolve-ReleasePreviewCommit $saved
        $sinceSource = 'saved'
    } else {
        $sinceSha = Resolve-ReleasePreviewCommit $Since
        $sinceSource = 'parameter'
    }
    Assert-ReleasePreviewAncestor -Sha $sinceSha -Target $target

    $repository = Get-ReleasePreviewRepository
    $ci = Get-ReleasePreviewCiState -Repository $repository -Target $target
    $blocked = Get-ReleasePreviewBlockedPullRequests -Repository $repository

    $entries = @()
    $migrations = @()
    $migrationBroker = @()
    $backupBroker = @()
    if ($sinceSha -ne $target) {
        $entries = @(Get-ReleasePreviewEntries -Since $sinceSha -Target $target)
        Add-ReleasePreviewReverts -Entries $entries -Since $sinceSha -Target $target
        $migrations = @(Get-ReleasePreviewMigrations -Since $sinceSha -Target $target -Entries $entries -Repository $repository)
        $migrationBroker = @(Get-ReleasePreviewChangedFiles -Since $sinceSha -Target $target -Paths $script:ReleasePreviewMigrationBrokerFiles)
        $backupBroker = @(Get-ReleasePreviewChangedFiles -Since $sinceSha -Target $target -Paths $script:ReleasePreviewBackupBrokerFiles)
    }

    $report = Format-ReleasePreviewReport `
        -Since $sinceSha `
        -SinceSource $sinceSource `
        -Target $target `
        -Fetched $fetched `
        -Entries $entries `
        -Migrations $migrations `
        -MigrationBrokerChanges $migrationBroker `
        -BackupBrokerChanges $backupBroker `
        -Ci $ci `
        -Blocked $blocked

    if ($Copy) {
        Set-WorkDayClipboard -Text $report
    }
    Write-Output $report
    if ($Copy) {
        Write-Host $script:WorkDayCopiedNotice
    }
}
