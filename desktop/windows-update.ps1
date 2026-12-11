#Requires -Version 5.1
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'job.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$folder = Join-Path $job.data 'updates\desktop'
$statusPath = Join-Path $folder 'status.json'
$resultPath = if ($job.resultPath) { [string]$job.resultPath } else { $null }
$artifact = [string]$job.artifact
$mode = if ($job.mode) { [string]$job.mode } else { 'nsis' }
$installKey = 'HKCU:\Software\033e3166-a620-51ab-9617-2d7fd9838c85'
$lock = Join-Path $folder 'install.lock'
$log = Join-Path $folder 'installer.log'

function Read-UpdateStatus {
    if (-not (Test-Path -LiteralPath $statusPath -PathType Leaf)) { return $null }
    Get-Content -LiteralPath $statusPath -Raw -Encoding UTF8 | ConvertFrom-Json
}

function Test-UpdateOwnership($status) {
    $null -ne $status -and $status.pid -eq $PID -and $status.phase -eq 'restarting' -and $status.latestVersion -ceq $job.version
}

function Write-Log([string]$message) {
    ("{0:O} {1}" -f [DateTimeOffset]::Now, $message) | Add-Content -LiteralPath $log -Encoding UTF8 -ErrorAction SilentlyContinue
}

function Write-JsonAtomic([string]$targetPath, $payload) {
    $json = $payload | ConvertTo-Json -Depth 6 -Compress
    $temporary = "$targetPath.$PID.tmp"
    $backup = "$targetPath.$PID.old"
    $lastError = $null
    for ($attempt = 0; $attempt -lt 8; $attempt++) {
        try {
            $parentDir = [IO.Path]::GetDirectoryName($targetPath)
            if ($parentDir -and -not (Test-Path -LiteralPath $parentDir -PathType Container)) {
                New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
            }
            [IO.File]::WriteAllText($temporary, $json, [Text.UTF8Encoding]::new($false))
            if (Test-Path -LiteralPath $targetPath -PathType Leaf) {
                [IO.File]::Replace($temporary, $targetPath, $backup)
            } else {
                [IO.File]::Move($temporary, $targetPath)
            }
            return
        } catch {
            $lastError = $_
            Start-Sleep -Milliseconds 250
        } finally {
            Remove-Item -LiteralPath $temporary,$backup -Force -ErrorAction SilentlyContinue
        }
    }
    throw $lastError
}

function Write-UpdateStatus($status, [bool]$succeeded, [string]$failure) {
    $status.checkedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($succeeded) {
        $status.phase = 'updated'
        $status.currentVersion = $job.version
        $status.error = $null
    } else {
        $status.phase = 'failed'
        $status.error = $failure
    }
    Write-JsonAtomic $statusPath $status
    if ($resultPath) {
        Write-JsonAtomic $resultPath ([pscustomobject]@{
            version = $job.version
            succeeded = $succeeded
            error = if ($succeeded) { $null } else { $failure }
            checkedAt = $status.checkedAt
        })
    }
}

function Get-ExpectedArtifact {
    $stageRoot = [IO.Path]::GetFullPath((Join-Path $folder 'installer'))
    $full = [IO.Path]::GetFullPath($artifact)
    if (-not $full.StartsWith($stageRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'The staged Windows installer path is invalid.'
    }
    $file = Get-Item -LiteralPath $full
    if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $file.Length -ne $job.size -or (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash -ne $job.sha256) {
        throw 'The downloaded Papilot installer size or SHA-256 does not match the release.'
    }
    $full
}

function Get-InstalledVersion {
    $location = (Get-ItemProperty -LiteralPath $installKey -ErrorAction SilentlyContinue).InstallLocation
    if ($location -notmatch '^[A-Za-z]:\\' -or $location -match '["\r\n]' -or
        [IO.Path]::GetFullPath((Join-Path $location 'Papilot.exe')) -ne [IO.Path]::GetFullPath($job.executable)) {
        throw 'The Papilot installation folder changed before the installer could run.'
    }
    $executable = Get-Item -LiteralPath $job.executable
    if ($executable.PSIsContainer -or ($executable.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'The registered Papilot executable is invalid.'
    }
    $serverPkg = Join-Path $location 'resources\server\package.json'
    if (Test-Path -LiteralPath $serverPkg -PathType Leaf) {
        try {
            $parsed = Get-Content -LiteralPath $serverPkg -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($parsed.version) { return [string]$parsed.version }
        } catch { }
    }
    $version = [version]$executable.VersionInfo.FileVersion
    "$($version.Major).$($version.Minor).$($version.Build)"
}

function Wait-MatchingProcessesExit([string]$targetExecutable, [int]$timeoutMs = 15000) {
    $expected = [IO.Path]::GetFullPath($targetExecutable)
    $procName = [IO.Path]::GetFileNameWithoutExtension($expected)
    if (-not $procName) { return $true }
    $deadline = [DateTimeOffset]::UtcNow.AddMilliseconds($timeoutMs)
    while ($true) {
        $running = @(Get-Process -Name $procName -ErrorAction SilentlyContinue | Where-Object {
            try {
                $_.Path -and [IO.Path]::GetFullPath($_.Path) -ieq $expected
            } catch {
                $false
            }
        })
        if ($running.Count -eq 0) { return $true }
        if ([DateTimeOffset]::UtcNow -ge $deadline) { return $false }
        Start-Sleep -Milliseconds 300
    }
}

$parentExited = $false
$locked = $false
$succeeded = $false
$failure = $null
$mutex = $null
$statusWritten = $false

try {
    # Distinguish a reused PID from the desktop process that launched us.
    $parentExe = if ($job.parentExecutable) { [string]$job.parentExecutable } else { [string]$job.executable }
    $parent = Get-Process -Id $job.parent -ErrorAction SilentlyContinue
    if ($parent -and (-not $parent.Path -or [IO.Path]::GetFullPath($parent.Path) -ieq [IO.Path]::GetFullPath($parentExe)) -and -not $parent.WaitForExit(60000)) {
        throw 'Papilot did not close before the installer could run. Close it and retry the update.'
    }
    $parentExited = $true
    $status = Read-UpdateStatus
    if (-not (Test-UpdateOwnership $status)) {
        throw 'Papilot did not confirm the installer handoff.'
    }

    # Serialize Windows installer handoffs in this session.
    $mutex = [Threading.Mutex]::new($false, 'Local\Papilot.WindowsInstallerUpdate')
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another Papilot installer update is in progress.' }

    # Wait briefly for Electron child processes (GPU/renderer/utility) of this
    # executable — and in portable mode the outer wrapper stub — to finish exiting.
    if (-not (Wait-MatchingProcessesExit $parentExe 15000)) {
        throw 'Papilot was reopened before the installer could run. Close it and retry the update.'
    }
    if ([IO.Path]::GetFullPath([string]$job.executable) -ine [IO.Path]::GetFullPath($parentExe) -and -not (Wait-MatchingProcessesExit $job.executable 15000)) {
        throw 'Papilot was reopened before the installer could run. Close it and retry the update.'
    }

    $verifiedArtifact = Get-ExpectedArtifact

    if ($mode -eq 'portable') {
        $targetExe = [IO.Path]::GetFullPath($job.executable)
        $currentItem = Get-Item -LiteralPath $targetExe
        if ($currentItem.PSIsContainer -or ($currentItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'The portable Papilot executable is invalid.'
        }
        $backupExe = "$targetExe.papilot-backup"
        $swapped = $false
        Write-Log "Replacing portable Papilot with $($job.version)."
        try {
            Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue
            [IO.File]::Move($targetExe, $backupExe)
            try {
                [IO.File]::Move($verifiedArtifact, $targetExe)
                $swapped = $true
            } catch {
                if (Test-Path -LiteralPath $backupExe -PathType Leaf) {
                    [IO.File]::Move($backupExe, $targetExe)
                }
                throw
            }
        } finally {
            if ($swapped) { Remove-Item -LiteralPath $backupExe -Force -ErrorAction SilentlyContinue }
        }
        $succeeded = $true
        Write-Log "Replaced portable Papilot with $($job.version)."
    } else {
        $installed = Get-InstalledVersion
        if ($installed -cne $job.version) {
            Write-Log "Installing Papilot $($job.version)."
            # An in-place NSIS upgrade can take several minutes. Do not terminate
            # the installer during file replacement.
            $process = Start-Process -FilePath $verifiedArtifact -ArgumentList '/S /currentuser' -PassThru -Wait -WindowStyle Hidden
            if ($process.ExitCode -ne 0) { throw "The Papilot installer exited with code $($process.ExitCode)." }
        }
        $after = Get-InstalledVersion
        $baseTarget = ($job.version -replace '-dev\.[a-f0-9]{40}$', '')
        $expectedPrefix = if ($job.expectedVersionPrefix) { [string]$job.expectedVersionPrefix } else { '' }
        $matchesPrefix = $expectedPrefix -and $after.StartsWith($expectedPrefix, [System.StringComparison]::Ordinal)
        if ($after -cne $job.version -and $after -cne $baseTarget -and -not $matchesPrefix) {
            throw "The installed Papilot executable did not report version $($job.version)."
        }
        $succeeded = $true
        Write-Log "Verified Papilot $($job.version)."
    }
} catch {
    $failure = $_.Exception.Message
    Write-Log $failure
} finally {
    try {
        $status = Read-UpdateStatus
        if (Test-UpdateOwnership $status) {
            try {
                Write-UpdateStatus $status $succeeded $failure
                $statusWritten = $true
            } finally {
                Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
                if ($mode -ne 'portable' -or -not $succeeded) {
                    Remove-Item -LiteralPath $artifact -Force -ErrorAction SilentlyContinue
                }
                if ($parentExited -and $statusWritten -and (Test-Path -LiteralPath $job.executable -PathType Leaf)) {
                    [Environment]::SetEnvironmentVariable('PSModulePath', $job.psModulePath)
                    Start-Process -FilePath $job.executable -WorkingDirectory ([IO.Path]::GetDirectoryName($job.executable))
                }
            }
        }
    } catch { Write-Log $_.Exception.Message }
    finally {
        if ($locked) { $mutex.ReleaseMutex() }
        if ($mutex) { $mutex.Dispose() }
        Set-Location -LiteralPath $folder
        Remove-Item -LiteralPath (Join-Path $PSScriptRoot 'job.json'),$PSCommandPath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $PSScriptRoot -Force -ErrorAction SilentlyContinue
    }
}
