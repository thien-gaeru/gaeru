[CmdletBinding()]
param(
    [ValidateSet("Verify", "VerifyPortable", "TestDatabaseRestore", "PullFromGoogleDrive", "FailoverToPC")]
    [string]$Mode = "Verify",
    [string]$PortableFile = '',
    [string]$RestoreEnvFile = '',
    [string]$BackupRoot = "E:\GAERU_Backups\mi6",
    [switch]$StrictCommitMatch
)

$ErrorActionPreference = "Stop"
$scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$repoRoot = Split-Path -Parent $scriptRoot
. (Join-Path $scriptRoot 'database-backup.ps1')

function Find-GpgTool {
    $cmd = Get-Command gpg.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    foreach ($candidate in @('C:\Program Files\GnuPG\bin\gpg.exe', 'C:\Program Files (x86)\GnuPG\bin\gpg.exe')) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
    }
    throw "Missing failover prerequisite: gpg.exe"
}

function Get-CanonicalTempRoot {
    $rawTemp = [IO.Path]::GetFullPath($env:TEMP)
    if (Test-Path -LiteralPath $rawTemp -PathType Container) {
        return (Resolve-Path -LiteralPath $rawTemp).ProviderPath.TrimEnd('\')
    }
    return $rawTemp.TrimEnd('\')
}

function Get-EnvFileValue([string]$EnvFile, [string]$Key) {
    if (-not $EnvFile -or -not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { return $null }
    $content = [System.IO.File]::ReadAllText($EnvFile)
    $escapedKey = [regex]::Escape($Key)
    $envMatches = [regex]::Matches($content, "(?m)^\s*(?:export\s+)?${escapedKey}\s*=\s*([^\r\n]*)")
    if ($envMatches.Count -eq 0) { return $null }
    $value = $envMatches[$envMatches.Count - 1].Groups[1].Value.Trim()
    if (-not $value) { return $null }
    if ($value.StartsWith('"') -or $value.StartsWith("'") -or $value.StartsWith('`')) {
        $quote = [regex]::Escape($value.Substring(0, 1))
        $quoted = [regex]::Match($value, ('^' + $quote + '(.*)' + $quote + '\s*(?:#.*)?$'))
        if (-not $quoted.Success) { throw "$Key in $EnvFile has invalid quoting." }
        $value = $quoted.Groups[1].Value.Trim()
    } else {
        $value = ($value -split '#', 2)[0].Trim()
    }
    if (-not $value) { return $null }
    return $value
}

function Set-EnvFileValue([string]$EnvFile, [string]$Key, [string]$Value) {
    $envRaw = if (Test-Path -LiteralPath $EnvFile -PathType Leaf) {
        [System.IO.File]::ReadAllText($EnvFile)
    } else {
        ""
    }
    $escapedKey = [regex]::Escape($Key)
    $pattern = "(?m)^\s*(?:export\s+)?${escapedKey}\s*=[^\r\n]*"
    if ([regex]::IsMatch($envRaw, $pattern)) {
        $safeReplacement = ("${Key}=${Value}").Replace('$', '$$')
        $envRaw = [regex]::Replace($envRaw, $pattern, $safeReplacement)
    } else {
        $sep = if ($envRaw.Length -gt 0 -and -not $envRaw.EndsWith("`n")) { "`n" } else { "" }
        $envRaw = $envRaw + $sep + "${Key}=${Value}`n"
    }
    [System.IO.File]::WriteAllText($EnvFile, $envRaw, [System.Text.UTF8Encoding]::new($false))
}

function Resolve-GaeruMediaRoot([string]$RepoRoot, [string]$EnvFile) {
    $raw = Get-EnvFileValue -EnvFile $EnvFile -Key 'MEDIA_ROOT'
    if (-not $raw -and $env:MEDIA_ROOT) { $raw = $env:MEDIA_ROOT.Trim() }
    if (-not $raw) { $raw = Join-Path $RepoRoot 'media' }
    if ($raw -match '^\\\\') {
        throw "MEDIA_ROOT must be a local drive path, not a UNC share: $raw"
    }
    if (-not [IO.Path]::IsPathRooted($raw)) {
        throw "MEDIA_ROOT must be an absolute path: $raw"
    }
    $full = [IO.Path]::GetFullPath($raw).TrimEnd('\')
    $pathRoot = [IO.Path]::GetPathRoot($full).TrimEnd('\')
    if ($full -ieq $pathRoot) {
        throw "MEDIA_ROOT must not point to a drive root: $full"
    }
    $repoFull = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
    $forbidden = @(
        $repoFull,
        $env:SystemRoot,
        $env:ProgramFiles,
        ${env:ProgramFiles(x86)},
        $env:USERPROFILE,
        $(if ($env:USERPROFILE) { Split-Path -Parent $env:USERPROFILE } else { $null })
    ) | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') }
    foreach ($bad in $forbidden) {
        if ($full -ieq $bad) {
            throw "MEDIA_ROOT points to an unsafe directory: $full"
        }
    }
    foreach ($repoDir in @('.git', 'node_modules', 'src', 'scripts', 'test', 'db', 'docs', 'logs', 'public')) {
        $unsafeSub = (Join-Path $repoFull $repoDir).TrimEnd('\')
        if ($full -ieq $unsafeSub -or $full.StartsWith($unsafeSub + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw "MEDIA_ROOT points inside a protected repository directory: $full"
        }
    }
    if (Test-Path -LiteralPath $full) {
        $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
        if (-not $item.PSIsContainer) {
            throw "MEDIA_ROOT exists but is not a directory: $full"
        }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "MEDIA_ROOT must not be a symlink or junction: $full"
        }
    }
    return $full
}

function Assert-LoopbackPgHost([string]$PgHost, [string]$ContextLabel) {
    $normHost = if ($PgHost) { $PgHost.Trim().ToLowerInvariant() } else { '' }
    if ($normHost -notin @('localhost', '127.0.0.1', '::1')) {
        throw "$ContextLabel requires a local loopback PostgreSQL host (localhost, 127.0.0.1, or ::1); refusing target host '$PgHost'."
    }
}

function Assert-SafeTarArchive([string]$ArchivePath, [switch]$ReturnMetadata) {
    $tarGuard = Join-Path $scriptRoot 'tar-archive-guard.cjs'
    if (-not (Test-Path -LiteralPath $tarGuard -PathType Leaf)) {
        throw "Missing tar archive security guard: $tarGuard"
    }
    $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $guardArgs = if ($ReturnMetadata) { @($tarGuard, $ArchivePath, '--summary-json') } else { @($tarGuard, $ArchivePath) }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $raw = & $nodeExe @guardArgs 2>&1
        $guardExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $stdoutLines = @($raw | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { [string]$_ })
    $stderrLines = @($raw | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.ToString() })
    if ($guardExit -ne 0) {
        $reason = ($stderrLines -join ' ').Trim()
        throw "Unsafe or invalid tar archive ${ArchivePath}: $reason"
    }
    if ($ReturnMetadata) {
        return (($stdoutLines -join "`n") | ConvertFrom-Json -ErrorAction Stop)
    }
    return ,$stdoutLines
}

if ($Mode -eq "TestDatabaseRestore") {
    if (!$RestoreEnvFile) { throw 'Specify -RestoreEnvFile for a dedicated local PostgreSQL restore instance.' }
    $applicationEnv = [IO.Path]::GetFullPath((Join-Path $repoRoot '.env'))
    $restoreEnv = (Resolve-Path -LiteralPath $RestoreEnvFile).ProviderPath
    if ($restoreEnv -eq $applicationEnv) { throw 'The application .env cannot be used for restoration.' }
    $restoreConnection = Get-GaeruBackupConnection -EnvFile $restoreEnv
    if ($restoreConnection.PGHOST.ToLowerInvariant() -notin @('localhost', '127.0.0.1', '::1') -or $restoreConnection.PGPORT -eq '5432') {
        throw 'Restore requires a dedicated loopback PostgreSQL instance on a non-default port.'
    }
    if (Test-Path -LiteralPath $applicationEnv -PathType Leaf) {
        $appTarget = Get-GaeruBackupConnection -EnvFile $applicationEnv
        if ($restoreConnection.PGPORT -eq $appTarget.PGPORT) {
            throw 'The restore instance must use a different port from the application database.'
        }
    }
}

$pgDir = Join-Path $BackupRoot "pg"
$mediaDir = Join-Path $BackupRoot "media"

function Find-PgTool([string]$ExeName) {
    $found = Get-ChildItem -LiteralPath "C:\Program Files\PostgreSQL" -Filter $ExeName -Recurse -ErrorAction SilentlyContinue |
        Sort-Object @{ Expression = { try { [version]$_.VersionInfo.FileVersion } catch { [version]"0.0" } }; Descending = $true }, FullName |
        Select-Object -First 1 -ExpandProperty FullName
    if (-not $found) { throw "$ExeName not found in C:\Program Files\PostgreSQL" }
    return $found
}

function Get-NewestBackupFile([string]$Dir, [string]$Filter) {
    $file = Get-ChildItem -LiteralPath $Dir -Filter $Filter -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch '-latest\.' -and $_.Name -notmatch '\.sha256$' -and $_.Name -notmatch '-globals-' } |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if (-not $file) { throw "No backup file matching $Filter found in $Dir" }
    return $file.FullName
}

function Test-Sha256CompanionValid([string]$FilePath) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
    if ((Get-Item -LiteralPath $FilePath).Length -le 0) { return $false }
    try {
        Assert-Sha256Companion -FilePath $FilePath | Out-Null
        return $true
    } catch {
        return $false
    }
}

function Get-LatestCompletePgBackupSet([string]$Dir) {
    $dumps = Get-ChildItem -LiteralPath $Dir -Filter "gaeru_store-20*.dump.gpg" -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch '-latest\.' -and $_.Name -notmatch '\.sha256$' -and $_.Name -notmatch '-globals-' } |
        Sort-Object @{ Expression = { $_.Name }; Descending = $true }, @{ Expression = { $_.LastWriteTime }; Descending = $true }
    foreach ($dump in $dumps) {
        if ($dump.Name -notmatch '^gaeru_store-(20.+)\.dump\.gpg$') { continue }
        $stamp = $Matches[1]
        $sqlPath = Join-Path $Dir "gaeru_store-${stamp}.sql.gz.gpg"
        $globalsPath = Join-Path $Dir "gaeru_store-globals-${stamp}.sql.gz.gpg"
        if ((Test-Sha256CompanionValid $dump.FullName) -and (Test-Sha256CompanionValid $sqlPath)) {
            $validGlobals = if (Test-Sha256CompanionValid $globalsPath) { $globalsPath } else { $null }
            return @{
                Stamp = $stamp
                DumpFile = $dump.FullName
                SqlFile = $sqlPath
                GlobalsFile = $validGlobals
            }
        }
    }
    throw "No complete, SHA-256 verified PostgreSQL backup set (matching <STAMP> .dump.gpg + .sql.gz.gpg + .sha256) found in $Dir"
}

function Get-LatestCompleteMediaBackup([string]$Dir) {
    $archives = Get-ChildItem -LiteralPath $Dir -Filter "gaeru-media-config-*.tar.gz.gpg" -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch '-latest\.' -and $_.Name -notmatch '\.sha256$' } |
        Sort-Object @{ Expression = { $_.Name }; Descending = $true }, @{ Expression = { $_.LastWriteTime }; Descending = $true }
    foreach ($archive in $archives) {
        if (Test-Sha256CompanionValid $archive.FullName) {
            return $archive.FullName
        }
    }
    throw "No complete, SHA-256 verified Media backup (.tar.gz.gpg + .sha256) found in $Dir"
}

function Assert-Sha256Companion([string]$FilePath) {
    $shaFile = "${FilePath}.sha256"
    if (-not (Test-Path -LiteralPath $shaFile)) {
        throw "Missing SHA256 file: $shaFile"
    }
    $rawSha = Get-Content -LiteralPath $shaFile -Raw
    $expected = if ($null -ne $rawSha) { (($rawSha.Trim() -split '\s+')[0]).ToLowerInvariant() } else { "" }
    if ($expected -notmatch '^[0-9a-f]{64}$') {
        throw "Invalid or empty SHA256 companion file: $shaFile"
    }
    $actual = Get-GaeruBackupSha256 $FilePath
    if ($expected -ne $actual) {
        throw "SHA256 mismatch for $FilePath (expected $expected, got $actual)"
    }
    return $actual
}

if ($Mode -eq "PullFromGoogleDrive") {
    $rclone = (Get-Command rclone -ErrorAction SilentlyContinue).Source
    if (-not $rclone) {
        $rclone = Get-ChildItem -Path "$env:LOCALAPPDATA\Microsoft\WinGet\Packages" -Filter "rclone.exe" -Recurse -ErrorAction SilentlyContinue |
            Select-Object -First 1 -ExpandProperty FullName
    }
    if (-not $rclone) { throw "rclone.exe not found" }
    Write-Output "=== Pulling Latest Backups from Google Drive (gdrive:GAERU_Backups) -> $BackupRoot ==="
    foreach ($sub in @("pg", "media")) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & $rclone copy "gdrive:GAERU_Backups/$sub" (Join-Path $BackupRoot $sub) --transfers 2
            $rcloneExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($rcloneExit -ne 0) { throw "rclone copy failed for $sub" }
    }
    $Mode = "Verify"
}

function Warn-IfNewerIncompleteBackups([string]$Dir, [string]$Filter, [string]$SelectedFilePath, [string]$Label) {
    if (-not $SelectedFilePath) { return }
    $selectedName = [IO.Path]::GetFileName($SelectedFilePath)
    $newerCandidates = @(Get-ChildItem -LiteralPath $Dir -Filter $Filter -File -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Name -notmatch '-latest\.' -and $_.Name -notmatch '\.sha256$' -and $_.Name -notmatch '-globals-' -and
            ([string]::CompareOrdinal($_.Name, $selectedName) -gt 0)
        } |
        Select-Object -ExpandProperty Name)
    if ($newerCandidates.Count -gt 0) {
        Write-Warning "Skipped newer incomplete/unverified $Label backup(s): $($newerCandidates -join ', '); falling back to $selectedName."
    }
}

if ($Mode -eq "VerifyPortable" -or (($Mode -eq "TestDatabaseRestore" -or $Mode -eq "FailoverToPC") -and $PortableFile)) {
    if (!$PortableFile -or !(Test-Path -LiteralPath $PortableFile -PathType Leaf)) { throw "Supply a portable encrypted SQL backup with -PortableFile." }
    $newestPgSql = (Get-Item -LiteralPath $PortableFile).FullName
    Assert-Sha256Companion -FilePath $newestPgSql | Out-Null
    if ($Mode -eq "VerifyPortable") {
        $gpg = Find-GpgTool
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & node.exe (Join-Path $scriptRoot 'portable-database-backup.cjs') verify $gpg $newestPgSql
            $verifyExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($verifyExit -ne 0) { throw "Could not verify the portable encrypted database backup." }
        Write-Output "Verified the ciphertext checksum, decryption, gzip stream and PostgreSQL completion footer."
        return
    }
    if ($Mode -eq "FailoverToPC") {
        $newestMedia = Get-LatestCompleteMediaBackup -Dir $mediaDir
        Warn-IfNewerIncompleteBackups -Dir $mediaDir -Filter "gaeru-media-config-*.tar.gz.gpg" -SelectedFilePath $newestMedia -Label "Media"
    }
} else {
    $pgSet = Get-LatestCompletePgBackupSet -Dir $pgDir
    $newestPg = $pgSet.DumpFile
    $newestPgSql = $pgSet.SqlFile
    $newestMedia = Get-LatestCompleteMediaBackup -Dir $mediaDir
    Warn-IfNewerIncompleteBackups -Dir $pgDir -Filter "gaeru_store-20*.dump.gpg" -SelectedFilePath $newestPg -Label "PostgreSQL"
    Warn-IfNewerIncompleteBackups -Dir $mediaDir -Filter "gaeru-media-config-*.tar.gz.gpg" -SelectedFilePath $newestMedia -Label "Media"
}

function Protect-TempPath([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Private staging path must not be a link.' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $allowed = @($user.Value, 'S-1-5-18', 'S-1-5-32-544') | Select-Object -Unique
    $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($entry in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
        $acl.RemoveAccessRuleSpecific($entry)
    }
    $inheritance = if ($item.PSIsContainer) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    foreach ($sid in $allowed) {
        $identity = [Security.Principal.SecurityIdentifier]::new($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($identity, 'FullControl', $inheritance, 'None', 'Allow'))
    }
    Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop
    $actual = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$actual.AreAccessRulesProtected -or $rules.Count -ne @($allowed).Count -or
        @($rules | Where-Object { $_.IdentityReference.Value -notin $allowed -or $_.AccessControlType -ne 'Allow' -or
            $_.IsInherited -or $_.FileSystemRights -ne 'FullControl' }).Count) {
        throw 'Could not verify private staging permissions.'
    }
}

function Remove-RestoreTempFile([string]$Path) {
    if ($Path) {
        try {
            if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Force -ErrorAction Stop }
            $parentPath = Split-Path -Parent $Path
            if (Test-Path -LiteralPath $parentPath -PathType Container) {
                $dir = Get-Item -LiteralPath $parentPath -ErrorAction Stop
                $parentResolved = (Resolve-Path -LiteralPath $dir.Parent.FullName).ProviderPath.TrimEnd('\')
                $canonicalTemp = Get-CanonicalTempRoot
                if ($dir.Name -match '^gaeru_dr_private_[0-9a-f]{32}$' -and
                    $parentResolved -ieq $canonicalTemp -and
                    -not ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    [IO.Directory]::Delete($dir.FullName, $false)
                }
            }
        }
        catch { Write-Warning "Could not remove a private restore file: $Path" }
    }
}

function New-RestoreTempFile([string]$Suffix) {
    $dir = Join-Path (Get-CanonicalTempRoot) ('gaeru_dr_private_' + [guid]::NewGuid().ToString('N'))
    $path = Join-Path $dir ('data' + $Suffix)
    New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
    try {
        Protect-TempPath $dir
        New-Item -ItemType File -Path $path -ErrorAction Stop | Out-Null
        return $path
    } catch {
        Remove-RestoreTempFile $path
        throw
    }
}

function Assert-OpenPgpEnvelope([string]$FilePath) {
    $gpgExe = Find-GpgTool
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $pktOut = & $gpgExe --batch --no-tty --list-packets -- $FilePath 2>&1
        $pktExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $pktText = ($pktOut | ForEach-Object { $_.ToString() }) -join "`n"
    if ($pktExit -ne 0 -or $pktText -notmatch 'pubkey enc packet') {
        throw "Invalid or corrupted OpenPGP envelope: $FilePath"
    }
}

function Invoke-GpgDecryptToTemp([string]$SourcePath, [string]$Suffix = ".tmp") {
    $gpgExe = Find-GpgTool
    $tmpPlain = New-RestoreTempFile $Suffix
    $prevEap = $ErrorActionPreference
    $retain = $false
    try {
        Protect-TempPath $tmpPlain
        $ErrorActionPreference = "Continue"
        & $gpgExe --batch --yes --decrypt --output $tmpPlain $SourcePath
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tmpPlain)) { throw 'GPG decryption failed.' }
        Protect-TempPath $tmpPlain
        $retain = $true
        return $tmpPlain
    } finally {
        $ErrorActionPreference = $prevEap
        if (!$retain) { Remove-RestoreTempFile $tmpPlain }
    }
}

function Expand-GzipToTempSql([string]$GzPath) {
    $decryptedGz = $null
    $gzInputPath = $GzPath
    $tmpSql = $null
    $retain = $false
    $inStream = $outStream = $gz = $null
    try {
        if ($GzPath -match '\.gpg$') {
            $decryptedGz = Invoke-GpgDecryptToTemp -SourcePath $GzPath -Suffix ".sql.gz"
            $gzInputPath = $decryptedGz
        }
        $tmpSql = New-RestoreTempFile '.sql'
        $inStream = [System.IO.File]::OpenRead($gzInputPath)
        $outStream = [System.IO.File]::Create($tmpSql)
        $gz = New-Object System.IO.Compression.GZipStream($inStream, [System.IO.Compression.CompressionMode]::Decompress)
        $gz.CopyTo($outStream)
        $outStream.Flush()
        $retain = $true
        return $tmpSql
    } finally {
        try { foreach ($stream in @($gz,$outStream,$inStream)) { if ($stream) { $stream.Dispose() } } }
        finally {
            Remove-RestoreTempFile $decryptedGz
            if (!$retain) { Remove-RestoreTempFile $tmpSql }
        }
    }
}

function Set-ScopedPgEnvironment([hashtable]$Connection) {
    $saved = @{}
    $existingPgKeys = @((Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | Select-Object -ExpandProperty Name)) + @($Connection.Keys)
    foreach ($k in ($existingPgKeys | Select-Object -Unique)) {
        $saved[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        [Environment]::SetEnvironmentVariable($k, $null, "Process")
    }
    foreach ($k in $Connection.Keys) {
        [Environment]::SetEnvironmentVariable($k, $Connection[$k], "Process")
    }
    return $saved
}

function Restore-ScopedEnvironment([hashtable]$Saved) {
    if (-not $Saved) { return }
    foreach ($k in $Saved.Keys) {
        [Environment]::SetEnvironmentVariable($k, $Saved[$k], "Process")
    }
}

function Stop-GaeruProcessesOrdered([string]$RepoRoot, [string]$WatchdogPath, [int]$Port) {
    $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if ($nodeExe -and (Test-Path -LiteralPath $WatchdogPath -PathType Leaf)) {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & $nodeExe $WatchdogPath stop 2>&1 | Out-Null
        } finally {
            $ErrorActionPreference = $prevEap
        }
    }

    # Stop supervisor first so it cannot respawn workers, then cluster master, then workers/sync.
    $phases = @(
        @('*watchdog-supervisor.js*'),
        @('*cluster-master.js*', '*cluster.js*'),
        @('*server.js*', '*realtime-cluster-sync.js*')
    )
    $repoNorm = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
    foreach ($patterns in $phases) {
        $targets = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
            if (-not $_.CommandLine) { return $false }
            $cmdNorm = $_.CommandLine.Replace('/', '\')
            if ($cmdNorm -notlike "*$repoNorm*") { return $false }
            foreach ($pat in $patterns) {
                if ($cmdNorm -like $pat) { return $true }
            }
            return $false
        })
        foreach ($proc in $targets) {
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
        if ($targets.Count -gt 0) {
            $deadline = (Get-Date).AddSeconds(5)
            while ((Get-Date) -lt $deadline) {
                $stillAlive = @($targets | Where-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
                if ($stillAlive.Count -eq 0) { break }
                Start-Sleep -Milliseconds 200
            }
        }
    }

    $portDeadline = (Get-Date).AddSeconds(6)
    while ((Get-Date) -lt $portDeadline) {
        $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        if (-not $listener) { break }
        Start-Sleep -Milliseconds 250
    }
    $remainingListener = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($remainingListener) {
        $ownerPids = ($remainingListener | Select-Object -ExpandProperty OwningProcess -Unique) -join ', '
        Write-Warning "Port $Port is still listening (PID: $ownerPids) after stopping GAERU processes."
    }

    $logsDir = Join-Path $RepoRoot 'logs'
    foreach ($staleFile in @('supervisor.pid', 'server.pid', 'cluster.pid', 'cluster-sync.pid', 'cloudflared.pid', 'stop.signal', 'reload.signal')) {
        $fp = Join-Path $logsDir $staleFile
        if (Test-Path -LiteralPath $fp -PathType Leaf) {
            Remove-Item -LiteralPath $fp -Force -ErrorAction SilentlyContinue
        }
    }
}

if ($Mode -eq "Verify") {
    Write-Output "=== [1/2] Verifying PostgreSQL Backups (.dump.gpg + portable .sql.gz.gpg) on PC ==="
    $gpgExe = Find-GpgTool
    $pgHash = Assert-Sha256Companion -FilePath $newestPg
    Assert-OpenPgpEnvelope -FilePath $newestPg
    $pgSqlHash = Assert-Sha256Companion -FilePath $newestPgSql
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & node.exe (Join-Path $scriptRoot 'portable-database-backup.cjs') verify $gpgExe $newestPgSql
        $verifyExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($verifyExit -ne 0) {
        throw "Could not verify encrypted portable SQL backup (decryption, gzip stream, or dump completion footer): $newestPgSql"
    }
    Write-Output "OK: $([IO.Path]::GetFileName($newestPg)) (sha256=$pgHash | OpenPGP envelope verified)"
    Write-Output "OK: $([IO.Path]::GetFileName($newestPgSql)) (sha256=$pgSqlHash | streamed decrypt + gzip + dump footer verified)"

    Write-Output "=== [2/2] Verifying Media + Codebase + Server Config Encrypted Archive on PC ==="
    $mediaHash = Assert-Sha256Companion -FilePath $newestMedia
    $tmpMediaTar = Invoke-GpgDecryptToTemp -SourcePath $newestMedia -Suffix ".tar.gz"
    try {
        $tarMeta = Assert-SafeTarArchive -ArchivePath $tmpMediaTar -ReturnMetadata
        if (-not $tarMeta.hasMedia -or [int]$tarMeta.mediaFileCount -lt 1) {
            throw "Media backup archive contains no media files under userdata/storage/apps/gaeru/media: $newestMedia"
        }
    } finally {
        Remove-RestoreTempFile $tmpMediaTar
    }
    $commitLabel = if ($tarMeta.sourceCommit) { $tarMeta.sourceCommit } else { "unknown" }
    Write-Output "OK: $([IO.Path]::GetFileName($newestMedia)) | sha256=$mediaHash | Archive entries=$($tarMeta.entryCount) | Media files=$($tarMeta.mediaFileCount) | Source commit=$commitLabel"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $secKeys = & $gpgExe --batch --with-colons --list-secret-keys 46927A8544DF70FBEE48928F69240E0EB1FF3925 2>$null
        $gpgListExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    $hasSecretKey = ($gpgListExit -eq 0 -and [bool]($secKeys -match '^sec:'))
    Write-Output "OK: Windows Secret Key Present=$([bool]$hasSecretKey) (Mail hosted on iCloud+ Custom Domain)"
    Write-Output "=== OFFSITE BACKUP FILE CHECKS COMPLETE. DATABASE RESTORE TEST REQUIRED ==="
}
elseif ($Mode -eq "TestDatabaseRestore") {
    Write-Output "=== Running Isolated Dry-Run PostgreSQL Restore Test on PC ==="
    $conn = $restoreConnection
    $psql = Find-PgTool "psql.exe"
    $savedEnv = Set-ScopedPgEnvironment -Connection $conn

    $testDb = "gaeru_dr_verify_" + [guid]::NewGuid().ToString("N")
    $created = $false
    $tmpSql = $null
    $psqlErrFile = $null
    $prevEA = $ErrorActionPreference
    try {
        Assert-Sha256Companion -FilePath $newestPgSql | Out-Null
        $tmpSql = Expand-GzipToTempSql -GzPath $newestPgSql
        $psqlErrFile = New-RestoreTempFile '.log'
        $ErrorActionPreference = "Continue"
        & $psql -q -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE $testDb;" 2>$psqlErrFile | Out-Null
        if ($LASTEXITCODE -ne 0) {
            $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { (Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue).Trim() } else { "" }
            throw "Could not create isolated verification database: $errDetail"
        }
        $created = $true
        & $psql -q -v ON_ERROR_STOP=1 -d $testDb -f $tmpSql 2>$psqlErrFile | Out-Null
        if ($LASTEXITCODE -ne 0) {
            $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { (Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue).Trim() } else { "" }
            throw "psql restore failed: $errDetail"
        }
        $counts = & $psql -q -v ON_ERROR_STOP=1 -tA -d $testDb -c "SELECT 'public_tables=' || count(*) FROM pg_tables WHERE schemaname='public' UNION ALL SELECT 'products=' || count(*) FROM products UNION ALL SELECT 'orders=' || count(*) FROM orders UNION ALL SELECT 'media_upload_originals=' || count(*) FROM media_upload_originals;"
        if ($LASTEXITCODE -ne 0) { throw "psql verification query failed" }
        Write-Output "Database restore and sample queries succeeded from $([IO.Path]::GetFileName($newestPgSql)):"
        $counts | ForEach-Object { Write-Output "  $_" }
    } finally {
        $ErrorActionPreference = "Continue"
        try {
            Remove-RestoreTempFile $tmpSql
            Remove-RestoreTempFile $psqlErrFile
            if ($created) {
                & $psql -q -d postgres -c "DROP DATABASE $testDb;" *>$null
                if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not remove the isolated verification database.' }
            }
        } finally {
            Restore-ScopedEnvironment -Saved $savedEnv
            $ErrorActionPreference = $prevEA
        }
    }
}
elseif ($Mode -eq "FailoverToPC") {
    Write-Output "=== EMERGENCY FAILOVER: Restoring Latest Mi 6 State to PC and Starting Server ==="
    Assert-Sha256Companion -FilePath $newestPgSql | Out-Null
    Assert-Sha256Companion -FilePath $newestMedia | Out-Null

    $gpgExe = Find-GpgTool
    $watchdog = Join-Path $scriptRoot 'watchdog-supervisor.js'
    $envPath = Join-Path $repoRoot '.env'
    $schemaContractScript = Join-Path $repoRoot 'src/schema-contract.js'
    foreach ($required in @(
        $watchdog,
        (Join-Path $scriptRoot 'tar-archive-guard.cjs'),
        (Join-Path $repoRoot 'src/server.js'),
        (Join-Path $repoRoot 'src/cluster-master.js'),
        $schemaContractScript,
        (Join-Path $repoRoot 'release-schema-contract.json'),
        $envPath,
        (Join-Path $repoRoot 'node_modules/dotenv/package.json'),
        $gpgExe
    )) {
        if (!(Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing failover prerequisite: $required" }
    }
    foreach ($tool in @('node.exe', 'tar.exe', 'robocopy.exe')) {
        Get-Command $tool -CommandType Application -ErrorAction Stop | Out-Null
    }
    $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    $psql = Find-PgTool "psql.exe"

    $mediaDest = Resolve-GaeruMediaRoot -RepoRoot $repoRoot -EnvFile $envPath
    $conn = Get-GaeruBackupConnection -EnvFile $envPath
    Assert-LoopbackPgHost -PgHost $conn.PGHOST -ContextLabel "FailoverToPC"

    # Validate .env passes production config schema BEFORE stopping services or touching the DB.
    $configCheckCode = "const fs=require('node:fs'),path=require('node:path'),dotenv=require('dotenv');const root=process.argv[1];const envFile=process.argv[2];const {loadConfig}=require(path.join(root,'src','config.js'));const parsed=dotenv.parse(fs.readFileSync(envFile,'utf8'));loadConfig({...parsed,NODE_ENV:'production'});"
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $cfgOut = & $nodeExe -e $configCheckCode $repoRoot $envPath 2>&1
        $cfgExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($cfgExit -ne 0) {
        $cfgErr = ($cfgOut | ForEach-Object { $_.ToString() }) -join ' '
        throw "PC .env is not valid for NODE_ENV=production failover: $cfgErr"
    }

    $cloudflaredExe = if ($env:CLOUDFLARED_EXE) {
        $env:CLOUDFLARED_EXE
    } else {
        Join-Path $(if (${env:ProgramFiles(x86)}) { ${env:ProgramFiles(x86)} } else { $env:ProgramFiles }) 'cloudflared\cloudflared.exe'
    }
    $cloudflaredConfig = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cloudflared\config.yml'
    if (-not (Test-Path -LiteralPath $cloudflaredExe -PathType Leaf) -or -not (Test-Path -LiteralPath $cloudflaredConfig -PathType Leaf)) {
        Write-Warning "Cloudflare Tunnel binary or config not found ($cloudflaredExe / $cloudflaredConfig). Origin will start locally without public tunnel."
    }

    $port = 3000
    if ($env:PORT) {
        $port = [int]$env:PORT
    } else {
        $envPort = Get-EnvFileValue -EnvFile $envPath -Key 'PORT'
        if ($envPort -and $envPort -match '^\d+$') { $port = [int]$envPort }
    }

    $tempExtract = Join-Path (Get-CanonicalTempRoot) ("gaeru_dr_extract_" + [guid]::NewGuid().ToString('N'))
    $savedEnv = $null
    $savedNodeEnv = [Environment]::GetEnvironmentVariable("NODE_ENV", "Process")
    $tmpSql = $null
    $tmpMediaTar = $null
    try {
        $tmpSql = Expand-GzipToTempSql -GzPath $newestPgSql
        $tmpMediaTar = Invoke-GpgDecryptToTemp -SourcePath $newestMedia -Suffix ".tar.gz"
        $tarMeta = Assert-SafeTarArchive -ArchivePath $tmpMediaTar -ReturnMetadata
        if (-not $tarMeta.hasMedia -or [int]$tarMeta.mediaFileCount -lt 1) {
            throw "Media backup archive contains no media files under userdata/storage/apps/gaeru/media: $newestMedia"
        }

        if ($tarMeta.sourceCommit) {
            $gitCmd = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($gitCmd) {
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = "Continue"
                try {
                    $localHead = (& $gitCmd.Source -C $repoRoot rev-parse HEAD 2>$null | Select-Object -First 1)
                    $gitExit = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($gitExit -eq 0 -and $localHead) {
                    $localSha = $localHead.Trim().ToLowerInvariant()
                    if ($localSha -ne $tarMeta.sourceCommit.ToLowerInvariant()) {
                        $driftMsg = "Local PC commit ($localSha) differs from Mi 6 backup source commit ($($tarMeta.sourceCommit))."
                        if ($StrictCommitMatch) {
                            throw "$driftMsg Refusing failover because -StrictCommitMatch is enabled."
                        }
                        Write-Warning "$driftMsg Schema compatibility will still be enforced fail-closed; run git pull / npm ci if code changed."
                    } else {
                        Write-Output "OK: Local PC commit matches Mi 6 backup source commit ($localSha)."
                    }
                }
            }
        }

        New-Item -ItemType Directory -Path $tempExtract -ErrorAction Stop | Out-Null
        Protect-TempPath $tempExtract
        $extractTargets = @("userdata/storage/apps/gaeru/media")
        if ($tarMeta.hasPublicUploadsFiles) {
            $extractTargets += "userdata/storage/apps/gaeru/public/uploads"
        }
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & tar.exe -xzf $tmpMediaTar -C $tempExtract @extractTargets
            $tarExtractExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($tarExtractExit -ne 0) { throw "Could not stage media from $newestMedia" }
        $extractedMedia = Join-Path $tempExtract "userdata\storage\apps\gaeru\media"
        if (-not (Test-Path -LiteralPath $extractedMedia -PathType Container)) { throw "Missing media directory in archive" }
        $stagedMediaFile = Get-ChildItem -LiteralPath $extractedMedia -File -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $stagedMediaFile) { throw "Staged media directory is empty in archive: $newestMedia" }

        $autoStartTask = Get-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction SilentlyContinue
        if ($autoStartTask -and $autoStartTask.State -ne 'Disabled') {
            try {
                Disable-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction Stop | Out-Null
            } catch {
                throw "Could not disable active scheduled task GAERU_Server_AutoStart (run PowerShell as Administrator to prevent auto-respawn during restore): $($_.Exception.Message)"
            }
        }

        Write-Output "[0/4] Stopping any active GAERU Node/Supervisor processes on PC before DB restore..."
        Stop-GaeruProcessesOrdered -RepoRoot $repoRoot -WatchdogPath $watchdog -Port $port

        Write-Output "[1/4] Restoring PostgreSQL database $($conn.PGDATABASE) on PC from $([IO.Path]::GetFileName($newestPgSql))..."
        $savedEnv = Set-ScopedPgEnvironment -Connection $conn
        $psqlErrFile = New-RestoreTempFile '.log'
        try {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                # Terminate lingering client sessions so atomic drop/recreate inside psql -1 never deadlocks.
                & $psql -q -v ON_ERROR_STOP=1 -d $conn.PGDATABASE -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" 2>$psqlErrFile | Out-Null
                if ($LASTEXITCODE -ne 0) {
                    Write-Warning "Could not terminate lingering PostgreSQL sessions before restore; continuing with atomic restore."
                }
                & $psql -q -1 -v ON_ERROR_STOP=1 -d $conn.PGDATABASE -f $tmpSql 2>$psqlErrFile | Out-Null
                $psqlExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($psqlExit -ne 0) {
                $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue } else { "" }
                throw "psql failover restore failed: $($errDetail.Trim())"
            }

            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                $verifyCounts = & $psql -q -v ON_ERROR_STOP=1 -tA -d $conn.PGDATABASE -c "SELECT 'public_tables=' || count(*) FROM pg_tables WHERE schemaname='public' UNION ALL SELECT 'products=' || count(*) FROM products UNION ALL SELECT 'orders=' || count(*) FROM orders UNION ALL SELECT 'media_upload_originals=' || count(*) FROM media_upload_originals UNION ALL SELECT 'schema_migrations=' || count(*) FROM schema_migrations;" 2>$psqlErrFile
                $verifyCountExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($verifyCountExit -ne 0) {
                $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue } else { "" }
                throw "Post-restore PostgreSQL verification query failed: $($errDetail.Trim())"
            }
            Write-Output "Post-restore PostgreSQL verification:"
            $verifyCounts | ForEach-Object { Write-Output "  $_" }
        } finally {
            Remove-RestoreTempFile $psqlErrFile
        }

        Write-Output "[2/4] Verifying release schema compatibility on PC..."
        [Environment]::SetEnvironmentVariable("NODE_ENV", "production", "Process")
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $schemaOut = & $nodeExe $schemaContractScript --release-dir $repoRoot --app-dir $repoRoot --reload-mode restart 2>&1
            $schemaExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        $schemaText = ($schemaOut | ForEach-Object { $_.ToString() }) -join "`n"
        if ($schemaExit -ne 0) {
            throw "Release schema compatibility gate failed on PC after DB restore: $schemaText"
        }
        Write-Output "OK: Schema contract verified: $schemaText"

        Write-Output "[3/4] Restoring staged media library to $mediaDest..."
        if (-not (Test-Path -LiteralPath $mediaDest)) {
            New-Item -ItemType Directory -Path $mediaDest -Force -ErrorAction Stop | Out-Null
        } else {
            $destItem = Get-Item -LiteralPath $mediaDest -Force -ErrorAction Stop
            if ($destItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "MEDIA_ROOT must not be a symlink or junction: $mediaDest"
            }
        }
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & robocopy $extractedMedia $mediaDest /E /PURGE /NFL /NDL /NJH /NJS /NC /NS /XF ".gaeru-storage-check" | Out-Null
            $robocopyExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($robocopyExit -ge 8) { throw "robocopy media mirror failed with exit code $robocopyExit" }

        $restoredMediaFile = Get-ChildItem -LiteralPath $mediaDest -File -Recurse -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -ne '.gaeru-storage-check' } | Select-Object -First 1
        if (-not $restoredMediaFile) {
            throw "Media restore completed but no media files were found in $mediaDest"
        }

        if ($tarMeta.hasPublicUploadsFiles) {
            $extractedUploads = Join-Path $tempExtract "userdata\storage\apps\gaeru\public\uploads"
            $uploadsDest = Join-Path $repoRoot "public\uploads"
            if (Test-Path -LiteralPath $extractedUploads -PathType Container) {
                if (-not (Test-Path -LiteralPath $uploadsDest)) {
                    New-Item -ItemType Directory -Path $uploadsDest -Force -ErrorAction Stop | Out-Null
                }
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = "Continue"
                try {
                    & robocopy $extractedUploads $uploadsDest /E /PURGE /NFL /NDL /NJH /NJS /NC /NS /XF ".gitkeep" | Out-Null
                    $uploadsCopyExit = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($uploadsCopyExit -ge 8) { throw "robocopy public/uploads mirror failed with exit code $uploadsCopyExit" }
                Write-Output "OK: Restored public/uploads to $uploadsDest."
            }
        }
    } finally {
        Remove-RestoreTempFile $tmpSql
        Remove-RestoreTempFile $tmpMediaTar
        if (Test-Path -LiteralPath $tempExtract) {
            $resolved = (Resolve-Path -LiteralPath $tempExtract).ProviderPath
            if ((Split-Path -Parent $resolved) -ieq (Get-CanonicalTempRoot) -and
                (Split-Path -Leaf $resolved) -match '^gaeru_dr_extract_[0-9a-f]{32}$') {
                Remove-Item -LiteralPath $resolved -Recurse -Force
            }
        }
        Restore-ScopedEnvironment -Saved $savedEnv
        [Environment]::SetEnvironmentVariable("NODE_ENV", $savedNodeEnv, "Process")
    }

    Write-Output "[4/4] Starting GAERU server & Cloudflare tunnel on PC..."
    Set-EnvFileValue -EnvFile $envPath -Key 'NODE_ENV' -Value 'production'
    Set-EnvFileValue -EnvFile $envPath -Key 'ALLOW_PC_SUPERVISOR' -Value 'true'
    $env:NODE_ENV = "production"
    $env:ALLOW_PC_SUPERVISOR = "true"

    $autoStartTaskAfter = Get-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction SilentlyContinue
    if ($autoStartTaskAfter) {
        try {
            Enable-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction Stop | Out-Null
        } catch {
            Write-Warning "Could not re-enable scheduled task GAERU_Server_AutoStart (run as Administrator if auto-start on reboot is needed): $($_.Exception.Message)"
        }
    }

    Start-Process -FilePath $nodeExe -ArgumentList ('"' + $watchdog + '"') -WorkingDirectory $repoRoot -WindowStyle Hidden -ErrorAction Stop
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/readyz" -TimeoutSec 2 -ErrorAction Stop
            if ($response.StatusCode -eq 200 -and ($response.Content | ConvertFrom-Json).isReady -eq $true) { $ready = $true; break }
        } catch { }
        Start-Sleep -Seconds 2
    }
    if (-not $ready) { throw "GAERU started but did not confirm database and media readiness on port $port." }

    $cfRunning = $null
    for ($cfAttempt = 0; $cfAttempt -lt 5; $cfAttempt++) {
        $cfRunning = Get-Process -Name cloudflared -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cfRunning) { break }
        Start-Sleep -Seconds 1
    }
    if ($cfRunning) {
        Write-Output "OK: Cloudflare Tunnel is running on PC (PID=$($cfRunning.Id))."
    } else {
        Write-Warning "GAERU origin is ready on port $port, but cloudflared process was not detected. Verify logs\cloudflared.log and Cloudflare Tunnel status."
    }
    Write-Output "=== FAILOVER TO PC COMPLETE ==="
}
