# DropLink --- Local Run Guide

Windows PowerShell \| Local development and production-preview testing

## Quick start with the launcher

Prerequisites are the repository-compatible .NET SDK selected by `global.json`, Node.js with npm, installed frontend dependencies, and a trusted .NET HTTPS development certificate. The launcher checks these prerequisites but does not install dependencies or change certificate trust. If frontend dependencies are missing, run `npm ci` from `frontend/` yourself, then retry.

From the repository root, start development mode (the default):

```powershell
.\scripts\Start-Local.ps1
```

The explicit equivalent is:

```powershell
.\scripts\Start-Local.ps1 -Mode Dev
```

For the production build and local PWA preview:

```powershell
.\scripts\Start-Local.ps1 -Mode Preview
```

The launcher resolves the repository root from its own location, so it can also be invoked by full path from another working directory. It opens visible backend and frontend PowerShell windows, waits for the backend health endpoint and selected frontend URL, then prints the ready URLs. Keep both windows open. Press Ctrl+C in each application window to stop its launcher-started process. If startup partially fails, the visible child windows remain open for diagnosis; stop only those windows with Ctrl+C.

- Dev frontend: `http://127.0.0.1:5173`
- Preview frontend: `http://127.0.0.1:4173`
- Backend HTTPS: `https://localhost:5001`
- Backend HTTP: `http://localhost:5000`
- Backend health: `https://localhost:5001/health`

The launcher checks the selected frontend port and both backend ports before startup with a short loopback bind probe. If a port is occupied, it stops with the port number; inspect it with `Get-NetTCPConnection -LocalPort <port> -State Listen`. Close the owning application yourself. The launcher never kills a process.

The launcher sets the two exact local SignalR origins and `ASPNETCORE_ENVIRONMENT=Development` only in its backend child window. It sets `NODE_OPTIONS=--use-system-ca` only in the frontend child. It stops if inherited origin indices above 1, conflicting URL settings, `NODE_OPTIONS`, or `NODE_TLS_REJECT_UNAUTHORIZED` are present. Remove a conflicting process-level setting from the current PowerShell window and retry. These values are not written to machine-wide settings.

Preview mode runs `npm run build` before `npm run preview`. If the build fails, preview is not started. A failed readiness check is bounded to 30 seconds and leaves the application terminal visible so its logs can be reviewed.

## Manual startup fallback

The following two-terminal procedure remains available if the launcher cannot run in the current PowerShell environment.

For this fallback, open each PowerShell terminal at the root of your DropLink checkout unless a command explicitly moves into `frontend`.

## 1. One-time certificate setup

```powershell
dotnet dev-certs https --check --trust
```

This check does not modify trust. If the certificate is missing or untrusted, the launcher stops. After reviewing the local development setup, you may manually run `dotnet dev-certs https --trust` and accept the Windows prompt. The launcher never creates or trusts certificates automatically.

## 2. Backend --- Terminal 1

Use this for both development and production-preview testing.

```powershell
$env:DropLink__SignalR__TrustedOrigins__0 = 'http://127.0.0.1:5173'
$env:DropLink__SignalR__TrustedOrigins__1 = 'http://127.0.0.1:4173'
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

Keep this terminal running. Backend: https://localhost:5001. Health: https://localhost:5001/health.

## 3. Frontend --- Terminal 2 (development)

```powershell
Set-Location -LiteralPath .\frontend
$env:NODE_OPTIONS = '--use-system-ca'
npm run dev
```

Open http://127.0.0.1:5173. Use this mode for everyday development and hot reload.

## 4. Frontend --- Terminal 2 (production preview)

Stop the development server with Ctrl+C first. Keep the backend running.

```powershell
Set-Location -LiteralPath .\frontend
$env:NODE_OPTIONS = '--use-system-ca'
npm run build
npm run preview
```

Open http://127.0.0.1:4173. Use this mode for final acceptance and PWA testing. This is a local preview, not a production hosting server.

## 5. Troubleshooting HTTPS proxy errors

If Vite reports `self-signed certificate`, stop the frontend, check certificate trust as described above, and run this with the backend running:

```powershell
node --use-system-ca -e "fetch('https://localhost:5001/health').then(async r => console.log(r.status, await r.text())).catch(console.error)"
```

Expected output: `200 Healthy`.

Restart the frontend using the commands above. Alternatively, launch Vite directly:

```powershell
# Development
node --use-system-ca ./node_modules/vite/bin/vite.js
# Production preview (build first)
node --use-system-ca ./node_modules/vite/bin/vite.js preview
```

Do not disable TLS verification, set `NODE_TLS_REJECT_UNAUTHORIZED=0`, or change Vite's proxy to `secure: false`. The launcher uses normal certificate validation: Node receives `--use-system-ca`, while Vite's HTTPS and WebSocket proxies retain `secure: true`.

## 6. Why the additional commands?

---

  Setting                                       Purpose

---

  `--project`                                   Locates the nested backend project.

  `--launch-profile https`                      Selects the HTTPS launch profile.

  `TrustedOrigins__0` and `TrustedOrigins__1`   Allow the exact local Vite origins for SignalR.

`NODE_OPTIONS=--use-system-ca`                Allows Node.js to trust the Windows certificate store.
----------------------------------------------------------------------

PowerShell environment variables apply to the current terminal and its child processes. Set them again in a new terminal. These are local development settings, not production configuration.

## 7. Stop and restart

Press Ctrl+C in each running server terminal. To restart, repeat section 2 and either section 3 or 4. Rebuild before previewing new frontend changes.

For dependency verification, run `npm audit --audit-level=low` from the frontend directory. Do not run `npm audit fix` automatically.

## Launcher troubleshooting

- **Missing frontend dependencies:** from `frontend/`, run `npm ci` manually. The launcher does not install packages.
- **Missing or untrusted HTTPS certificate:** run `dotnet dev-certs https --check --trust`. If you decide to trust the local development certificate, run `dotnet dev-certs https --trust` manually and accept the Windows prompt. This changes the current user certificate trust only after your approval.
- **Backend readiness timeout:** inspect the backend child window first. Confirm the HTTPS profile started on ports 5000 and 5001, then check `https://localhost:5001/health` in a browser. If the certificate check fails, resolve it without disabling validation. Stop the launcher-started backend with Ctrl+C before retrying.
- **Vite does not start or preview returns no response:** inspect the frontend child window for npm, Node, build, or port errors. For Preview, fix a failed `npm run build` before retrying; preview is not started after a failed build. Confirm the selected port (5173 for Dev or 4173 for Preview) is free.
- **Conflicting inherited environment:** the launcher refuses extra trusted-origin indices, URL overrides, preexisting `NODE_OPTIONS`, or `NODE_TLS_REJECT_UNAUTHORIZED`. Remove only the relevant process setting from the current PowerShell window and retry. For example, `Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue` changes only that window and its future children.
- **Occupied port:** inspect the listener with `Get-NetTCPConnection -LocalPort <port> -State Listen`. Stop the application only if you recognize and own it. The launcher never terminates processes.

The launcher uses the existing Vite HTTPS and WebSocket proxy with `secure: true`. Node is given `--use-system-ca` only so it can validate the local development certificate through the Windows certificate store. Neither setting disables TLS validation.

## Published production artifact and local security checks

From the repository root, publish and validate the Windows artifact:

```powershell
.\scripts\Publish-Production.ps1
.\scripts\Validate-PublishedArtifact.ps1 -ArtifactPath ".\artifacts\publish\DropLink"
.\scripts\Validate-PublishedArtifact.ps1 -ArtifactPath ".\artifacts\publish\DropLink" -RunNegativeTests
```

Artifact paths may be relative to the current PowerShell FileSystem location or absolute. The validator resolves the supplied path using the PowerShell provider, so a relative path remains correct even if the .NET process current directory differs. It rejects non-FileSystem paths and keeps literal-path and reparse-point checks. Negative tests use disposable copies.

Start the published application with its existing trusted localhost certificate:

```powershell
.\scripts\Start-Published.ps1
```

The launcher checks port 5443, opens a visible child terminal, reports its PID after readiness, and runs Production with the localhost host and SignalR origin. Verify the endpoint from a second terminal:

```powershell
(Invoke-WebRequest 'https://localhost:5443/health' -UseBasicParsing).StatusCode
(Invoke-WebRequest 'https://localhost:5443/' -UseBasicParsing).StatusCode
```

For local CSP report-only acceptance, set the temporary values in the same PowerShell window before starting the launcher:

```powershell
$env:DropLink__SecurityHeaders__CspReportOnly__Enabled = 'true'
$env:DropLink__SecurityHeaders__CspReportOnly__WebSocketOrigin = 'https://localhost:5443'
.\scripts\Start-Published.ps1
```

Inspect the response header, then stop the app with Ctrl+C in its visible child terminal and clear only these current-window values:

```powershell
$response = Invoke-WebRequest 'https://localhost:5443/' -UseBasicParsing
$response.Headers['Content-Security-Policy-Report-Only']
Remove-Item Env:DropLink__SecurityHeaders__CspReportOnly__Enabled -ErrorAction SilentlyContinue
Remove-Item Env:DropLink__SecurityHeaders__CspReportOnly__WebSocketOrigin -ErrorAction SilentlyContinue
```

The header is report-only and does not block resources. The launcher refuses an occupied port; identify and stop only a process you recognize and own. Ctrl+C in the visible child terminal stops the launcher-owned application. No automatic orphan cleanup is promised for every possible parent failure. Do not bypass certificate validation or terminate unrelated processes. These localhost checks do not establish Render ingress behavior or public HTTPS/WSS.
