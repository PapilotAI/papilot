param(
    [Parameter(Mandatory = $true)][string] $Helper,
    [Parameter(Mandatory = $true)][string] $FixtureRoot,
    [ValidateSet('nsis-success', 'portable-success', 'digest', 'unconfirmed', 'parent', 'wsl-failure')][string] $Scenario
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$folder = Join-Path $FixtureRoot 'updates\desktop'
$stage = New-Item -ItemType Directory -Path (Join-Path $folder 'installer') -Force
$handoff = New-Item -ItemType Directory -Path (Join-Path $folder 'windows-handoff-fixture')
$install = New-Item -ItemType Directory -Path (Join-Path $FixtureRoot 'Registered App')
$mode = if ($Scenario -eq 'portable-success') { 'portable' } else { 'nsis' }
$exeName = if ($mode -eq 'portable') { 'Papilot-0.16.0-win-arm64-portable.exe' } else { 'Papilot.exe' }
$artifactName = if ($mode -eq 'portable') { 'Papilot-0.17.0-win-arm64-portable.exe' } else { 'Papilot-0.17.0-win-arm64.exe' }
$exe = Join-Path $install.FullName $exeName
$parentExe = if ($mode -eq 'portable') { Join-Path $FixtureRoot 'TempStub\Papilot.exe' } else { $exe }
$status = Join-Path $folder 'status.json'
$resultPath = if ($Scenario -eq 'wsl-failure') { Join-Path $folder 'installer-result.json' } else { $null }
$lock = Join-Path $folder 'install.lock'
$artifact = Join-Path $stage.FullName $artifactName
$script = Join-Path $handoff.FullName 'windows-update.ps1'
[IO.File]::WriteAllText($exe, 'old-executable')
[IO.File]::WriteAllText($artifact, 'new-installer-payload')
[IO.File]::WriteAllText($lock, '{"pid":123}')
[IO.File]::Copy($Helper, $script)
$file = Get-Item -LiteralPath $artifact
$sha = if ($Scenario -eq 'digest' -or $Scenario -eq 'wsl-failure') { '0' * 64 } else { (Get-FileHash -LiteralPath $artifact -Algorithm SHA256).Hash }
@{
    parent = 123
    parentExecutable = $parentExe
    mode = $mode
    data = $FixtureRoot
    executable = $exe
    artifact = $artifact
    resultPath = $resultPath
    version = '0.17.0'
    size = $file.Length
    sha256 = $sha
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $handoff.FullName 'job.json') -Encoding UTF8
@{
    pid = $(if ($Scenario -eq 'unconfirmed') { 123 } else { $PID })
    phase = 'restarting'
    latestVersion = '0.17.0'
    currentVersion = '0.16.0'
    checkedAt = 0
    error = $null
    channel = 'stable'
} | ConvertTo-Json | Set-Content -LiteralPath $status -Encoding UTF8

$fixture = @{ installed = '0.16.0'; executable = $exe; calls = [Collections.Generic.List[object]]::new(); polls = 0; parentWaited = $false }

function Get-ItemProperty {
    [CmdletBinding()]
    param([string] $LiteralPath)
    if ($LiteralPath -ne 'HKCU:\Software\033e3166-a620-51ab-9617-2d7fd9838c85') { throw "Unexpected key $LiteralPath" }
    [pscustomobject] @{ InstallLocation = [IO.Path]::GetDirectoryName($fixture.executable) }
}

function Get-Item {
    [CmdletBinding()]
    param([string] $LiteralPath)
    if ($mode -eq 'nsis' -and $LiteralPath -eq $fixture.executable) {
        return [pscustomobject] @{ VersionInfo = [pscustomobject] @{ FileVersion = $fixture.installed }; Attributes = [IO.FileAttributes]::Normal; PSIsContainer = $false }
    }
    Microsoft.PowerShell.Management\Get-Item @PSBoundParameters
}

function Get-Process {
    [CmdletBinding()]
    param([int] $Id, [string] $Name)
    if ($Id -eq 123 -and $Scenario -eq 'parent') {
        return [pscustomobject] @{ Path = $parentExe } |
            Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($timeout) $false } -PassThru
    }
    if ($Id -eq 123 -and $Scenario -eq 'portable-success') {
        $fixture.parentWaited = $true
        return [pscustomobject] @{ Path = $parentExe } |
            Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($timeout) $true } -PassThru
    }
    if ($Name -eq 'Papilot' -and $Scenario -eq 'nsis-success') {
        $fixture.polls++
        # Simulate one transient child process exiting plus an unrelated portable Papilot.exe at another path.
        $list = @([pscustomobject] @{ Path = 'C:\Other\Papilot.exe' })
        if ($fixture.polls -eq 1) { $list += [pscustomobject] @{ Path = $fixture.executable } }
        return $list
    }
}

function Start-Process {
    [CmdletBinding()]
    param([string] $FilePath, [string] $ArgumentList, [switch] $PassThru, [switch] $Wait, [string] $WindowStyle, [string] $WorkingDirectory)
    if ($FilePath -ceq $fixture.executable) {
        $fixture.calls.Add(@{ kind = 'reopen'; workingDirectory = $WorkingDirectory })
    } else {
        if ($FilePath -cne $artifact) { throw "Unexpected installer $FilePath" }
        $fixture.calls.Add(@{ kind = 'installer'; arguments = $ArgumentList; wait = [bool] $Wait; hidden = $WindowStyle -eq 'Hidden' })
        $fixture.installed = '0.17.0'
        [pscustomobject] @{ ExitCode = 0 }
    }
}

& $script
[pscustomobject] @{
    calls = @($fixture.calls.ToArray())
    polls = $fixture.polls
    parentWaited = $fixture.parentWaited
    exeContent = [IO.File]::ReadAllText($exe)
    status = Get-Content -LiteralPath $status -Raw -Encoding UTF8 | ConvertFrom-Json
    wslResult = if ($resultPath -and (Test-Path -LiteralPath $resultPath)) { Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
    lockExists = Test-Path -LiteralPath $lock
    artifactExists = Test-Path -LiteralPath $artifact
    handoffExists = Test-Path -LiteralPath $handoff.FullName
} | ConvertTo-Json -Depth 6 -Compress
