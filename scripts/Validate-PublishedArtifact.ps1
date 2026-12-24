[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string] $ArtifactPath,

    [switch] $RunNegativeTests
)

$ErrorActionPreference = 'Stop'
$helper = Join-Path $PSScriptRoot 'validate-published-artifact.mjs'

function Assert-NoReparseAncestor {
    param([string] $Path)
    $full = [System.IO.Path]::GetFullPath($Path)
    $driveRoot = [System.IO.Path]::GetPathRoot($full)
    $current = $driveRoot
    foreach ($segment in $full.Substring($driveRoot.Length).Split([char[]]@('\', '/'), [System.StringSplitOptions]::RemoveEmptyEntries)) {
        $current = Join-Path $current $segment
        if (Test-Path -LiteralPath $current) {
            $item = Get-Item -LiteralPath $current -Force
            if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point is not permitted in the artifact path: $current" }
        }
    }
}

function Resolve-ArtifactPath {
    param([string] $Path)

    $location = Get-Location
    $providerName = $null
    if ($Path -match '^(?<provider>[^:]+)::') { $providerName = $Matches.provider }
    $driveName = $null
    if ($Path -match '^(?<drive>[^:]+):') { $driveName = $Matches.drive }
    $rootedFileSystemPath = $Path -match '^(?:[A-Za-z]:[\\/]|[\\/]{2})'

    if ($providerName -and $providerName -cne 'FileSystem') {
        throw 'ArtifactPath must identify a FileSystem path.'
    }
    if ($driveName) {
        $drive = Get-PSDrive -Name $driveName -ErrorAction SilentlyContinue
        if ($drive -and $drive.Provider.Name -cne 'FileSystem') {
            throw 'ArtifactPath must identify a FileSystem path.'
        }
    }
    if (-not $providerName -and -not $driveName -and -not $rootedFileSystemPath -and $location.Provider.Name -cne 'FileSystem') {
        throw 'A relative ArtifactPath requires the current location to use the FileSystem provider.'
    }

    $providerPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    return [System.IO.Path]::GetFullPath($providerPath)
}

function Assert-NoReparseTree {
    param([string] $Root)
    $pending = New-Object 'System.Collections.Generic.Stack[string]'
    $pending.Push($Root)
    while ($pending.Count -gt 0) {
        $directory = $pending.Pop()
        foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
            $attributes = [System.IO.File]::GetAttributes($entry)
            if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Reparse point is not permitted in the artifact: $entry" }
            if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { $pending.Push($entry) }
        }
    }
}

function Test-PublishedArtifact {
    param([string] $Root)

    if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) { throw 'Shared artifact-validation helper is missing.' }
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $node) { throw 'Node.js is required for artifact-validation preflight but node.exe is unavailable.' }
    $rootFull = $Root
    Assert-NoReparseAncestor -Path $rootFull
    if (-not (Test-Path -LiteralPath $rootFull -PathType Container)) { throw "Artifact directory does not exist: $rootFull" }
    Assert-NoReparseTree -Root $rootFull

    $output = & $node.Source $helper --mode windows --artifact $rootFull --json
    if ($LASTEXITCODE -ne 0) { throw 'Shared artifact validation failed.' }
    try { $result = ($output -join "`n") | ConvertFrom-Json }
    catch { throw 'Shared artifact validator returned invalid result data.' }

    $configPath = Join-Path $rootFull 'web.config'
    $settings = New-Object System.Xml.XmlReaderSettings
    $settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit
    $settings.XmlResolver = $null
    $reader = [System.Xml.XmlReader]::Create($configPath, $settings)
    try {
        $document = New-Object System.Xml.XmlDocument
        $document.XmlResolver = $null
        $document.Load($reader)
    }
    finally { $reader.Dispose() }
    $handlers = $document.SelectNodes('/configuration//system.webServer/aspNetCore')
    if ($handlers.Count -ne 1) { throw 'Generated IIS web.config must contain exactly one ASP.NET Core handler configuration.' }
    $aspNet = $handlers[0]
    if ($aspNet.GetAttribute('processPath') -cne 'dotnet' -or $aspNet.GetAttribute('arguments') -cne '.\DropLink.Api.dll') { throw 'Generated IIS web.config does not launch the framework-dependent DropLink.Api.dll as expected.' }
    $result | Add-Member -NotePropertyName HostingModel -NotePropertyValue $aspNet.GetAttribute('hostingModel')
    $result | Add-Member -NotePropertyName ProcessPath -NotePropertyValue $aspNet.GetAttribute('processPath')
    $result | Add-Member -NotePropertyName Arguments -NotePropertyValue $aspNet.GetAttribute('arguments')
    $result | Add-Member -NotePropertyName StdoutLogEnabled -NotePropertyValue $aspNet.GetAttribute('stdoutLogEnabled')
    return $result
}

function Invoke-NegativeTests {
    param([string] $ValidRoot)

    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('droplink-artifact-tests-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $tempRoot
    try {
        $tests = @(
            @{ Name = 'missing index'; Action = { param($p) Remove-Item -LiteralPath (Join-Path $p 'wwwroot/index.html') } },
            @{ Name = 'missing referenced asset'; Action = { param($p) $asset = Get-ChildItem -LiteralPath (Join-Path $p 'wwwroot/assets') -File | Select-Object -First 1; Remove-Item -LiteralPath $asset.FullName } },
            @{ Name = 'missing manifest icon'; Action = { param($p) Remove-Item -LiteralPath (Join-Path $p 'wwwroot/icons/droplink-192.png') } },
            @{ Name = 'incorrect worker version'; Action = { param($p) $f = Join-Path $p 'wwwroot/sw.js'; $s = [System.IO.File]::ReadAllText($f); [System.IO.File]::WriteAllText($f, ($s -replace 'const VERSION = "[0-9a-f]{20}";', 'const VERSION = "00000000000000000000";'), [System.Text.Encoding]::UTF8) } },
            @{ Name = 'unexpected worker allowlist'; Action = { param($p) $f = Join-Path $p 'wwwroot/sw.js'; $s = [System.IO.File]::ReadAllText($f); [System.IO.File]::WriteAllText($f, ($s -replace 'const ASSETS = \[', 'const ASSETS = ["/extra.txt",'), [System.Text.Encoding]::UTF8) } },
            @{ Name = 'unexpected static asset'; Action = { param($p) Set-Content -LiteralPath (Join-Path $p 'wwwroot/extra.txt') -Value 'unexpected' } },
            @{ Name = 'source map'; Action = { param($p) Set-Content -LiteralPath (Join-Path $p 'wwwroot/assets/test.js.map') -Value '{}' } },
            @{ Name = 'reserved route collision'; Action = { param($p) $null = New-Item -ItemType Directory -Path (Join-Path $p 'wwwroot/api') } },
            @{ Name = 'missing backend assembly'; Action = { param($p) Remove-Item -LiteralPath (Join-Path $p 'DropLink.Core.dll') } },
            @{ Name = 'invalid web.config'; Action = { param($p) Set-Content -LiteralPath (Join-Path $p 'web.config') -Value '<configuration>' } }
        )
        foreach ($case in $tests) {
            $copy = Join-Path $tempRoot ([guid]::NewGuid().ToString('N'))
            $null = New-Item -ItemType Directory -Path $copy
            Copy-Item -Path (Join-Path $ValidRoot '*') -Destination $copy -Recurse -Force
            & $case.Action $copy
            $rejected = $false
            try { $null = Test-PublishedArtifact -Root $copy } catch { $rejected = $true }
            if (-not $rejected) { throw "Negative artifact validation case did not fail: $($case.Name)" }
            Write-Host "PASS negative case: $($case.Name)"
        }
        $junctionCopy = Join-Path $tempRoot ([guid]::NewGuid().ToString('N'))
        $junctionTarget = Join-Path $tempRoot ('junction-target-' + [guid]::NewGuid().ToString('N'))
        $junctionPath = Join-Path $junctionCopy 'wwwroot/reparse-test'
        $junctionCreated = $false
        try {
            $null = New-Item -ItemType Directory -Path $junctionCopy
            Copy-Item -Path (Join-Path $ValidRoot '*') -Destination $junctionCopy -Recurse -Force
            $null = New-Item -ItemType Directory -Path $junctionTarget
            $null = New-Item -ItemType Junction -Path $junctionPath -Target $junctionTarget -ErrorAction Stop
            $junctionCreated = $true
            $rejected = $false
            try { $null = Test-PublishedArtifact -Root $junctionCopy } catch { $rejected = $true }
            if (-not $rejected) { throw 'Negative artifact validation case did not reject a junction.' }
            Write-Host 'PASS negative case: reparse-point junction'
        }
        catch {
            if (-not $junctionCreated) { Write-Host "SKIP reparse-point negative case: safe junction creation was unavailable ($($_.Exception.Message))." }
            else { throw }
        }
        finally { if ($junctionCreated -and (Test-Path -LiteralPath $junctionPath)) { [System.IO.Directory]::Delete($junctionPath, $false) } }
    }
    finally { if (Test-Path -LiteralPath $tempRoot) { Remove-Item -LiteralPath $tempRoot -Recurse -Force } }
}

try {
    $resolvedArtifactPath = Resolve-ArtifactPath -Path $ArtifactPath
    $result = Test-PublishedArtifact -Root $resolvedArtifactPath
    Write-Host "Validated artifact: $($result.root)"
    Write-Host "Files: $($result.fileCount); bytes: $($result.totalBytes)"
    Write-Host "Service worker version: $($result.workerVersion); allowlist entries: $($result.allowlistCount)"
    Write-Host "IIS web.config: processPath=$($result.ProcessPath); arguments=$($result.Arguments); hostingModel=$($result.HostingModel); stdoutLogEnabled=$($result.StdoutLogEnabled)"
    if ($RunNegativeTests) { Invoke-NegativeTests -ValidRoot $resolvedArtifactPath }
    exit 0
}
catch {
    [Console]::Error.WriteLine("Artifact validation failed: $($_.Exception.Message)")
    exit 1
}
