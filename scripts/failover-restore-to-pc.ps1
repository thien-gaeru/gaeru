[CmdletBinding()]
param(
    [ValidateSet("Verify", "VerifyPortable", "TestDatabaseRestore", "PullFromGoogleDrive", "FailoverToPC")]
    [string]$Mode = "Verify",
    [string]$PortableFile = '',
    [string]$RestoreEnvFile = '',
    [string]$BackupRoot = "E:\GAERU_Backups\mi6"
)

$ErrorActionPreference = "Stop"
$scriptRoot = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$repoRoot = Split-Path -Parent $scriptRoot
. (Join-Path $scriptRoot 'database-backup.ps1')

function Assert-SafeTarArchive([string]$ArchivePath) {
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $entries = @(& tar.exe -tzf $ArchivePath)
        $tarExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if ($tarExit -ne 0) { throw "tar -tzf failed on $ArchivePath" }
    foreach ($entry in $entries) {
        $norm = [string]$entry
        if ($norm -match '(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[A-Za-z]:') {
            throw "Unsafe path entry detected in archive ${ArchivePath}: $norm"
        }
    }
    return ,$entries
}

if ($Mode -eq "TestDatabaseRestore") {
    if (!$RestoreEnvFile) { throw 'Specify -RestoreEnvFile for a dedicated local PostgreSQL restore instance.' }
    $applicationEnv = [IO.Path]::GetFullPath((Join-Path $repoRoot '.env'))
    $restoreEnv = (Resolve-Path -LiteralPath $RestoreEnvFile).ProviderPath
    if ($restoreEnv -eq $applicationEnv) { throw 'The application .env cannot be used for restoration.' }
    $restoreConnection = Get-GaeruBackupConnection -EnvFile $restoreEnv
    if ($restoreConnection.PGHOST -notin @('127.0.0.1', '::1') -or $restoreConnection.PGPORT -eq '5432') {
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

if ($Mode -eq "VerifyPortable" -or ($Mode -eq "TestDatabaseRestore" -and $PortableFile)) {
    if (!$PortableFile -or !(Test-Path -LiteralPath $PortableFile -PathType Leaf)) { throw "Supply a portable encrypted SQL backup with -PortableFile." }
    $newestPgSql = (Get-Item -LiteralPath $PortableFile).FullName
    Assert-Sha256Companion -FilePath $newestPgSql | Out-Null
    if ($Mode -eq "VerifyPortable") {
        $gpg = (Get-Command gpg.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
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
} else {
    $pgSet = Get-LatestCompletePgBackupSet -Dir $pgDir
    $newestPg = $pgSet.DumpFile
    $newestPgSql = $pgSet.SqlFile
    $newestMedia = Get-LatestCompleteMediaBackup -Dir $mediaDir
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
            $dir = Get-Item -LiteralPath (Split-Path -Parent $Path) -ErrorAction Stop
            if ($dir.Name -match '^gaeru_dr_private_[0-9a-f]{32}$' -and
                $dir.Parent.FullName -eq [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') -and
                -not ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                [IO.Directory]::Delete($dir.FullName, $false)
            }
        }
        catch { Write-Warning "Could not remove a private restore file: $Path" }
    }
}

function New-RestoreTempFile([string]$Suffix) {
    $dir = Join-Path ([IO.Path]::GetFullPath($env:TEMP)) ('gaeru_dr_private_' + [guid]::NewGuid().ToString('N'))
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

function Invoke-GpgDecryptToTemp([string]$SourcePath, [string]$Suffix = ".tmp") {
    $gpgExe = (Get-Command gpg.exe -CommandType Application -ErrorAction Stop).Source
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

if ($Mode -eq "Verify") {
    Write-Output "=== [1/2] Verifying PostgreSQL Backups (.dump.gpg + portable .sql.gz.gpg) on PC ==="
    $pgHash = Assert-Sha256Companion -FilePath $newestPg
    $pgSqlHash = Assert-Sha256Companion -FilePath $newestPgSql
    $tmpSql = Expand-GzipToTempSql -GzPath $newestPgSql
    try {
        $tail = Get-Content -LiteralPath $tmpSql -Tail 15
        if (-not ($tail -match "PostgreSQL database dump complete")) {
            throw "Missing dump completion footer in $newestPgSql"
        }
        $copyCount = (Select-String -LiteralPath $tmpSql -Pattern "^COPY public\.").Count
    } finally {
        Remove-RestoreTempFile $tmpSql
    }
    Write-Output "OK: $([IO.Path]::GetFileName($newestPg)) (sha256=$pgHash)"
    Write-Output "OK: $([IO.Path]::GetFileName($newestPgSql)) (sha256=$pgSqlHash | COPY tables=$copyCount)"

    Write-Output "=== [2/2] Verifying Media + Codebase + Server Config Encrypted Archive on PC ==="
    $mediaHash = Assert-Sha256Companion -FilePath $newestMedia
    $tmpMediaTar = Invoke-GpgDecryptToTemp -SourcePath $newestMedia -Suffix ".tar.gz"
    try {
        $tarEntries = Assert-SafeTarArchive -ArchivePath $tmpMediaTar
    } finally {
        Remove-RestoreTempFile $tmpMediaTar
    }
    Write-Output "OK: $([IO.Path]::GetFileName($newestMedia)) | sha256=$mediaHash | Archive entries=$($tarEntries.Count)"
    $gpgExe = "C:\Program Files\GnuPG\bin\gpg.exe"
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
    . (Join-Path $scriptRoot "database-backup.ps1")
    $conn = $restoreConnection
    $psql = Find-PgTool "psql.exe"
    $savedEnv = @{}
    foreach ($k in $conn.Keys) {
        $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        [Environment]::SetEnvironmentVariable($k, $conn[$k], "Process")
    }

    $testDb = "gaeru_dr_verify_" + [guid]::NewGuid().ToString("N")
    $created = $false
    $tmpSql = $null
    $prevEA = $ErrorActionPreference
    try {
        Assert-Sha256Companion -FilePath $newestPgSql | Out-Null
        $tmpSql = Expand-GzipToTempSql -GzPath $newestPgSql
        $ErrorActionPreference = "Continue"
        & $psql -q -v ON_ERROR_STOP=1 -d postgres -c "CREATE DATABASE $testDb;" *>$null
        if ($LASTEXITCODE -ne 0) { throw "Could not create isolated verification database." }
        $created = $true
        & $psql -q -v ON_ERROR_STOP=1 -d $testDb -f $tmpSql *>$null
        if ($LASTEXITCODE -ne 0) { throw "psql restore failed" }
        $counts = & $psql -q -v ON_ERROR_STOP=1 -tA -d $testDb -c "SELECT 'public_tables=' || count(*) FROM pg_tables WHERE schemaname='public' UNION ALL SELECT 'products=' || count(*) FROM products UNION ALL SELECT 'orders=' || count(*) FROM orders UNION ALL SELECT 'media_upload_originals=' || count(*) FROM media_upload_originals;"
        if ($LASTEXITCODE -ne 0) { throw "psql verification query failed" }
        Write-Output "Database restore and sample queries succeeded from $([IO.Path]::GetFileName($newestPgSql)):"
        $counts | ForEach-Object { Write-Output "  $_" }
    } finally {
        $ErrorActionPreference = "Continue"
        try {
            Remove-RestoreTempFile $tmpSql
            if ($created) {
                & $psql -q -d postgres -c "DROP DATABASE $testDb;" *>$null
                if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not remove the isolated verification database.' }
            }
        } finally {
            foreach ($k in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $savedEnv[$k], "Process") }
            $ErrorActionPreference = $prevEA
        }
    }
}
elseif ($Mode -eq "FailoverToPC") {
    Write-Output "=== EMERGENCY FAILOVER: Restoring Latest Mi 6 State to PC and Starting Server ==="
    Assert-Sha256Companion -FilePath $newestPgSql | Out-Null
    Assert-Sha256Companion -FilePath $newestMedia | Out-Null

    $watchdog = Join-Path $scriptRoot 'watchdog-supervisor.js'
    foreach ($required in @($watchdog, (Join-Path $repoRoot 'src/server.js'), (Join-Path $repoRoot '.env'), (Join-Path $repoRoot 'node_modules/dotenv/package.json'), 'C:\Program Files\GnuPG\bin\gpg.exe')) {
        if (!(Test-Path -LiteralPath $required -PathType Leaf)) { throw "Missing failover prerequisite: $required" }
    }
    foreach ($tool in @('node.exe', 'tar.exe', 'robocopy.exe')) {
        Get-Command $tool -CommandType Application -ErrorAction Stop | Out-Null
    }
    $tempExtract = Join-Path ([IO.Path]::GetFullPath($env:TEMP)) ("gaeru_dr_extract_" + [guid]::NewGuid().ToString('N'))
    $psql = Find-PgTool "psql.exe"
    $port = if ($env:PORT) { [int]$env:PORT } else { 3000 }
    $portLine = Select-String -LiteralPath (Join-Path $repoRoot '.env') -Pattern '^\s*PORT\s*=\s*["'']?(\d+)' | Select-Object -First 1
    if (-not $env:PORT -and $portLine) { $port = [int]$portLine.Matches[0].Groups[1].Value }

    . (Join-Path $scriptRoot "database-backup.ps1")
    $conn = Get-GaeruBackupConnection -EnvFile (Join-Path $repoRoot ".env")
    $savedEnv = @{}
    foreach ($k in $conn.Keys) {
        $savedEnv[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        [Environment]::SetEnvironmentVariable($k, $conn[$k], "Process")
    }

    $tmpSql = $null
    $tmpMediaTar = $null
    try {
        $tmpSql = Expand-GzipToTempSql -GzPath $newestPgSql
        $tmpMediaTar = Invoke-GpgDecryptToTemp -SourcePath $newestMedia -Suffix ".tar.gz"
        Assert-SafeTarArchive -ArchivePath $tmpMediaTar | Out-Null
        New-Item -ItemType Directory -Path $tempExtract -ErrorAction Stop | Out-Null
        Protect-TempPath $tempExtract
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & tar.exe -xzf $tmpMediaTar -C $tempExtract "userdata/storage/apps/gaeru/media"
            $tarExtractExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($tarExtractExit -ne 0) { throw "Could not stage media from $newestMedia" }
        $extractedMedia = Join-Path $tempExtract "userdata\storage\apps\gaeru\media"
        if (-not (Test-Path -LiteralPath $extractedMedia -PathType Container)) { throw "Missing media directory in archive" }
        Write-Output "[0/3] Stopping any active GAERU Node/Supervisor processes on PC before DB restore..."
        Disable-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction SilentlyContinue | Out-Null
        Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object {
            $_.CommandLine -like "*$repoRoot*" -and (
                $_.CommandLine -like "*cluster-master.js*" -or
                $_.CommandLine -like "*cluster.js*" -or
                $_.CommandLine -like "*server.js*" -or
                $_.CommandLine -like "*watchdog-supervisor.js*"
            )
        } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Write-Output "[1/3] Restoring PostgreSQL database $($conn.PGDATABASE) on PC from $([IO.Path]::GetFileName($newestPgSql))..."
        $psqlErrFile = New-RestoreTempFile '.log'
        try {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & $psql -q -1 -v ON_ERROR_STOP=1 -d $conn.PGDATABASE -f $tmpSql 2>$psqlErrFile | Out-Null
                $psqlExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($psqlExit -ne 0) {
                $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue } else { "" }
                throw "psql failover restore failed: $($errDetail.Trim())"
            }
        } finally {
            Remove-RestoreTempFile $psqlErrFile
        }
        Write-Output "[2/3] Restoring staged media library..."
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & robocopy $extractedMedia (Join-Path $repoRoot "media") /E /NFL /NDL /NJH /NJS /NC /NS | Out-Null
            $robocopyExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($robocopyExit -ge 8) { throw "robocopy failed with exit code $robocopyExit" }
    } finally {
        Remove-RestoreTempFile $tmpSql
        Remove-RestoreTempFile $tmpMediaTar
        if (Test-Path -LiteralPath $tempExtract) {
            $resolved = (Resolve-Path -LiteralPath $tempExtract).Path
            if ((Split-Path -Parent $resolved) -eq [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') -and
                (Split-Path -Leaf $resolved) -match '^gaeru_dr_extract_[0-9a-f]{32}$') {
                Remove-Item -LiteralPath $resolved -Recurse -Force
            }
        }
        foreach ($k in $savedEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $savedEnv[$k], "Process") }
    }

    Write-Output "[3/3] Starting GAERU server & Cloudflare tunnel on PC..."
    $envPath = Join-Path $repoRoot ".env"
    if (Test-Path -LiteralPath $envPath) {
        $envRaw = Get-Content -LiteralPath $envPath -Raw -Encoding UTF8
        if ($envRaw -match '(?m)^ALLOW_PC_SUPERVISOR=') {
            $envRaw = $envRaw -replace '(?m)^ALLOW_PC_SUPERVISOR=.*', 'ALLOW_PC_SUPERVISOR=true'
        } else {
            $envRaw = $envRaw.TrimEnd() + "`nALLOW_PC_SUPERVISOR=true`n"
        }
        [System.IO.File]::WriteAllText($envPath, $envRaw, [System.Text.UTF8Encoding]::new($false))
    }
    $env:ALLOW_PC_SUPERVISOR = "true"
    Enable-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction SilentlyContinue | Out-Null
    Start-Process -FilePath (Get-Command node.exe).Source -ArgumentList ('"' + $watchdog + '"') -WorkingDirectory $repoRoot -WindowStyle Hidden -ErrorAction Stop
    $ready = $false
    for ($attempt = 0; $attempt -lt 30; $attempt++) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/readyz" -TimeoutSec 2 -ErrorAction Stop
            if ($response.StatusCode -eq 200 -and ($response.Content | ConvertFrom-Json).isReady -eq $true) { $ready = $true; break }
        } catch { }
        Start-Sleep -Seconds 2
    }
    if (-not $ready) { throw "GAERU started but did not confirm database and media readiness on port $port." }
    Write-Output "=== FAILOVER TO PC COMPLETE ==="
}
