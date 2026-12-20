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

function Test-PathContainsOrEquals([string]$Ancestor, [string]$Descendant) {
    if (-not $Ancestor -or -not $Descendant) { return $false }
    $normA = $Ancestor.Replace('/', '\').TrimEnd('\')
    $normD = $Descendant.Replace('/', '\').TrimEnd('\')
    if (-not $normA -or -not $normD) { return $false }
    if ($normA.Equals($normD, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $normD.StartsWith($normA + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Assert-AbsoluteDriveQualifiedPath([string]$RawPath, [string]$Label = 'Path') {
    if ([string]::IsNullOrWhiteSpace($RawPath)) {
        throw "$Label must not be empty."
    }
    $trimmed = $RawPath.Trim()
    if ($trimmed -match '^(?:\\\\|//)') {
        throw "$Label must be a local drive-qualified path, not a UNC or device path: $trimmed"
    }
    if ($trimmed -notmatch '^[A-Za-z]:[\\/]') {
        throw "$Label must be an absolute drive-qualified path (e.g. E:\GAERU_Media), not relative or drive-relative: $trimmed"
    }
    $full = [IO.Path]::GetFullPath($trimmed).TrimEnd('\')
    $pathRoot = [IO.Path]::GetPathRoot($full).TrimEnd('\')
    if ($full.Equals($pathRoot, [StringComparison]::OrdinalIgnoreCase)) {
        throw "$Label must not point to a drive root: $full"
    }
    return $full
}

function Assert-NoReparsePointsInAncestors([string]$FullPath, [string]$Label = 'Path') {
    $driveRoot = [IO.Path]::GetPathRoot($FullPath).TrimEnd('\')
    $cursor = $FullPath.TrimEnd('\')
    while ($cursor -and -not $cursor.Equals($driveRoot, [StringComparison]::OrdinalIgnoreCase)) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force -ErrorAction Stop
            if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "$Label contains a symlink or junction at '$cursor'; refusing unsafe path '$FullPath'."
            }
        }
        $parent = Split-Path -Parent $cursor
        if (-not $parent -or $parent.Equals($cursor, [StringComparison]::OrdinalIgnoreCase)) { break }
        $cursor = $parent.TrimEnd('\')
    }
}

function Assert-NoReparsePointsInTree([string]$DirectoryPath, [string]$Label = 'Directory') {
    if (-not (Test-Path -LiteralPath $DirectoryPath)) { return }
    $rootItem = Get-Item -LiteralPath $DirectoryPath -Force -ErrorAction Stop
    if (-not $rootItem.PSIsContainer) {
        throw "$Label exists but is not a directory: $DirectoryPath"
    }
    if ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw "$Label must not be a symlink or junction: $DirectoryPath"
    }
    $stack = New-Object System.Collections.Generic.Stack[string]
    $stack.Push($DirectoryPath)
    while ($stack.Count -gt 0) {
        $current = $stack.Pop()
        $children = @(Get-ChildItem -LiteralPath $current -Force -ErrorAction Stop)
        foreach ($child in $children) {
            if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "$Label contains a symlink or junction inside destination tree: $($child.FullName)"
            }
            if ($child.PSIsContainer) {
                $stack.Push($child.FullName)
            }
        }
    }
}

function Resolve-GaeruMediaRoot([string]$RepoRoot, [string]$EnvFile, [string]$BackupRoot = '', [string]$StagingRoot = '') {
    $envFileMedia = Get-EnvFileValue -EnvFile $EnvFile -Key 'MEDIA_ROOT'
    $procMedia = if ($env:MEDIA_ROOT) { $env:MEDIA_ROOT.Trim() } else { $null }
    if ($envFileMedia -and $procMedia) {
        $canonFile = Assert-AbsoluteDriveQualifiedPath -RawPath $envFileMedia -Label 'MEDIA_ROOT (.env)'
        $canonProc = Assert-AbsoluteDriveQualifiedPath -RawPath $procMedia -Label 'MEDIA_ROOT (process env)'
        if (-not $canonFile.Equals($canonProc, [StringComparison]::OrdinalIgnoreCase)) {
            throw "MEDIA_ROOT conflict between process environment ('$canonProc') and .env ('$canonFile'). Align both before failover."
        }
        $raw = $envFileMedia
    } elseif ($envFileMedia) {
        $raw = $envFileMedia
    } elseif ($procMedia) {
        $raw = $procMedia
    } else {
        $raw = Join-Path $RepoRoot 'media'
    }

    $full = Assert-AbsoluteDriveQualifiedPath -RawPath $raw -Label 'MEDIA_ROOT'
    $repoFull = Assert-AbsoluteDriveQualifiedPath -RawPath $RepoRoot -Label 'RepoRoot'
    $defaultRepoMedia = (Join-Path $repoFull 'media').TrimEnd('\')

    if (Test-PathContainsOrEquals -Ancestor $full -Descendant $repoFull) {
        throw "MEDIA_ROOT must not equal or contain the repository directory: $full"
    }
    if ((Test-PathContainsOrEquals -Ancestor $repoFull -Descendant $full) -and
        -not $full.Equals($defaultRepoMedia, [StringComparison]::OrdinalIgnoreCase)) {
        throw "MEDIA_ROOT inside the repository is restricted to the dedicated media subdirectory: $full"
    }

    $protectedRoots = @(
        $env:SystemRoot,
        $env:ProgramFiles,
        ${env:ProgramFiles(x86)}
    ) | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') }
    foreach ($sysDir in $protectedRoots) {
        if ((Test-PathContainsOrEquals -Ancestor $full -Descendant $sysDir) -or
            (Test-PathContainsOrEquals -Ancestor $sysDir -Descendant $full)) {
            throw "MEDIA_ROOT overlaps a protected system directory ($sysDir): $full"
        }
    }

    $userProfileAncestors = @(
        $env:USERPROFILE,
        $(if ($env:USERPROFILE) { Split-Path -Parent $env:USERPROFILE } else { $null }),
        (Get-CanonicalTempRoot)
    ) | Where-Object { $_ } | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') }
    foreach ($unsafeAncestor in $userProfileAncestors) {
        if (Test-PathContainsOrEquals -Ancestor $full -Descendant $unsafeAncestor) {
            throw "MEDIA_ROOT points to or contains an unsafe directory ($unsafeAncestor): $full"
        }
    }

    foreach ($disjointLabelPair in @(
        @{ Label = 'BackupRoot'; Path = $BackupRoot },
        @{ Label = 'StagingRoot'; Path = $StagingRoot }
    )) {
        if ($disjointLabelPair.Path) {
            $otherFull = [IO.Path]::GetFullPath($disjointLabelPair.Path).TrimEnd('\')
            if ((Test-PathContainsOrEquals -Ancestor $full -Descendant $otherFull) -or
                (Test-PathContainsOrEquals -Ancestor $otherFull -Descendant $full)) {
                throw "MEDIA_ROOT overlaps $($disjointLabelPair.Label) ($otherFull): $full"
            }
        }
    }

    Assert-NoReparsePointsInAncestors -FullPath $full -Label 'MEDIA_ROOT'
    if (Test-Path -LiteralPath $full) {
        Assert-NoReparsePointsInTree -DirectoryPath $full -Label 'MEDIA_ROOT'
    }
    return $full
}

function Assert-DedicatedMediaDirectory([string]$MediaDest, [string]$RepoRoot, [switch]$AllowEmptyNew) {
    $full = Assert-AbsoluteDriveQualifiedPath -RawPath $MediaDest -Label 'MEDIA_ROOT'
    $repoFull = Assert-AbsoluteDriveQualifiedPath -RawPath $RepoRoot -Label 'RepoRoot'
    $defaultRepoMedia = (Join-Path $repoFull 'media').TrimEnd('\')
    Assert-NoReparsePointsInAncestors -FullPath $full -Label 'MEDIA_ROOT'

    if (-not (Test-Path -LiteralPath $full)) {
        if (-not $AllowEmptyNew) {
            throw "Dedicated MEDIA_ROOT does not exist: $full"
        }
        return
    }
    Assert-NoReparsePointsInTree -DirectoryPath $full -Label 'MEDIA_ROOT'

    $topItems = @(Get-ChildItem -LiteralPath $full -Force -ErrorAction Stop)
    if ($topItems.Count -eq 0) {
        return
    }

    $forbiddenRepoMarkers = @('.git', 'package.json', 'package-lock.json', 'node_modules', 'src', 'scripts')
    foreach ($entry in $topItems) {
        if ($entry.Name -in $forbiddenRepoMarkers) {
            throw "Refusing to purge MEDIA_ROOT '$full': found non-media application entry '$($entry.Name)'."
        }
    }

    $sentinelPath = Join-Path $full '.gaeru-storage-check'
    $hasValidSentinel = $false
    if (Test-Path -LiteralPath $sentinelPath) {
        $sItem = Get-Item -LiteralPath $sentinelPath -Force -ErrorAction Stop
        if ($sItem.PSIsContainer -or ($sItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $sItem.Length -gt 256) {
            throw "Invalid .gaeru-storage-check sentinel in MEDIA_ROOT '$full'."
        }
        $sText = [System.IO.File]::ReadAllText($sentinelPath)
        if ($sText -notmatch '^GAERU_STORAGE_CHECK_V1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\r?\n?$') {
            throw "Corrupted .gaeru-storage-check sentinel in MEDIA_ROOT '$full'."
        }
        $hasValidSentinel = $true
    }

    if (-not $hasValidSentinel) {
        $knownScopes = @('articles', 'banners', 'care', 'chat', 'documents', 'news', 'products', 'site-assets', 'thumbnails', 'videos')
        $isDefaultMedia = $full.Equals($defaultRepoMedia, [StringComparison]::OrdinalIgnoreCase)
        $unknownEntries = @($topItems | Where-Object { $_.Name -notin $knownScopes } | Select-Object -ExpandProperty Name)
        if (-not ($isDefaultMedia -and $unknownEntries.Count -eq 0)) {
            throw "Refusing destructive purge on MEDIA_ROOT '$full': non-empty directory lacks a valid .gaeru-storage-check sentinel."
        }
    }
}

function Assert-SafeUploadsDirectory([string]$UploadsDest, [string]$RepoRoot, [string]$MediaDest, [string]$BackupRoot = '') {
    $full = Assert-AbsoluteDriveQualifiedPath -RawPath $UploadsDest -Label 'public/uploads'
    $repoFull = Assert-AbsoluteDriveQualifiedPath -RawPath $RepoRoot -Label 'RepoRoot'
    $expectedUploads = (Join-Path $repoFull 'public\uploads').TrimEnd('\')
    if (-not $full.Equals($expectedUploads, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to restore uploads outside dedicated path '$expectedUploads': $full"
    }
    if ($MediaDest) {
        $mediaFull = [IO.Path]::GetFullPath($MediaDest).TrimEnd('\')
        if ((Test-PathContainsOrEquals -Ancestor $full -Descendant $mediaFull) -or
            (Test-PathContainsOrEquals -Ancestor $mediaFull -Descendant $full)) {
            throw "public/uploads overlaps MEDIA_ROOT ($mediaFull): $full"
        }
    }
    if ($BackupRoot) {
        $backupFull = [IO.Path]::GetFullPath($BackupRoot).TrimEnd('\')
        if ((Test-PathContainsOrEquals -Ancestor $full -Descendant $backupFull) -or
            (Test-PathContainsOrEquals -Ancestor $backupFull -Descendant $full)) {
            throw "public/uploads overlaps BackupRoot ($backupFull): $full"
        }
    }
    Assert-NoReparsePointsInAncestors -FullPath $full -Label 'public/uploads'
    if (Test-Path -LiteralPath $full) {
        Assert-NoReparsePointsInTree -DirectoryPath $full -Label 'public/uploads'
    }
}

function Assert-LoopbackPgHost([string]$PgHost, [string]$ContextLabel) {
    $normHost = if ($PgHost) { $PgHost.Trim().ToLowerInvariant() } else { '' }
    if ($normHost -notin @('localhost', '127.0.0.1', '::1')) {
        throw "$ContextLabel requires a local loopback PostgreSQL host (localhost, 127.0.0.1, or ::1); refusing target host '$PgHost'."
    }
}

function Get-NormalizedDatabaseTarget([hashtable]$Conn) {
    $hostVal = if ($Conn.PGHOST) { $Conn.PGHOST.Trim().ToLowerInvariant() } else { '' }
    $portVal = if ($Conn.PGPORT) { [string]$Conn.PGPORT.Trim() } else { '5432' }
    $dbVal = if ($Conn.PGDATABASE) { [string]$Conn.PGDATABASE.Trim() } else { '' }
    $userVal = if ($Conn.PGUSER) { [string]$Conn.PGUSER.Trim() } else { '' }
    $sslVal = if ($Conn.PGSSLMODE) { $Conn.PGSSLMODE.Trim().ToLowerInvariant() } else { '' }
    return @{
        Host = $hostVal
        Port = $portVal
        Database = $dbVal
        User = $userVal
        SslMode = $sslVal
        Summary = "${hostVal}:${portVal}/${dbVal}"
    }
}

function Resolve-FailoverEffectiveConfig([string]$RepoRoot, [string]$EnvFile, [string]$BackupRoot = '', [string]$StagingRoot = '') {
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) {
        throw "Missing failover prerequisite: $EnvFile"
    }
    $envFull = [IO.Path]::GetFullPath($EnvFile)
    $dotenvConfigPath = [Environment]::GetEnvironmentVariable('DOTENV_CONFIG_PATH', 'Process')
    if ($dotenvConfigPath) {
        $resolvedDotenvPath = [IO.Path]::GetFullPath($dotenvConfigPath)
        if (-not $resolvedDotenvPath.Equals($envFull, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Conflicting DOTENV_CONFIG_PATH ('$resolvedDotenvPath') differs from application .env ('$envFull')."
        }
    }

    $envDbUrl = Get-EnvFileValue -EnvFile $EnvFile -Key 'DATABASE_URL'
    if (-not $envDbUrl) {
        throw "DATABASE_URL is missing in $EnvFile."
    }
    $envConn = Get-GaeruBackupConnection -EnvFile $EnvFile
    Assert-LoopbackPgHost -PgHost $envConn.PGHOST -ContextLabel "FailoverToPC"
    $envTarget = Get-NormalizedDatabaseTarget -Conn $envConn

    $inheritedDbUrl = [Environment]::GetEnvironmentVariable('DATABASE_URL', 'Process')
    if (-not [string]::IsNullOrWhiteSpace($inheritedDbUrl)) {
        try {
            $inheritedConn = Get-GaeruBackupConnectionFromUrl -Url $inheritedDbUrl
        } catch {
            throw "Inherited process DATABASE_URL is invalid and conflicts with application .env ($($envTarget.Summary)). Unset DATABASE_URL in shell before failover."
        }
        Assert-LoopbackPgHost -PgHost $inheritedConn.PGHOST -ContextLabel "FailoverToPC (inherited DATABASE_URL)"
        $inheritedTarget = Get-NormalizedDatabaseTarget -Conn $inheritedConn
        if ($inheritedTarget.Host -ne $envTarget.Host -or
            $inheritedTarget.Port -ne $envTarget.Port -or
            $inheritedTarget.Database -ne $envTarget.Database -or
            $inheritedTarget.User -ne $envTarget.User -or
            $inheritedTarget.SslMode -ne $envTarget.SslMode) {
            throw "Database target conflict: inherited process DATABASE_URL ($($inheritedTarget.Summary)) differs from .env ($($envTarget.Summary)). Unset or align DATABASE_URL before failover."
        }
    }

    foreach ($pgPair in @(
        @{ Key = 'PGHOST'; Expected = $envTarget.Host; IgnoreCase = $true },
        @{ Key = 'PGPORT'; Expected = $envTarget.Port; IgnoreCase = $false },
        @{ Key = 'PGDATABASE'; Expected = $envTarget.Database; IgnoreCase = $false }
    )) {
        $inheritedPg = [Environment]::GetEnvironmentVariable($pgPair.Key, 'Process')
        if (-not [string]::IsNullOrWhiteSpace($inheritedPg)) {
            $cmpVal = if ($pgPair.IgnoreCase) { $inheritedPg.Trim().ToLowerInvariant() } else { $inheritedPg.Trim() }
            if ($cmpVal -ne $pgPair.Expected) {
                throw "Database target conflict: inherited process $($pgPair.Key) differs from .env ($($envTarget.Summary)). Unset conflicting PG* variables before failover."
            }
        }
    }

    $mediaDest = Resolve-GaeruMediaRoot -RepoRoot $RepoRoot -EnvFile $EnvFile -BackupRoot $BackupRoot -StagingRoot $StagingRoot

    $envPortStr = Get-EnvFileValue -EnvFile $EnvFile -Key 'PORT'
    $envPort = if ($envPortStr -and $envPortStr -match '^\d+$') { [int]$envPortStr } else { 3000 }
    $procPortStr = [Environment]::GetEnvironmentVariable('PORT', 'Process')
    if (-not [string]::IsNullOrWhiteSpace($procPortStr)) {
        if ($procPortStr.Trim() -notmatch '^\d+$') {
            throw "Invalid inherited PORT environment variable."
        }
        if ([int]$procPortStr.Trim() -ne $envPort) {
            throw "PORT conflict between process environment ($($procPortStr.Trim())) and .env ($envPort)."
        }
    }

    return @{
        EnvFile = $envFull
        EnvFileSha256 = (Get-GaeruBackupSha256 $envFull)
        DatabaseUrl = $envDbUrl
        Connection = $envConn
        Target = $envTarget
        MediaRoot = $mediaDest
        Port = $envPort
    }
}

function Assert-BackupCommitMatch(
    [object]$TarMeta,
    [string]$RepoRoot,
    [switch]$Strict,
    [string]$GitExeOverride = '',
    [scriptblock]$GitRunner = $null
) {
    $manifestState = if ($TarMeta -and $TarMeta.PSObject.Properties['sourceManifestState'] -and $TarMeta.sourceManifestState) {
        [string]$TarMeta.sourceManifestState
    } elseif ($TarMeta -and $TarMeta.sourceCommit) {
        'valid'
    } else {
        'missing'
    }
    $archiveCommit = if ($TarMeta -and $TarMeta.sourceCommit) { [string]$TarMeta.sourceCommit.Trim().ToLowerInvariant() } else { '' }
    if ($manifestState -ne 'valid' -or $archiveCommit -notmatch '^[0-9a-f]{40}$') {
        $msg = "Cannot verify backup source commit (manifest state: $manifestState)."
        if ($Strict) {
            throw "$msg Refusing failover because -StrictCommitMatch is enabled."
        }
        Write-Warning "$msg Schema compatibility gate will still be enforced fail-closed."
        return @{ Matched = $false; Verified = $false; Reason = "manifest_$manifestState" }
    }

    $gitExe = $null
    if ($GitRunner) {
        $gitExe = if ($GitExeOverride) { $GitExeOverride } else { 'git.exe' }
    } elseif ($GitExeOverride) {
        if (Test-Path -LiteralPath $GitExeOverride -PathType Leaf) { $gitExe = $GitExeOverride }
    } else {
        $gitCmd = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($gitCmd -and $gitCmd.Source) { $gitExe = $gitCmd.Source }
    }

    if (-not $gitExe) {
        $msg = "Cannot verify local PC repository commit because git.exe is unavailable."
        if ($Strict) {
            throw "$msg Refusing failover because -StrictCommitMatch is enabled."
        }
        Write-Warning "$msg Schema compatibility gate will still be enforced fail-closed."
        return @{ Matched = $false; Verified = $false; Reason = 'git_missing' }
    }

    $localHead = $null
    $gitExit = 1
    if ($GitRunner) {
        $runRes = & $GitRunner $gitExe $RepoRoot
        $localHead = if ($runRes -and $null -ne $runRes.Output) { [string]$runRes.Output } else { '' }
        $gitExit = if ($runRes -and $null -ne $runRes.ExitCode) { [int]$runRes.ExitCode } else { 1 }
    } else {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $localHead = (& $gitExe -C $RepoRoot rev-parse HEAD 2>$null | Select-Object -First 1)
            $gitExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
    }

    $localSha = if ($localHead) { ([string]$localHead).Trim().ToLowerInvariant() } else { '' }
    if ($gitExit -ne 0 -or $localSha -notmatch '^[0-9a-f]{40}$') {
        $msg = "Cannot determine valid 40-char local PC HEAD commit (git exit=$gitExit)."
        if ($Strict) {
            throw "$msg Refusing failover because -StrictCommitMatch is enabled."
        }
        Write-Warning "$msg Schema compatibility gate will still be enforced fail-closed."
        return @{ Matched = $false; Verified = $false; Reason = 'local_head_unverified' }
    }

    if ($localSha -ne $archiveCommit) {
        $driftMsg = "Local PC commit ($localSha) differs from Mi 6 backup source commit ($archiveCommit)."
        if ($Strict) {
            throw "$driftMsg Refusing failover because -StrictCommitMatch is enabled."
        }
        Write-Warning "$driftMsg Schema compatibility will still be enforced fail-closed; run git pull / npm ci if code changed."
        return @{ Matched = $false; Verified = $true; LocalSha = $localSha; ArchiveSha = $archiveCommit; Reason = 'commit_mismatch' }
    }

    Write-Output "OK: Local PC commit matches Mi 6 backup source commit ($localSha)."
    return @{ Matched = $true; Verified = $true; LocalSha = $localSha; ArchiveSha = $archiveCommit; Reason = 'matched' }
}

function Acquire-FailoverMaintenanceLock([string]$RepoRoot) {
    $logsDir = Join-Path $RepoRoot 'logs'
    if (-not (Test-Path -LiteralPath $logsDir -PathType Container)) {
        New-Item -ItemType Directory -Path $logsDir -Force -ErrorAction Stop | Out-Null
    }
    $lockPath = Join-Path $logsDir 'dr-maintenance.lock'
    $token = [guid]::NewGuid().ToString('N')
    $payload = (@{
        pid = $PID
        token = $token
        createdAt = (Get-Date -Format 'o')
        owner = 'failover-restore-to-pc.ps1'
    } | ConvertTo-Json -Compress)

    for ($attempt = 0; $attempt -lt 2; $attempt++) {
        try {
            $fs = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try {
                $bytes = [Text.UTF8Encoding]::new($false).GetBytes($payload + "`n")
                $fs.Write($bytes, 0, $bytes.Length)
                $fs.Flush()
            } finally {
                $fs.Dispose()
            }
            return @{ Path = $lockPath; Token = $token; Pid = $PID }
        } catch [IO.IOException] {
            if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) { throw }
            $existing = $null
            try { $existing = (Get-Content -LiteralPath $lockPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop) } catch { $existing = $null }
            $ownerPid = if ($existing -and $existing.pid) { [int]$existing.pid } else { 0 }
            if ($ownerPid -gt 0 -and (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue)) {
                throw "Another GAERU failover/maintenance operation is already active (PID=$ownerPid, lock=$lockPath)."
            }
            if ($attempt -eq 0) {
                Remove-Item -LiteralPath $lockPath -Force -ErrorAction Stop
                continue
            }
            throw "Could not acquire exclusive failover maintenance lock: $lockPath"
        }
    }
}

function Release-FailoverMaintenanceLock([hashtable]$LockInfo) {
    if (-not $LockInfo -or -not $LockInfo.Path) { return }
    if (-not (Test-Path -LiteralPath $LockInfo.Path -PathType Leaf)) { return }
    try {
        $existing = (Get-Content -LiteralPath $LockInfo.Path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop)
        if ($existing.token -eq $LockInfo.Token) {
            Remove-Item -LiteralPath $LockInfo.Path -Force -ErrorAction SilentlyContinue
        }
    } catch {
        # Never delete a lock file we cannot verify we own.
    }
}

function Write-FailoverJournal([string]$RepoRoot, [hashtable]$State) {
    try {
        $logsDir = Join-Path $RepoRoot 'logs'
        if (-not (Test-Path -LiteralPath $logsDir -PathType Container)) {
            New-Item -ItemType Directory -Path $logsDir -Force -ErrorAction Stop | Out-Null
        }
        $journalPath = Join-Path $logsDir 'dr-failover-state.json'
        $payload = ($State | ConvertTo-Json -Depth 4)
        [IO.File]::WriteAllText($journalPath, $payload + "`n", [Text.UTF8Encoding]::new($false))
    } catch {
        Write-Warning "Could not write DR failover journal: $($_.Exception.Message)"
    }
}

function Set-ScopedFailoverEnvironment([hashtable]$Connection, [string]$DatabaseUrl = '', [string]$MediaRoot = '', [hashtable]$ExtraVars = $null) {
    $saved = @{}
    $managedNames = @(
        'DATABASE_URL',
        'DOTENV_CONFIG_PATH',
        'DOTENV_OVERRIDE',
        'DOTENV_CONFIG_OVERRIDE'
    )
    if ($MediaRoot) { $managedNames += 'MEDIA_ROOT' }
    if ($ExtraVars) { $managedNames += @($ExtraVars.Keys) }
    $existingPgKeys = @((Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | Select-Object -ExpandProperty Name)) + @($Connection.Keys) + $managedNames
    foreach ($k in ($existingPgKeys | Select-Object -Unique)) {
        $saved[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        [Environment]::SetEnvironmentVariable($k, $null, "Process")
    }
    foreach ($k in $Connection.Keys) {
        [Environment]::SetEnvironmentVariable($k, $Connection[$k], "Process")
    }
    if ($DatabaseUrl) {
        [Environment]::SetEnvironmentVariable('DATABASE_URL', $DatabaseUrl, "Process")
    }
    if ($MediaRoot) {
        [Environment]::SetEnvironmentVariable('MEDIA_ROOT', $MediaRoot, "Process")
    }
    if ($ExtraVars) {
        foreach ($k in $ExtraVars.Keys) {
            [Environment]::SetEnvironmentVariable($k, [string]$ExtraVars[$k], "Process")
        }
    }
    return $saved
}

function Restore-ScopedEnvironment([hashtable]$Saved) {
    if (-not $Saved) { return }
    foreach ($k in $Saved.Keys) {
        [Environment]::SetEnvironmentVariable($k, $Saved[$k], "Process")
    }
}

function Stop-GaeruProcessesOrdered(
    [string]$RepoRoot,
    [string]$WatchdogPath,
    [int]$Port,
    [scriptblock]$StopCliRunner = $null,
    [scriptblock]$ProcessEnumerator = $null,
    [scriptblock]$ProcessStopper = $null,
    [scriptblock]$ProcessAliveChecker = $null,
    [scriptblock]$ListenerEnumerator = $null,
    [int]$WaitSeconds = 5,
    [int]$PortWaitSeconds = 6
) {
    $repoNorm = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
    $logsDir = Join-Path $repoNorm 'logs'

    $enumerateNodeProcs = {
        if ($ProcessEnumerator) {
            return @(& $ProcessEnumerator)
        }
        return @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
    }
    $enumerateListeners = {
        param([int]$TargetPort)
        if ($ListenerEnumerator) {
            return @(& $ListenerEnumerator $TargetPort)
        }
        try {
            return @(Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction Stop)
        } catch {
            # Get-NetTCPConnection throws ObjectNotFound when zero listeners exist on the port.
            if ($_.CategoryInfo.Category -eq [System.Management.Automation.ErrorCategory]::ObjectNotFound) {
                return @()
            }
            throw "Could not verify listening sockets on port ${TargetPort}: $($_.Exception.Message)"
        }
    }
    $stopPid = {
        param([int]$TargetPid)
        if ($ProcessStopper) {
            & $ProcessStopper $TargetPid
            return
        }
        Stop-Process -Id $TargetPid -Force -ErrorAction Stop
    }
    $isPidAlive = {
        param([int]$TargetPid)
        if ($ProcessAliveChecker) {
            return [bool](& $ProcessAliveChecker $TargetPid)
        }
        return [bool](Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)
    }

    $matchesRepoScript = {
        param([string]$CmdLine, [string[]]$RelScripts)
        if (-not $CmdLine) { return $false }
        $cmdNorm = $CmdLine.Replace('/', '\')
        foreach ($rel in $RelScripts) {
            $expectedFull = (Join-Path $repoNorm $rel)
            if ($cmdNorm.IndexOf($expectedFull, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                return $true
            }
        }
        return $false
    }

    # 1. Request graceful stop via watchdog CLI first and fail closed on CLI failure.
    if ($StopCliRunner) {
        $cliExit = [int](& $StopCliRunner $WatchdogPath)
        if ($cliExit -ne 0) {
            throw "Watchdog graceful stop CLI exited with code $cliExit. Refusing to remove PID/signal files or proceed with restore."
        }
    } else {
        $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        if (Test-Path -LiteralPath $WatchdogPath -PathType Leaf) {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                & $nodeExe $WatchdogPath stop 2>&1 | Out-Null
                $cliExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($cliExit -ne 0) {
                throw "Watchdog graceful stop CLI exited with code $cliExit. Refusing to remove PID/signal files or proceed with restore."
            }
        }
    }

    # 2. Stop repo-owned cloudflared instance tracked by logs/cloudflared.pid if still alive.
    $cfPidPath = Join-Path $logsDir 'cloudflared.pid'
    if (Test-Path -LiteralPath $cfPidPath -PathType Leaf) {
        $cfPidText = (Get-Content -LiteralPath $cfPidPath -Raw -ErrorAction Stop).Trim()
        if ($cfPidText -match '^\d{1,9}$') {
            $cfPidInt = [int]$cfPidText
            if (& $isPidAlive $cfPidInt) {
                $cfConfigIdentity = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cloudflared\config.yml'
                if (-not $ProcessEnumerator) {
                    $cfProc = Get-CimInstance Win32_Process -Filter "ProcessId=$cfPidInt" -ErrorAction Stop
                    if ($cfProc -and $cfProc.Name -ieq 'cloudflared.exe' -and
                        $cfProc.CommandLine -and $cfProc.CommandLine.IndexOf($cfConfigIdentity, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                        & $stopPid $cfPidInt
                    }
                } else {
                    & $stopPid $cfPidInt
                }
                $cfDeadline = (Get-Date).AddSeconds([Math]::Max(1, $WaitSeconds))
                while ((Get-Date) -lt $cfDeadline) {
                    if (-not (& $isPidAlive $cfPidInt)) { break }
                    Start-Sleep -Milliseconds 200
                }
                if (& $isPidAlive $cfPidInt) {
                    throw "Could not stop Cloudflare Tunnel process PID $cfPidInt before restore."
                }
            }
        }
    }

    # 3. Stop supervisor first so it cannot respawn workers, then cluster master, then workers/sync.
    $allTargetScripts = @(
        'scripts\watchdog-supervisor.js',
        'src\cluster-master.js',
        'src\cluster.js',
        'src\server.js',
        'src\realtime-cluster-sync.js'
    )
    $phases = @(
        @('scripts\watchdog-supervisor.js'),
        @('src\cluster-master.js', 'src\cluster.js'),
        @('src\server.js', 'src\realtime-cluster-sync.js')
    )
    foreach ($relScripts in $phases) {
        $allProcs = @(& $enumerateNodeProcs)
        $targets = @($allProcs | Where-Object { & $matchesRepoScript $_.CommandLine $relScripts })
        foreach ($proc in $targets) {
            if (& $isPidAlive ([int]$proc.ProcessId)) {
                & $stopPid ([int]$proc.ProcessId)
            }
        }
        if ($targets.Count -gt 0) {
            $deadline = (Get-Date).AddSeconds([Math]::Max(1, $WaitSeconds))
            while ((Get-Date) -lt $deadline) {
                $stillAlive = @($targets | Where-Object { & $isPidAlive ([int]$_.ProcessId) })
                if ($stillAlive.Count -eq 0) { break }
                Start-Sleep -Milliseconds 200
            }
            $survivors = @($targets | Where-Object { & $isPidAlive ([int]$_.ProcessId) })
            if ($survivors.Count -gt 0) {
                $survivorIds = ($survivors | Select-Object -ExpandProperty ProcessId) -join ', '
                throw "GAERU process(es) failed to exit after stop request (PID: $survivorIds). Refusing to remove PID/signal files or proceed with restore."
            }
        }
    }

    # 4. Re-enumerate all GAERU node processes to prove no respawn occurred.
    $postProcs = @(& $enumerateNodeProcs | Where-Object { & $matchesRepoScript $_.CommandLine $allTargetScripts })
    if ($postProcs.Count -gt 0) {
        $respawnIds = ($postProcs | Select-Object -ExpandProperty ProcessId) -join ', '
        throw "GAERU process(es) are still active after teardown (PID: $respawnIds). Refusing to remove PID/signal files or proceed with restore."
    }

    # 5. Verify target HTTP port has zero active listeners (fail-closed).
    $portDeadline = (Get-Date).AddSeconds([Math]::Max(1, $PortWaitSeconds))
    $remainingListener = @()
    while ($true) {
        $remainingListener = @(& $enumerateListeners $Port)
        if ($remainingListener.Count -eq 0) { break }
        if ((Get-Date) -ge $portDeadline) { break }
        Start-Sleep -Milliseconds 250
    }
    if ($remainingListener.Count -gt 0) {
        $ownerPids = ($remainingListener | Select-Object -ExpandProperty OwningProcess -Unique) -join ', '
        throw "Port $Port is still listening (PID: $ownerPids) after stopping GAERU processes. Refusing to remove PID/signal files or proceed with restore."
    }

    # 6. Only after full quiescence is proven, clean verified stale PID/signal files.
    foreach ($staleFile in @('supervisor.pid', 'server.pid', 'cluster.pid', 'cluster-sync.pid', 'cloudflared.pid', 'stop.signal', 'reload.signal')) {
        $fp = Join-Path $logsDir $staleFile
        if (Test-Path -LiteralPath $fp -PathType Leaf) {
            Remove-Item -LiteralPath $fp -Force -ErrorAction Stop
        }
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
    $commitLabel = if ($tarMeta.sourceCommit) { $tarMeta.sourceCommit } else { "unknown ($($tarMeta.sourceManifestState))" }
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
    $savedEnv = Set-ScopedFailoverEnvironment -Connection $conn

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

    $tempExtract = Join-Path (Get-CanonicalTempRoot) ("gaeru_dr_extract_" + [guid]::NewGuid().ToString('N'))

    # Unified fail-closed preflight BEFORE acquiring destructive state, stopping services, or touching DB/media.
    $effectiveConfig = Resolve-FailoverEffectiveConfig -RepoRoot $repoRoot -EnvFile $envPath -BackupRoot $BackupRoot -StagingRoot $tempExtract
    $mediaDest = $effectiveConfig.MediaRoot
    $conn = $effectiveConfig.Connection
    $port = $effectiveConfig.Port
    $uploadsDest = Join-Path $repoRoot 'public\uploads'

    Assert-DedicatedMediaDirectory -MediaDest $mediaDest -RepoRoot $repoRoot -AllowEmptyNew
    Assert-SafeUploadsDirectory -UploadsDest $uploadsDest -RepoRoot $repoRoot -MediaDest $mediaDest -BackupRoot $BackupRoot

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

    $maintLock = Acquire-FailoverMaintenanceLock -RepoRoot $repoRoot
    $dbRestored = $false
    $failoverCompleted = $false
    $savedEnv = $null
    $tmpSql = $null
    $tmpMediaTar = $null
    try {
        Write-FailoverJournal -RepoRoot $repoRoot -State @{
            stage = 'preflight_staging'
            startedAt = (Get-Date -Format 'o')
            dbTarget = $effectiveConfig.Target.Summary
            mediaRoot = $mediaDest
            pgBackup = [IO.Path]::GetFileName($newestPgSql)
            mediaBackup = [IO.Path]::GetFileName($newestMedia)
        }

        $tmpSql = Expand-GzipToTempSql -GzPath $newestPgSql
        $tmpMediaTar = Invoke-GpgDecryptToTemp -SourcePath $newestMedia -Suffix ".tar.gz"
        $tarMeta = Assert-SafeTarArchive -ArchivePath $tmpMediaTar -ReturnMetadata
        if (-not $tarMeta.hasMedia -or [int]$tarMeta.mediaFileCount -lt 1) {
            throw "Media backup archive contains no media files under userdata/storage/apps/gaeru/media: $newestMedia"
        }

        # Fail-closed commit match gate (strict mode rejects missing/invalid manifest, missing git, or mismatch).
        Assert-BackupCommitMatch -TarMeta $tarMeta -RepoRoot $repoRoot -Strict:$StrictCommitMatch | Out-Null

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

        # Verify .env did not mutate during staging before stopping services.
        if ((Get-GaeruBackupSha256 $envPath) -ne $effectiveConfig.EnvFileSha256) {
            throw "Application .env changed during failover preflight. Aborting before stopping services."
        }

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
        $savedEnv = Set-ScopedFailoverEnvironment -Connection $conn -DatabaseUrl $effectiveConfig.DatabaseUrl -MediaRoot $mediaDest -ExtraVars @{ NODE_ENV = 'production' }
        $psqlErrFile = New-RestoreTempFile '.log'
        $expectedDbIdentity = ''
        try {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                # Probe target database identity read-only before mutating anything.
                $preIdentity = (& $psql -q -v ON_ERROR_STOP=1 -tA -d $conn.PGDATABASE -c "SELECT current_database() || '|' || COALESCE(inet_server_port()::text, '') || '|' || (SELECT oid::text FROM pg_database WHERE datname = current_database());" 2>$psqlErrFile | Select-Object -First 1)
                $preIdExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($preIdExit -ne 0 -or -not $preIdentity) {
                $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue } else { "" }
                throw "Could not probe target PostgreSQL identity before restore: $($errDetail.Trim())"
            }
            $expectedDbIdentity = ([string]$preIdentity).Trim()

            # Quiesce other client sessions and verify zero active writers remain (fail-closed).
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                $termOut = @(& $psql -q -v ON_ERROR_STOP=1 -tA -d $conn.PGDATABASE -c "SELECT pid || '|' || pg_terminate_backend(pid)::text FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" 2>$psqlErrFile)
                $termExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($termExit -ne 0) {
                $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue } else { "" }
                throw "Could not terminate lingering PostgreSQL sessions before restore: $($errDetail.Trim())"
            }
            $failedTerms = @($termOut | Where-Object { $_ -match '\|f$' })
            if ($failedTerms.Count -gt 0) {
                throw "PostgreSQL refused to terminate active session(s) before restore: $($failedTerms -join ', ')"
            }
            $quiescedDb = $false
            for ($qAttempt = 0; $qAttempt -lt 6; $qAttempt++) {
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = "Continue"
                try {
                    $activeOthers = (& $psql -q -v ON_ERROR_STOP=1 -tA -d $conn.PGDATABASE -c "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid();" 2>$psqlErrFile | Select-Object -First 1)
                    $qExit = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($qExit -eq 0 -and ([string]$activeOthers).Trim() -eq '0') {
                    $quiescedDb = $true
                    break
                }
                Start-Sleep -Milliseconds 500
            }
            if (-not $quiescedDb) {
                throw "Database $($conn.PGDATABASE) still has active external sessions after quiescence check. Aborting restore."
            }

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
            $dbRestored = $true

            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = "Continue"
            try {
                $postIdentity = (& $psql -q -v ON_ERROR_STOP=1 -tA -d $conn.PGDATABASE -c "SELECT current_database() || '|' || COALESCE(inet_server_port()::text, '') || '|' || (SELECT oid::text FROM pg_database WHERE datname = current_database());" 2>$psqlErrFile | Select-Object -First 1)
                $postIdExit = $LASTEXITCODE
                $verifyCounts = & $psql -q -v ON_ERROR_STOP=1 -tA -d $conn.PGDATABASE -c "SELECT 'public_tables=' || count(*) FROM pg_tables WHERE schemaname='public' UNION ALL SELECT 'products=' || count(*) FROM products UNION ALL SELECT 'orders=' || count(*) FROM orders UNION ALL SELECT 'media_upload_originals=' || count(*) FROM media_upload_originals UNION ALL SELECT 'schema_migrations=' || count(*) FROM schema_migrations;" 2>$psqlErrFile
                $verifyCountExit = $LASTEXITCODE
            } finally {
                $ErrorActionPreference = $prevEap
            }
            if ($postIdExit -ne 0 -or ([string]$postIdentity).Trim() -ne $expectedDbIdentity) {
                throw "Post-restore PostgreSQL identity mismatch (expected '$expectedDbIdentity', got '$postIdentity')."
            }
            if ($verifyCountExit -ne 0) {
                $errDetail = if (Test-Path -LiteralPath $psqlErrFile) { Get-Content -LiteralPath $psqlErrFile -Raw -ErrorAction SilentlyContinue } else { "" }
                throw "Post-restore PostgreSQL verification query failed: $($errDetail.Trim())"
            }
            Write-Output "Post-restore PostgreSQL verification (identity=$expectedDbIdentity):"
            $verifyCounts | ForEach-Object { Write-Output "  $_" }
            Write-FailoverJournal -RepoRoot $repoRoot -State @{
                stage = 'db_restored'
                updatedAt = (Get-Date -Format 'o')
                dbTarget = $effectiveConfig.Target.Summary
                dbIdentity = $expectedDbIdentity
                mediaRoot = $mediaDest
            }
        } finally {
            Remove-RestoreTempFile $psqlErrFile
        }

        Write-Output "[2/4] Verifying release schema compatibility on PC (target identity=$expectedDbIdentity)..."
        if ((Get-GaeruBackupSha256 $envPath) -ne $effectiveConfig.EnvFileSha256) {
            throw "Application .env changed before schema compatibility gate. Keeping origin offline."
        }
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $schemaOut = & $nodeExe $schemaContractScript --release-dir $repoRoot --app-dir $repoRoot --reload-mode restart --strict-env-file --expected-db-identity $expectedDbIdentity 2>&1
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
        # Re-verify dedicated destination invariants immediately before destructive mirror.
        Assert-DedicatedMediaDirectory -MediaDest $mediaDest -RepoRoot $repoRoot -AllowEmptyNew
        if (-not (Test-Path -LiteralPath $mediaDest)) {
            New-Item -ItemType Directory -Path $mediaDest -Force -ErrorAction Stop | Out-Null
            Assert-NoReparsePointsInAncestors -FullPath $mediaDest -Label 'MEDIA_ROOT'
        }
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            & robocopy $extractedMedia $mediaDest /E /PURGE /XJ /NFL /NDL /NJH /NJS /NC /NS /XF ".gaeru-storage-check" | Out-Null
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
            if (Test-Path -LiteralPath $extractedUploads -PathType Container) {
                Assert-SafeUploadsDirectory -UploadsDest $uploadsDest -RepoRoot $repoRoot -MediaDest $mediaDest -BackupRoot $BackupRoot
                if (-not (Test-Path -LiteralPath $uploadsDest)) {
                    New-Item -ItemType Directory -Path $uploadsDest -Force -ErrorAction Stop | Out-Null
                }
                $prevEap = $ErrorActionPreference
                $ErrorActionPreference = "Continue"
                try {
                    & robocopy $extractedUploads $uploadsDest /E /PURGE /XJ /NFL /NDL /NJH /NJS /NC /NS /XF ".gitkeep" | Out-Null
                    $uploadsCopyExit = $LASTEXITCODE
                } finally {
                    $ErrorActionPreference = $prevEap
                }
                if ($uploadsCopyExit -ge 8) { throw "robocopy public/uploads mirror failed with exit code $uploadsCopyExit" }
                Write-Output "OK: Restored public/uploads to $uploadsDest."
            }
        }

        Write-FailoverJournal -RepoRoot $repoRoot -State @{
            stage = 'media_restored'
            updatedAt = (Get-Date -Format 'o')
            dbTarget = $effectiveConfig.Target.Summary
            dbIdentity = $expectedDbIdentity
            mediaRoot = $mediaDest
        }

        Write-Output "[4/4] Starting GAERU server & Cloudflare tunnel on PC..."
        if ((Get-GaeruBackupSha256 $envPath) -ne $effectiveConfig.EnvFileSha256) {
            throw "Application .env changed before startup. Keeping origin offline."
        }
        Set-EnvFileValue -EnvFile $envPath -Key 'NODE_ENV' -Value 'production'
        Set-EnvFileValue -EnvFile $envPath -Key 'ALLOW_PC_SUPERVISOR' -Value 'true'

        $failoverBootId = 'dr-' + [guid]::NewGuid().ToString('N')
        $startupSavedEnv = Set-ScopedFailoverEnvironment -Connection $conn -DatabaseUrl $effectiveConfig.DatabaseUrl -MediaRoot $mediaDest -ExtraVars @{
            NODE_ENV = 'production'
            ALLOW_PC_SUPERVISOR = 'true'
            GAERU_CLUSTER_BOOT_ID = $failoverBootId
            GAERU_MAINTENANCE_TOKEN = $maintLock.Token
        }
        try {
            Start-Process -FilePath $nodeExe -ArgumentList ('"' + $watchdog + '"') -WorkingDirectory $repoRoot -WindowStyle Hidden -ErrorAction Stop
        } finally {
            Restore-ScopedEnvironment -Saved $startupSavedEnv
        }

        $ready = $false
        for ($attempt = 0; $attempt -lt 30; $attempt++) {
            try {
                $response = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/readyz?fresh=1" -TimeoutSec 2 -ErrorAction Stop
                $respBody = $response.Content | ConvertFrom-Json
                $respBootId = [string]($response.Headers['X-Gaeru-Boot-Id'])
                if ($response.StatusCode -eq 200 -and $respBody.isReady -eq $true -and $respBody.db -eq 'ok' -and $respBootId -eq $failoverBootId) {
                    $ready = $true
                    break
                }
            } catch { }
            Start-Sleep -Seconds 2
        }
        if (-not $ready) {
            throw "GAERU started but did not confirm database, media, and new boot identity ($failoverBootId) readiness on port $port."
        }

        $failoverCompleted = $true
        Write-FailoverJournal -RepoRoot $repoRoot -State @{
            stage = 'completed'
            completedAt = (Get-Date -Format 'o')
            dbTarget = $effectiveConfig.Target.Summary
            dbIdentity = $expectedDbIdentity
            bootId = $failoverBootId
            mediaRoot = $mediaDest
        }
        Release-FailoverMaintenanceLock -LockInfo $maintLock

        $autoStartTaskAfter = Get-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction SilentlyContinue
        if ($autoStartTaskAfter) {
            try {
                Enable-ScheduledTask -TaskName "GAERU_Server_AutoStart" -ErrorAction Stop | Out-Null
            } catch {
                Write-Warning "Could not re-enable scheduled task GAERU_Server_AutoStart (run as Administrator if auto-start on reboot is needed): $($_.Exception.Message)"
            }
        }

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
    } catch {
        if ($dbRestored -and -not $failoverCompleted) {
            try { Set-EnvFileValue -EnvFile $envPath -Key 'ALLOW_PC_SUPERVISOR' -Value 'false' } catch { }
            Write-FailoverJournal -RepoRoot $repoRoot -State @{
                stage = 'failed_after_db_restore'
                failedAt = (Get-Date -Format 'o')
                dbTarget = $effectiveConfig.Target.Summary
                mediaRoot = $mediaDest
                error = $_.Exception.Message
            }
        }
        throw
    } finally {
        Release-FailoverMaintenanceLock -LockInfo $maintLock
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
    }
}
