[CmdletBinding()]
param(
    [switch] $Child
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$artifactRoot = [System.IO.Path]::GetFullPath((Join-Path $repositoryRoot 'artifacts/publish/DropLink'))
$validator = Join-Path $PSScriptRoot 'Validate-PublishedArtifact.ps1'
$endpoint = 'https://localhost:5443'

function Test-ListeningPort {
    param([int] $Port)
    foreach ($address in @([System.Net.IPAddress]::Loopback, [System.Net.IPAddress]::IPv6Loopback)) {
        $listener = $null
        try {
            $listener = New-Object System.Net.Sockets.TcpListener($address, $Port)
            $listener.Server.ExclusiveAddressUse = $true
            $listener.Start()
        }
        catch [System.Net.Sockets.SocketException] {
            if ($_.Exception.SocketErrorCode -eq [System.Net.Sockets.SocketError]::AddressFamilyNotSupported) { continue }
            return $true
        }
        catch { throw "Could not safely check port $Port on $address. $($_.Exception.Message)" }
        finally { if ($listener) { $listener.Stop() } }
    }
    return $false
}

function Invoke-ArtifactValidation {
    & (Join-Path $PSHOME 'powershell.exe') -NoProfile -File $validator -ArtifactPath $artifactRoot
    if ($LASTEXITCODE -ne 0) { throw "Published artifact validation failed with exit code $LASTEXITCODE." }
}

if ($Child) {
    try {
        Invoke-ArtifactValidation
        $env:ASPNETCORE_ENVIRONMENT = 'Production'
        $env:DOTNET_ENVIRONMENT = 'Production'
        $env:AllowedHosts = 'localhost'
        $env:DropLink__SignalR__TrustedOrigins__0 = $endpoint
        $env:ASPNETCORE_URLS = $endpoint
        $env:Kestrel__Certificates__Default__Subject = 'localhost'
        $env:Kestrel__Certificates__Default__Store = 'My'
        $env:Kestrel__Certificates__Default__Location = 'CurrentUser'
        $env:Kestrel__Certificates__Default__AllowInvalid = 'false'
        Set-Location -LiteralPath $artifactRoot
        Write-Host "Running the published DropLink API in Production at $endpoint" -ForegroundColor Cyan
        Write-Host 'Logs remain visible in this window. Press Ctrl+C in this window to stop only this launcher-owned app.' -ForegroundColor Yellow
        & dotnet.exe (Join-Path $artifactRoot 'DropLink.Api.dll') --contentRoot $artifactRoot
        if ($LASTEXITCODE -ne 0) { throw "Published application exited with code $LASTEXITCODE." }
        exit 0
    }
    catch {
        [Console]::Error.WriteLine("Published application failed: $($_.Exception.Message)")
        exit 1
    }
}

try {
    if (-not (Test-Path -LiteralPath (Join-Path $artifactRoot 'DropLink.Api.dll') -PathType Leaf)) {
        throw "Published artifact was not found at '$artifactRoot'. Run scripts/Publish-Production.ps1 first."
    }
    Invoke-ArtifactValidation

    $environment = [System.Environment]::GetEnvironmentVariables()
    $conflicts = New-Object 'System.Collections.Generic.List[string]'
    foreach ($keyObject in $environment.Keys) {
        $key = [string] $keyObject
        $normalized = $key.Replace('__', ':')
        $configurationKey = $normalized -replace '^ASPNETCORE_', ''
        if ($normalized -match '^(?:ASPNETCORE_ENVIRONMENT|DOTNET_ENVIRONMENT|AllowedHosts|ASPNETCORE_URLS|ASPNETCORE_HTTP_PORTS|ASPNETCORE_HTTPS_PORTS|DOTNET_URLS|ASPNETCORE_CONTENTROOT|ASPNETCORE_WEBROOT|DOTNET_STARTUP_HOOKS|ASPNETCORE_HOSTINGSTARTUPASSEMBLIES|ASPNETCORE_HOSTINGSTARTUPEXCLUDEASSEMBLIES)$' -or
            $configurationKey -ceq 'AllowedHosts' -or
            $configurationKey -match '^Kestrel:(?:Endpoints|Certificates)(?::|$)' -or
            $configurationKey -match '^DropLink:SignalR:TrustedOrigins(?::\d+)?$') {
            if (-not [string]::IsNullOrWhiteSpace([string] $environment[$key])) { $conflicts.Add($key) }
        }
    }
    if ($conflicts.Count -gt 0) { throw "Conflicting inherited settings could change the local host, environment, endpoints, certificate, startup hooks or trusted origins: $($conflicts -join ', '). Clear these process-level settings before retrying." }

    if (Test-ListeningPort -Port 5443) { throw 'Port 5443 is already occupied. Stop the owning application yourself; this launcher will not terminate it.' }
    $dotnet = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    if (-not $dotnet) { throw 'dotnet.exe is unavailable. Install the .NET 10 runtime before running the published artifact.' }
    Push-Location -LiteralPath $repositoryRoot
    try { $certificateOutput = & $dotnet.Source dev-certs https --check --trust 2>&1; $certificateCode = $LASTEXITCODE }
    finally { Pop-Location }
    if ($certificateCode -ne 0) {
        $certificateOutput | ForEach-Object { Write-Host $_ }
        throw 'A valid, trusted localhost development certificate is unavailable. The launcher did not create, trust, export or replace a certificate; HTTPS smoke testing cannot start.'
    }

    $childScript = $PSCommandPath
    $childProcess = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList @('-NoProfile', '-NoExit', '-File', ('"' + $childScript + '"'), '-Child') -WorkingDirectory $artifactRoot -WindowStyle Normal -PassThru
    Write-Host "Waiting up to 30 seconds for $endpoint/health and the root application..." -ForegroundColor Cyan
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $lastFailure = 'No response received.'
    $ready = $false
    while ($timer.Elapsed.TotalSeconds -lt 30) {
        $childProcess.Refresh()
        if ($childProcess.HasExited) { throw "The launcher-owned application terminal exited with code $($childProcess.ExitCode). Review its visible logs." }
        try {
            $health = Invoke-WebRequest -Uri ($endpoint + '/health') -Method Get -UseBasicParsing -TimeoutSec 3
            $root = Invoke-WebRequest -Uri ($endpoint + '/') -Method Get -UseBasicParsing -TimeoutSec 3
            if ($health.StatusCode -eq 200 -and $health.Content -match 'Healthy' -and $root.StatusCode -eq 200 -and $root.Content -match '<html') { $ready = $true; break }
            $lastFailure = "health=$($health.StatusCode), root=$($root.StatusCode)"
        }
        catch { $lastFailure = $_.Exception.Message }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw "Published app readiness was not confirmed within 30 seconds. Last result: $lastFailure. Review the visible child window and stop it there with Ctrl+C if needed." }
    Write-Host "Published app is ready: $endpoint" -ForegroundColor Green
    Write-Host "Application logs and safe shutdown are in the visible child window (PID $($childProcess.Id)). No unrelated process is managed."
}
catch {
    [Console]::Error.WriteLine("Published-app launcher failed: $($_.Exception.Message)")
    exit 1
}
