[CmdletBinding()]
param(
    [ValidateSet('ValidateOnly', 'Baseline', 'Verify', 'Integration')]
    [string]$Mode = 'ValidateOnly',
    # Defaults to the repository root derived from this script's location.
    [string]$Workspace = '',
    # Defaults to auto-detection under %LOCALAPPDATA%\Programs. The real folder
    # name varies between installs (space vs hyphen), so it is never hardcoded.
    [string]$DshInstall = '',
    # Integration mode requires an existing isolated test profile name.
    [string]$Profile = '',
    # Integration mode artifact directory; defaults to _test-runs\<Profile>.
    [string]$RunPath = ''
)
$ErrorActionPreference = 'Stop'

function Resolve-WorkspacePath {
    param([string]$Given)
    if (-not [string]::IsNullOrWhiteSpace($Given)) {
        return (Resolve-Path -LiteralPath $Given).Path
    }
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        return (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
    }
    return (Get-Location).Path
}

function Resolve-DshInstallPath {
    param([string]$Given)
    if (-not [string]::IsNullOrWhiteSpace($Given)) {
        return (Resolve-Path -LiteralPath $Given).Path
    }
    $programsPath = Join-Path $env:LOCALAPPDATA 'Programs'
    if (-not (Test-Path -LiteralPath $programsPath)) {
        throw ('Missing path: ' + $programsPath)
    }
    $candidates = Get-ChildItem -LiteralPath $programsPath -Directory |
        Where-Object { $_.Name -match '^deepseek[-_ ]?harness$' }
    foreach ($candidate in $candidates) {
        $asarCandidate = Join-Path $candidate.FullName 'resources/app.asar'
        if (Test-Path -LiteralPath $asarCandidate) { return $candidate.FullName }
    }
    throw ('Could not auto-detect the DeepSeek Harness install under ' + $programsPath + '. Pass -DshInstall explicitly.')
}

$workspacePath = Resolve-WorkspacePath -Given $Workspace
$installPath = Resolve-DshInstallPath -Given $DshInstall
$sourcePath = Join-Path $workspacePath 'align-mode'
$cliPath = Join-Path $installPath 'resources/runtime/cli/bin/dsh.cmd'
$asarPath = Join-Path $installPath 'resources/app.asar'
$nodeCommand = Get-Command node -ErrorAction Stop
foreach ($requiredPath in @($sourcePath, $cliPath, $asarPath)) {
    if (-not (Test-Path -LiteralPath $requiredPath)) { throw ('Missing path: ' + $requiredPath) }
}

function Invoke-Checked {
    param([string]$Program, [string[]]$Arguments)
    Write-Host ('RUN: ' + $Program + ' ' + ($Arguments -join ' '))
    & $Program @Arguments
    $commandExit = $LASTEXITCODE
    if ($commandExit -ne 0) { throw ('Command failed with exit code ' + $commandExit + ': ' + $Program) }
}

Write-Host ('Workspace: ' + $workspacePath)
Write-Host ('Install: ' + $installPath)

if ($Mode -eq 'ValidateOnly') {
    Invoke-Checked -Program $nodeCommand.Source -Arguments @('--version')
    Invoke-Checked -Program $cliPath -Arguments @('--version')
    Write-Host ('Source: ' + $sourcePath)
    Write-Host ('ASAR: ' + $asarPath)
    Write-Host 'Path validation only. No tests, backup, profile changes or installation.'
    return
}

if ($Mode -eq 'Integration') {
    # Real DSH assembly verification. Needs an isolated test profile that already
    # exists (see section 5 of the command set). Missing credentials are reported
    # as SKIP by the entry script, never as a pass.
    if ([string]::IsNullOrWhiteSpace($Profile)) {
        throw 'Integration mode requires -Profile <name>. Create one with section 5 of the command set first.'
    }
    $integrationEntry = Join-Path $sourcePath '_test/dsh-integration.mjs'
    if (-not (Test-Path -LiteralPath $integrationEntry -PathType Leaf)) {
        throw ('Required test not implemented: ' + $integrationEntry)
    }
    if ([string]::IsNullOrWhiteSpace($RunPath)) {
        $RunPath = Join-Path $workspacePath ('_test-runs/' + $Profile)
    }
    if (-not (Test-Path -LiteralPath $RunPath -PathType Container)) {
        New-Item -ItemType Directory -Path $RunPath -ErrorAction Stop | Out-Null
    }
    $reportPath = Join-Path $RunPath 'integration-report.json'
    Push-Location -LiteralPath $workspacePath
    try {
        Invoke-Checked -Program $nodeCommand.Source -Arguments @(
            $integrationEntry,
            '--dsh', $cliPath,
            '--profile', $Profile,
            '--work-dir', $RunPath,
            '--report', $reportPath
        )
        Write-Host ('Report: ' + $reportPath)
        Write-Host 'Assembly verified. Model-driven calls and GUI acceptance are NOT covered here.'
    } finally {
        Pop-Location
    }
    return
}

$entryNames = @('logic.test.mjs', 'compat-probe.mjs')
if ($Mode -eq 'Verify') {
    $entryNames += @('fs-contract.test.mjs', 'fs-concurrency.test.mjs', 'reliability.test.mjs')
}
foreach ($entryName in $entryNames) {
    $entryPath = Join-Path $sourcePath ('_test/' + $entryName)
    if (-not (Test-Path -LiteralPath $entryPath -PathType Leaf)) {
        throw ('Required test not implemented: ' + $entryPath)
    }
}

$runId = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$runPath = Join-Path $workspacePath ('_backups/align-mode-development/' + $runId)
New-Item -ItemType Directory -Path $runPath -ErrorAction Stop | Out-Null
$transcriptStarted = $false
Push-Location -LiteralPath $workspacePath
try {
    Start-Transcript -LiteralPath (Join-Path $runPath 'checks.log') | Out-Null
    $transcriptStarted = $true
    Write-Host ('Mode: ' + $Mode)
    Write-Host ('UTC timestamp: ' + [DateTime]::UtcNow.ToString('o'))
    Invoke-Checked -Program $nodeCommand.Source -Arguments @('--version')
    Invoke-Checked -Program $cliPath -Arguments @('--version')
    if ($Mode -eq 'Baseline') {
        Compress-Archive -LiteralPath $sourcePath -DestinationPath (Join-Path $runPath 'align-mode-before.zip')
        Get-ChildItem -LiteralPath $sourcePath -Recurse -File |
            Get-FileHash -Algorithm SHA256 |
            Select-Object Path, Hash |
            Export-Csv -LiteralPath (Join-Path $runPath 'source-sha256.csv') -NoTypeInformation -Encoding UTF8
    }
    Invoke-Checked -Program $nodeCommand.Source -Arguments @('--check', (Join-Path $sourcePath 'plugin.mjs'))
    foreach ($entryName in $entryNames) {
        $entryPath = Join-Path $sourcePath ('_test/' + $entryName)
        $testArguments = @($entryPath)
        if ($Mode -eq 'Verify' -and $entryName -eq 'compat-probe.mjs') {
            $testArguments += @('--asar', $asarPath)
        }
        Invoke-Checked -Program $nodeCommand.Source -Arguments $testArguments
    }
    Write-Host 'Selected checks passed. This does not prove real DSH integration or external-process CAS.'
} finally {
    if ($transcriptStarted) { Stop-Transcript | Out-Null }
    Pop-Location
    Write-Host ('Artifacts: ' + $runPath)
}
