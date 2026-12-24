[CmdletBinding()]
param(
    [ValidateSet('Dev', 'Preview')]
    [string] $Mode = 'Dev',

    [ValidateSet('None', 'Backend', 'Frontend')]
    [string] $Child = 'None'
)

$ErrorActionPreference = 'Stop'
$repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$backendProject = Join-Path $repositoryRoot 'backend/src/DropLink.Api/DropLink.Api.csproj'
$frontendRoot = Join-Path $repositoryRoot 'frontend'
$packageFile = Join-Path $frontendRoot 'package.json'
$globalFile = Join-Path $repositoryRoot 'global.json'
$scriptPath = $PSCommandPath

function Write-ChildFailure {
    param([string] $Message)

    Write-Host ''
    Write-Host $Message -ForegroundColor Red
    Write-Host 'Press Ctrl+C here to stop this launcher-owned process. No unrelated process will be stopped.'
}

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
            if ($_.Exception.SocketErrorCode -eq [System.Net.Sockets.SocketError]::AddressFamilyNotSupported) {
                continue
            }
            return $true
        }
        catch {
            throw "Could not safely check TCP port $Port on $address. $($_.Exception.Message)"
        }
        finally {
            if ($listener) { $listener.Stop() }
        }
    }

    return $false
}

function Start-ChildTerminal {
    param(
        [ValidateSet('Backend', 'Frontend')]
        [string] $Role,
        [string] $SelectedMode
    )

    $windowsPowerShell = Join-Path $PSHOME 'powershell.exe'
    $quotedScriptPath = '"' + $scriptPath + '"'
    $arguments = '-NoProfile -NoExit -File ' + $quotedScriptPath + ' -Child ' + $Role + ' -Mode ' + $SelectedMode
    return Start-Process -FilePath $windowsPowerShell -ArgumentList $arguments -WorkingDirectory $repositoryRoot -WindowStyle Normal -PassThru
}

function Wait-ForHttpResponse {
    param(
        [System.Diagnostics.Process] $Process,
        [string] $Uri,
        [int] $TimeoutSeconds = 30
    )

    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $lastFailure = 'No HTTP response was received.'

    while ($timer.Elapsed.TotalSeconds -lt $TimeoutSeconds) {
        $Process.Refresh()
        if ($Process.HasExited) {
            return [pscustomobject]@{ Ready = $false; Detail = 'The launcher-owned terminal exited.' }
        }

        try {
            $response = Invoke-WebRequest -Uri $Uri -Method Get -UseBasicParsing -TimeoutSec 3
            if ($response.StatusCode -eq 200) {
                return [pscustomobject]@{ Ready = $true; Detail = "HTTP $($response.StatusCode)." }
            }
            $lastFailure = "Received HTTP $($response.StatusCode)."
        }
        catch {
            $lastFailure = $_.Exception.Message
        }

        Start-Sleep -Seconds 1
    }

    return [pscustomobject]@{ Ready = $false; Detail = "Timed out after $TimeoutSeconds seconds. Last check: $lastFailure" }
}

if ($Child -eq 'Backend') {
    $env:ASPNETCORE_ENVIRONMENT = 'Development'
    $env:DropLink__SignalR__TrustedOrigins__0 = 'http://127.0.0.1:5173'
    $env:DropLink__SignalR__TrustedOrigins__1 = 'http://127.0.0.1:4173'
    Set-Location -LiteralPath $repositoryRoot
    Write-Host 'Starting DropLink API with the existing HTTPS launch profile.' -ForegroundColor Cyan
    & dotnet run --project $backendProject --launch-profile https
    if ($LASTEXITCODE -ne 0) {
        Write-ChildFailure "Backend exited with code $LASTEXITCODE. Review the output above."
    }
    return
}

if ($Child -eq 'Frontend') {
    $env:NODE_OPTIONS = '--use-system-ca'
    Set-Location -LiteralPath $frontendRoot

    if ($Mode -eq 'Preview') {
        Write-Host 'Building the production frontend before starting preview.' -ForegroundColor Cyan
        & npm.cmd run build
        if ($LASTEXITCODE -ne 0) {
            Write-ChildFailure "Frontend build failed with code $LASTEXITCODE. Preview was not started. Fix the build and rerun the launcher."
            return
        }

        & npm.cmd run preview
    }
    else {
        & npm.cmd run dev
    }

    if ($LASTEXITCODE -ne 0) {
        Write-ChildFailure "Frontend exited with code $LASTEXITCODE. Review the output above."
    }
    return
}

try {
    foreach ($requiredPath in @(
        (Join-Path $repositoryRoot 'backend'),
        $backendProject,
        $frontendRoot,
        $packageFile,
        $globalFile
    )) {
        if (-not (Test-Path -LiteralPath $requiredPath)) {
            throw "Required repository path was not found: $requiredPath"
        }
    }

    $dotnet = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    $node = Get-Command node.exe -ErrorAction SilentlyContinue
    $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $dotnet) { throw 'dotnet.exe is unavailable. Install the repository-pinned .NET SDK, then open a new PowerShell window.' }
    if (-not $node) { throw 'node.exe is unavailable. Install the project-supported Node.js version, then open a new PowerShell window.' }
    if (-not $npm) { throw 'npm.cmd is unavailable. Install npm with Node.js, then open a new PowerShell window.' }

    $sdkSettings = Get-Content -LiteralPath $globalFile -Raw | ConvertFrom-Json
    $pinnedSdk = [version] $sdkSettings.sdk.version
    Push-Location -LiteralPath $repositoryRoot
    try {
        $resolvedSdkText = (& $dotnet.Source --version).Trim()
    }
    finally {
        Pop-Location
    }
    if ($LASTEXITCODE -ne 0) { throw 'dotnet --version failed while resolving the repository SDK.' }
    $resolvedSdk = [version] $resolvedSdkText
    $sameFeatureBand = [math]::Floor($resolvedSdk.Build / 100) -eq [math]::Floor($pinnedSdk.Build / 100)
    if ($resolvedSdk -lt $pinnedSdk -or $resolvedSdk.Major -ne $pinnedSdk.Major -or $resolvedSdk.Minor -ne $pinnedSdk.Minor -or -not $sameFeatureBand) {
        throw "The repository requires SDK $($sdkSettings.sdk.version) with rollForward '$($sdkSettings.sdk.rollForward)'; dotnet resolved $resolvedSdkText. Install a compatible SDK and retry."
    }

    $environment = [System.Environment]::GetEnvironmentVariables()
    if (-not [string]::IsNullOrWhiteSpace([string] $environment['NODE_OPTIONS'])) {
        throw 'Inherited NODE_OPTIONS is not accepted because it may contain conflicting or insecure TLS options. Clear it in this PowerShell process; the frontend child receives only --use-system-ca.'
    }
    if (-not [string]::IsNullOrWhiteSpace([string] $environment['NODE_TLS_REJECT_UNAUTHORIZED'])) {
        throw 'NODE_TLS_REJECT_UNAUTHORIZED is set. Clear it; the launcher requires normal TLS certificate validation.'
    }

    $nodeVersion = (& $node.Source --version).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'node --version failed.' }
    $npmVersion = (& $npm.Source --version).Trim()
    if ($LASTEXITCODE -ne 0) { throw 'npm --version failed.' }

    $nodeModules = Join-Path $frontendRoot 'node_modules'
    if (-not (Test-Path -LiteralPath $nodeModules -PathType Container)) {
        throw "Frontend dependencies are missing. From '$frontendRoot', run 'npm ci', then rerun this launcher. No dependencies were installed."
    }

    Push-Location -LiteralPath $frontendRoot
    try {
        & $npm.Source ls --depth=0
        if ($LASTEXITCODE -ne 0) {
            throw "Frontend dependencies are incomplete or inconsistent. From '$frontendRoot', run 'npm ci', then rerun this launcher. No dependencies were installed."
        }
    }
    finally {
        Pop-Location
    }

    $environment = [System.Environment]::GetEnvironmentVariables()
    $originConflicts = @()
    foreach ($name in $environment.Keys) {
        $normalizedName = ([string] $name).Replace('__', ':')
        if ($normalizedName -match '^DropLink:SignalR:TrustedOrigins(?::(\d+))?$') {
            $indexText = $Matches[1]
            if ([string]::IsNullOrEmpty($indexText) -or [int] $indexText -gt 1) {
                $originConflicts += [string] $name
            }
        }
    }
    if ($originConflicts.Count -gt 0) {
        throw ('Conflicting inherited trusted-origin settings were found: ' + ($originConflicts -join ', ') + '. Remove these settings from this PowerShell process; the launcher only permits the exact local origins on indices 0 and 1.')
    }

    $apiDirectory = Split-Path -Parent $backendProject
    foreach ($settingsName in @('appsettings.json', 'appsettings.Development.json')) {
        $settingsPath = Join-Path $apiDirectory $settingsName
        if (-not (Test-Path -LiteralPath $settingsPath -PathType Leaf)) { continue }

        try {
            $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
        }
        catch {
            throw "Could not safely inspect trusted-origin settings in $settingsName. Correct the JSON before startup."
        }

        $trustedOriginsProperty = $null
        if ($settings -and $settings.DropLink -and $settings.DropLink.SignalR) {
            $trustedOriginsProperty = $settings.DropLink.SignalR.PSObject.Properties['TrustedOrigins']
        }
        if ($trustedOriginsProperty) {
            $configuredOrigins = $trustedOriginsProperty.Value
            if ($configuredOrigins -is [string] -or $configuredOrigins -isnot [System.Collections.IEnumerable]) {
                throw "$settingsName has an unexpected trusted-origin shape. Remove that setting; the launcher supplies the exact local origins."
            }
            if (@($configuredOrigins).Count -gt 2) {
                throw "$settingsName contains extra trusted-origin entries. Remove them before local startup; only the exact origins at indices 0 and 1 are permitted."
            }
        }
    }

    foreach ($name in @('ASPNETCORE_URLS', 'ASPNETCORE_HTTP_PORTS', 'ASPNETCORE_HTTPS_PORTS')) {
        if (-not [string]::IsNullOrWhiteSpace([string] $environment[$name])) {
            throw "Inherited $name would conflict with the HTTPS launch profile. Remove it from this PowerShell process and retry."
        }
    }
    if (-not [string]::IsNullOrWhiteSpace([string] $environment['ASPNETCORE_ENVIRONMENT']) -and $environment['ASPNETCORE_ENVIRONMENT'] -ne 'Development') {
        throw 'Inherited ASPNETCORE_ENVIRONMENT is not Development. Remove the conflicting process setting and retry.'
    }
    Push-Location -LiteralPath $repositoryRoot
    try {
        $certificateOutput = & $dotnet.Source dev-certs https --check --trust 2>&1
        $certificateExitCode = $LASTEXITCODE
    }
    finally {
        Pop-Location
    }
    if ($certificateExitCode -ne 0) {
        $certificateOutput | ForEach-Object { Write-Host $_ }
        throw 'The trusted HTTPS development certificate is missing or untrusted. Review the guide and manually run dotnet dev-certs https --trust if appropriate; the launcher did not change certificate trust.'
    }

    $frontendPort = if ($Mode -eq 'Dev') { 5173 } else { 4173 }
    foreach ($port in @(5000, 5001, $frontendPort)) {
        if (Test-ListeningPort -Port $port) {
            throw "TCP port $port is already occupied. Stop the owning application yourself or choose another workflow; the launcher will not terminate it."
        }
    }

    Write-Host "Using .NET SDK $resolvedSdkText, Node $nodeVersion, npm $npmVersion; mode: $Mode." -ForegroundColor Cyan
    $backendProcess = Start-ChildTerminal -Role Backend -SelectedMode $Mode
    Write-Host 'Waiting up to 30 seconds for https://localhost:5001/health with normal certificate validation...'
    $backendReady = Wait-ForHttpResponse -Process $backendProcess -Uri 'https://localhost:5001/health'
    if (-not $backendReady.Ready) {
        throw "Backend readiness failed: $($backendReady.Detail) The backend terminal remains visible. Press Ctrl+C in that launcher-owned window to stop it; inspect its logs before retrying."
    }

    $frontendProcess = Start-ChildTerminal -Role Frontend -SelectedMode $Mode
    $frontendUri = if ($Mode -eq 'Dev') { 'http://127.0.0.1:5173/' } else { 'http://127.0.0.1:4173/' }
    Write-Host "Waiting up to 30 seconds for $frontendUri..."
    $frontendReady = Wait-ForHttpResponse -Process $frontendProcess -Uri $frontendUri
    if (-not $frontendReady.Ready) {
        throw "Frontend readiness failed: $($frontendReady.Detail) The launcher-owned backend and frontend terminals remain visible. Press Ctrl+C in those windows to stop them; inspect their logs before retrying."
    }

    Write-Host ''
    Write-Host 'DropLink local startup is ready.' -ForegroundColor Green
    Write-Host "Frontend: $frontendUri"
    Write-Host 'Backend health: https://localhost:5001/health'
    Write-Host 'Keep both application terminal windows open. Press Ctrl+C in each to stop the processes.'
}
catch {
    Write-Host "Startup failed: $($_.Exception.Message)" -ForegroundColor Red
    throw
}
