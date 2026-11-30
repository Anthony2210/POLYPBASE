<#
.SYNOPSIS
Install the opt-in Git hooks of this clone (the pre-push local checks).

.DESCRIPTION
Sets core.hooksPath to .githooks so Git runs .githooks/pre-push before every
push. The hook is a POSIX shell script, so it works when Git for Windows runs
hooks through its bundled shell and when it is invoked from bash. It runs the
fast part of "scripts/dev.ps1 check" (commit headlines plus changed-file
quality). Bypass a single push with "git push --no-verify".

Run from PowerShell:  .\scripts\install-hooks.ps1
Run from Git Bash:    powershell -File scripts/install-hooks.ps1

Use -Remove to restore Git's default hooks directory.

.EXAMPLE
.\scripts\install-hooks.ps1
#>
[CmdletBinding()]
param([switch]$Remove)

$root = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $root
try {
    & git rev-parse --is-inside-work-tree | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Not inside a Git repository.' }
    if ($Remove) {
        & git config --unset core.hooksPath
        if ($LASTEXITCODE -ne 0) {
            Write-Host 'core.hooksPath was not set; nothing to remove.'
        }
        else {
            Write-Host 'core.hooksPath unset; Git uses its default hooks directory again.'
        }
    }
    else {
        $hook = Join-Path $root '.githooks/pre-push'
        if (-not (Test-Path -LiteralPath $hook)) { throw "Missing hook file: $hook" }
        & git config core.hooksPath '.githooks'
        if ($LASTEXITCODE -ne 0) { throw 'Could not set core.hooksPath.' }
        $hooksPath = (& git config core.hooksPath).Trim()
        Write-Host "Installed pre-push hook: core.hooksPath=$hooksPath"
        Write-Host 'On every push, Git now runs: scripts/dev.ps1 check -Fast (headlines + changed-file quality).'
        Write-Host 'Bypass a single push with: git push --no-verify'
    }
}
finally {
    Pop-Location
}
