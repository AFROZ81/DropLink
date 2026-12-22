# DropLink --- Local Run Guide

Windows PowerShell \| Local development and production-preview testing

## 1. One-time certificate setup

```powershell
dotnet dev-certs https --check --trust
```

If not trusted, run `dotnet dev-certs https --trust` and accept the Windows prompt.

## 2. Backend --- Terminal 1

Use this for both development and production-preview testing.

```powershell
cd D:\Afroz\Projects\Personal\DropLink
$env:DropLink__SignalR__TrustedOrigins__0 = 'http://127.0.0.1:5173'
$env:DropLink__SignalR__TrustedOrigins__1 = 'http://127.0.0.1:4173'
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

Keep this terminal running. Backend: https://localhost:5001. Health: https://localhost:5001/health.

## 3. Frontend --- Terminal 2 (development)

```powershell
cd D:\Afroz\Projects\Personal\DropLink\frontend
$env:NODE_OPTIONS = '--use-system-ca'
npm run dev
```

Open http://127.0.0.1:5173. Use this mode for everyday development and hot reload.

## 4. Frontend --- Terminal 2 (production preview)

Stop the development server with Ctrl+C first. Keep the backend running.

```powershell
cd D:\Afroz\Projects\Personal\DropLink\frontend
$env:NODE_OPTIONS = '--use-system-ca'
npm run build
npm run preview
```

Open http://127.0.0.1:4173. Use this mode for final acceptance and PWA testing. This is a local preview, not a production hosting server.

## 5. Troubleshooting HTTPS proxy errors

If Vite reports `self-signed certificate`, stop the frontend, check certificate trust as described in section 1, and run this with the backend running:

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

Do not disable TLS verification, set `NODE_TLS_REJECT_UNAUTHORIZED=0`, or change Vite's proxy to `secure: false`.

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
