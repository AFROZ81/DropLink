[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$frontendRoot = Join-Path $repositoryRoot 'frontend'
$frontendOutput = Join-Path $frontendRoot 'dist'
$apiProject = Join-Path $repositoryRoot 'backend/src/DropLink.Api/DropLink.Api.csproj'
$publishParent = Join-Path $repositoryRoot 'artifacts/publish'
$finalPath = Join-Path $publishParent 'DropLink'
$lockPath = Join-Path $publishParent '.droplink-publish.lock'
$validator = Join-Path $PSScriptRoot 'Validate-PublishedArtifact.ps1'
$lockStream = $null
$ownsLock = $false
$stageRoot = $null

function Assert-NoReparsePointInPath {
    param([string] $Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    $driveRoot = [System.IO.Path]::GetPathRoot($full)
    $current = $driveRoot
    $tail = $full.Substring($driveRoot.Length).Split([char[]]@('\', '/'), [System.StringSplitOptions]::RemoveEmptyEntries)
    foreach ($segment in $tail) {
        $current = Join-Path $current $segment
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point is not permitted in the publishing path: $current" }
        }
    }
}

function Assert-ContainedPath {
    param([string] $Child, [string] $Parent)
    $parentFull = [System.IO.Path]::GetFullPath($Parent).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    $childFull = [System.IO.Path]::GetFullPath($Child)
    if (-not $childFull.StartsWith($parentFull, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Refusing an out-of-scope publishing path: $childFull" }
}

function Assert-TreeHasNoReparsePoints {
    param([string] $Root)
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push([System.IO.Path]::GetFullPath($Root))
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
            $attributes = [System.IO.File]::GetAttributes($entry)
            if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point is not permitted in build input/output: $entry" }
            if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { $pending.Push($entry) }
        }
    }
}

function Remove-OwnedStage {
    param([string] $Path)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) { return }
    Assert-ContainedPath -Child $Path -Parent $publishParent
    Assert-NoReparsePointInPath -Path $Path
    Remove-Item -LiteralPath $Path -Recurse -Force
}

try {
    foreach ($required in @((Join-Path $repositoryRoot 'global.json'), (Join-Path $frontendRoot 'package.json'), (Join-Path $frontendRoot 'package-lock.json'), $apiProject, $validator)) {
        if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "Required publishing input is missing: $required" }
    }
    $dotnet = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $dotnet) { throw 'dotnet.exe is unavailable.' }
    if (-not $node) { throw 'node.exe is unavailable.' }
    if (-not $npm) { throw 'npm.cmd is unavailable.' }
    $sdkFile = Get-Content -LiteralPath (Join-Path $repositoryRoot 'global.json') -Raw | ConvertFrom-Json
    Push-Location -LiteralPath $repositoryRoot
    try { $sdk = (& $dotnet.Source --version).Trim(); if ($LASTEXITCODE -ne 0) { throw 'dotnet --version failed.' } }
    finally { Pop-Location }
    $nodeVersion = (& $node.Source --version).Trim(); if ($LASTEXITCODE -ne 0) { throw 'node --version failed.' }
    $npmVersion = (& $npm.Source --version).Trim(); if ($LASTEXITCODE -ne 0) { throw 'npm --version failed.' }
    Write-Host "Using SDK $sdk (global.json pin $($sdkFile.sdk.version), rollForward $($sdkFile.sdk.rollForward)), Node $nodeVersion, npm $npmVersion."

    if (-not (Test-Path -LiteralPath $publishParent -PathType Container)) { $null = New-Item -ItemType Directory -Path $publishParent }
    Assert-NoReparsePointInPath -Path $publishParent
    $publishParentFull = [System.IO.Path]::GetFullPath($publishParent)
    $finalFull = [System.IO.Path]::GetFullPath($finalPath)
    Assert-ContainedPath -Child $finalFull -Parent $publishParentFull
    if (Test-Path -LiteralPath $finalFull) { Assert-NoReparsePointInPath -Path $finalFull }
    try { $lockStream = New-Object System.IO.FileStream($lockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None) }
    catch { throw "Another publisher may be running, or a stale lock exists at '$lockPath'. Do not remove it until you have confirmed no publishing process is active. $($_.Exception.Message)" }
    $ownsLock = $true
    $lockText = [System.Text.Encoding]::UTF8.GetBytes("PID=$PID`r`nStarted=$([DateTime]::UtcNow.ToString('o'))`r`n")
    $lockStream.Write($lockText, 0, $lockText.Length); $lockStream.Flush()

    if (-not [string]::IsNullOrWhiteSpace($env:NODE_OPTIONS) -or -not [string]::IsNullOrWhiteSpace($env:NODE_TLS_REJECT_UNAUTHORIZED)) {
        throw 'NODE_OPTIONS or NODE_TLS_REJECT_UNAUTHORIZED is set. Clear the conflicting process environment before publishing; normal TLS validation is required.'
    }

    $stageRoot = Join-Path $publishParent ('staging-' + [guid]::NewGuid().ToString('N'))
    $stagePublish = Join-Path $stageRoot 'publish'
    $null = New-Item -ItemType Directory -Path $stagePublish
    Assert-NoReparsePointInPath -Path $stageRoot

    Push-Location -LiteralPath $frontendRoot
    try {
        Write-Host 'Restoring frontend dependencies from package-lock.json (npm ci)...' -ForegroundColor Cyan
        & $npm.Source ci
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE. No stale frontend output will be published." }
        Write-Host 'Building fresh production frontend...' -ForegroundColor Cyan
        & $npm.Source run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE. No stale frontend output will be published." }
    }
    finally { Pop-Location }
    if (-not (Test-Path -LiteralPath $frontendOutput -PathType Container)) { throw 'Fresh frontend build did not produce frontend/dist.' }
    Assert-NoReparsePointInPath -Path $frontendOutput
    Assert-TreeHasNoReparsePoints -Root $frontendOutput

    Push-Location -LiteralPath $repositoryRoot
    try {
        Write-Host 'Restoring backend dependencies...' -ForegroundColor Cyan
        & $dotnet.Source restore $apiProject
        if ($LASTEXITCODE -ne 0) { throw "dotnet restore failed with exit code $LASTEXITCODE." }
        Write-Host 'Publishing framework-dependent .NET 10 API...' -ForegroundColor Cyan
        & $dotnet.Source publish $apiProject --configuration Release --no-restore --self-contained false '-p:UseAppHost=false' --output $stagePublish
        if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE." }
    }
    finally { Pop-Location }

    $webRoot = Join-Path $stagePublish 'wwwroot'
    if (Test-Path -LiteralPath $webRoot) { throw 'Backend publish unexpectedly created wwwroot; refusing to mix generated content.' }
    $null = New-Item -ItemType Directory -Path $webRoot
    Copy-Item -Path (Join-Path $frontendOutput '*') -Destination $webRoot -Recurse -Force
    Assert-NoReparsePointInPath -Path $stagePublish
    Write-Host 'Validating the combined staged artifact...' -ForegroundColor Cyan
    & (Join-Path $PSHOME 'powershell.exe') -NoProfile -File $validator -ArtifactPath $stagePublish
    if ($LASTEXITCODE -ne 0) { throw "Staged artifact validation failed with exit code $LASTEXITCODE. The existing successful artifact was not touched." }

    $backupPath = $null
    $promoted = $false
    try {
        if (Test-Path -LiteralPath $finalFull) {
            $backupPath = Join-Path $publishParent ('DropLink-backup-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ') + '-' + [guid]::NewGuid().ToString('N'))
            Assert-ContainedPath -Child $backupPath -Parent $publishParentFull
            Move-Item -LiteralPath $finalFull -Destination $backupPath
        }
        Move-Item -LiteralPath $stagePublish -Destination $finalFull
        $promoted = $true
    }
    catch {
        $promotionError = $_
        if ((-not (Test-Path -LiteralPath $finalFull)) -and $backupPath -and (Test-Path -LiteralPath $backupPath)) {
            try { Move-Item -LiteralPath $backupPath -Destination $finalFull }
            catch { throw "Promotion failed and rollback also failed. Previous artifact remains at '$backupPath'; staging remains at '$stagePublish'. Promotion: $($promotionError.Exception.Message) Rollback: $($_.Exception.Message)" }
        }
        throw "Artifact promotion failed. Previous artifact was restored when available. Staged output remains at '$stagePublish'. $($promotionError.Exception.Message)"
    }
    if (-not $promoted) { throw 'Artifact promotion did not complete.' }
    Write-Host "Production artifact successfully validated and promoted: $finalFull" -ForegroundColor Green
    if ($backupPath) { Write-Host "Previous successful artifact retained at: $backupPath" }
    Write-Host 'No deployment was performed.'
}
catch {
    [Console]::Error.WriteLine("Production publishing failed: $($_.Exception.Message)")
    exit 1
}
finally {
    if ($stageRoot -and (Test-Path -LiteralPath $stageRoot)) {
        try { Remove-OwnedStage -Path $stageRoot }
        catch { Write-Warning "Could not safely remove owned staging directory '$stageRoot': $($_.Exception.Message)" }
    }
    if ($lockStream) { $lockStream.Dispose() }
    if ($ownsLock -and (Test-Path -LiteralPath $lockPath)) {
        try { Remove-Item -LiteralPath $lockPath -Force }
        catch { Write-Warning "Could not remove publisher lock '$lockPath'; inspect it before manual removal." }
    }
}
