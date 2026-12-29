<div align="center">

# DropLink

### Connect. Share. Done.

Browser-based cross-device file, text and link sharing.

![.NET 10 — API implemented](https://img.shields.io/badge/.NET%2010-REST%20API-512BD4?style=flat-square)
![React — pairing interface implemented](https://img.shields.io/badge/React-pairing%20interface-149ECA?style=flat-square)
![TypeScript — typed session client](https://img.shields.io/badge/TypeScript-typed%20session%20client-3178C6?style=flat-square)
![SignalR — authenticated frontend client](https://img.shields.io/badge/SignalR-authenticated%20client-6B3FA0?style=flat-square)
![WebRTC — browser peer connection](https://img.shields.io/badge/WebRTC-peer%20connection%20active-333333?style=flat-square)
![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

**Active development** · Session, WebRTC, and file/text/link sharing are implemented · Phase 8 content transfer accepted, including I.8 production-build browser acceptance (13/13)

</div>

## Project overview

DropLink is planned as a lightweight way to share files, text, and links between browsers on different devices. A temporary session and pairing code help participants find each other; people remain in control of joining and accepting content. No mandatory registration is planned.

## Current development status

**Active development:** product planning and architecture are complete. The React and TypeScript frontend provides session creation and joining, creator approval and rejection, joiner withdrawal, live lifecycle updates, typed REST integration, in-memory credential handling, sanitized errors, and an application error boundary. After approval, it owns a generation-scoped browser peer connection, negotiates one SDP offer/answer, exchanges bounded ICE candidates, observes the expected reliable ordered DataChannel, and reports local readiness through the API. Backend Connected requires reports from both distinct authorized participants. File, text, and link transfer are implemented. Phase 10 delivers the responsive themed interface and a native installable PWA shell with bounded static caching. Offline mode provides only a static navigation fallback; session coordination still needs backend connectivity, and active peer availability is separate. Developer-reported K.8.1 and K.9.2 browser checks are recorded in the UI architecture document. Production deployment, broad browser compatibility and physical-device/cross-network behavior remain unverified.

The developer-confirmed I.5.4 browser checks reported smooth progress in both contexts, accurate byte and percentage values, finalization before received content appeared, prior received files remaining available, successful zero-byte transfer, and consecutive 10 MiB and 100 MiB transfers. A 2–3 second finalization period was accepted. These are reported results for the tested same-computer setup, not physical-device, cross-network, broad compatibility, or performance guarantees.

Text and links are limited to 10,000 UTF-16 code units and 30,000 UTF-8 bytes; malformed Unicode is rejected. Links accept absolute HTTP/HTTPS URLs under focused syntax checks, are never fetched or auto-opened, and are displayed as inert text. Text and links are retained in bounded tab memory and copied only after an explicit user action. The developer confirmed all 21 I.6 browser acceptance checks, including Unicode and whitespace preservation, inert rendering, bidirectional sharing, copy behavior, retention, reload cleanup and mixed consecutive transfers. See [12-Transfer-Architecture.md](docs/12-Transfer-Architecture.md) for details. Physical-device and cross-network transfer behavior remain unverified.

H.8 and H.8.1 manual browser acceptance is user-confirmed for two browser contexts on the same computer. Both participants observed connected peer and ICE states, stable signaling, successful host candidate pairs, connected DTLS, and open `droplink-content-v1` DataChannels; the backend reached authoritative Connected. Reload returned to Create/Join without restoring the prior session. Creator and joiner each ended an established session successfully, with remote termination observed; a fresh session also connected. The user confirmed no participant credentials were present in localStorage or sessionStorage. These results are specific to the tested same-computer setup and do not establish physical-device or cross-network connectivity.

The developer confirmed I.7 browser acceptance (15/15 checks), covering cancellation before acceptance, during transmission by either participant and near finalization, duplicate prevention, bilateral reconciliation, incomplete-content cleanup, retention of previous content, subsequent transfers, text/link cancellation, tab closure and reload, backend unavailability, simulated connectivity loss and fresh sessions after restoration.

Historical Phase 7 closure verification passed with warning-free Debug and Release backend builds, 126 passing backend tests per configuration, 252 passing frontend tests across 19 files, successful typecheck, lint and production build, and clean dependency audits. I.6 recorded 383 passing frontend tests and 165 previously verified backend tests. I.7 recorded 390 passing frontend tests across 34 files, including a focused run of 41 coordinator and panel tests, with the historical backend count unchanged.

**I.8 final automated verification:** Debug and Release backend builds each succeeded with zero warnings and errors. Both unit and integration test projects passed in each configuration, totaling 165 passed, zero failed and zero skipped per run. Frontend typecheck, lint, 390 tests across 34 files, and the production build passed. The combined unique test count is 555. NuGet and npm dependency audits both reported zero vulnerabilities after network-enabled retries. These automated checks are distinct from the developer-confirmed browser acceptance below.

**I.8 production-build browser acceptance:** The developer confirmed all 13 acceptance checks passed: fresh anonymous session creation and pairing; explicit creator approval; actual WebRTC and DataChannel readiness; bidirectional file sharing and downloading; bidirectional text and link sharing with exact content preservation; explicit clipboard copying and inert link rendering; receiver rejection without content delivery; cancellation followed by a successful subsequent transfer; preservation of multiple retained items after session closure; fresh session establishment; keyboard navigation and visible focus; responsive layouts at 320px, 375px, 768px and 1440px; and no participant credentials persisted in `localStorage` or `sessionStorage`. Together with the previously confirmed I.6 (21/21) and I.7 (15/15) browser acceptance, Phase 8 — Content Transfer is accepted. This does not establish production-host, physical-device, or cross-network behavior.

**J.2 browser capability preflight:** The frontend uses shared browser capability detection to check for `RTCPeerConnection` before session creation or joining. When unavailable, those actions are blocked with guidance; existing runtime failure handling remains in place. The developer confirmed all 8 J.2 browser checks passed, including no create/join request from blocked actions and restored operation after removing the temporary capability override. Previously executed J.2 verification reported 397 frontend tests across 35 files, with typecheck, lint, production build, and npm audit passing; npm reported zero vulnerabilities. The historical backend baseline was 165 passing tests (562 combined unique tests). These are accepted prior results, not a new verification run.

**J.3 feedback verification:** The focused transfer-panel suites passed 20 tests across two files. The full frontend run passed 400 tests across 35 files; typecheck, lint, and production build passed, and `npm audit --audit-level=low` reported zero vulnerabilities. The historical backend result remains 165 passing tests and was not rerun for this frontend-only task; combined with the current frontend count, the unique-test baseline is 565. These automated checks do not replace manual browser acceptance.

**J.5 final verification and Phase 9 status:** J.1 through J.4 are accepted. The developer confirmed 8/8 J.2, 10/10 J.3, and 15/15 J.4 browser checks (33/33 combined checklist items); J.4 used the local Release backend and Vite production preview. J.5 Debug and Release backend builds passed with zero warnings and errors. Both backend solution test runs passed 165 tests with zero failures and skips; both unit and integration test assemblies passed in each run. Frontend typecheck and lint passed, all 400 tests across 35 files passed, and the production build succeeded. NuGet direct/transitive and npm audits reported no vulnerable packages. `git diff --check` and untracked-text whitespace checks passed; the final pending-path review found only authorized J.2/J.3 and J.5 closure-documentation work. The unique automated test count remains 565 (165 backend plus 400 frontend; repeated configurations and focused subsets are not added). **Phase 9 implementation, acceptance and automated verification complete; awaiting developer-approved Git closure.** This is local acceptance, not production-host, physical-device, or cross-network verification.

H.7's same-participant connectivity reporting and bounded expiry cleanup remain part of the lifecycle. Its provisional fixed 10-second post-establishment grace and close-on-expiry behavior are historical and were superseded by D.5's backend-authoritative recovery. The previously pushed recovery revision is deployed to the existing Render service; the current uncommitted D.10.5 foreground-resume correction has not been deployed. It adds one backend-gated recovery attempt on a genuine background-to-foreground return, subject to current ownership, cooldown, cycle limits and deadlines. It does not guarantee physical-device recovery: Android browser suspension and host-only ICE across NATs/firewalls remain unverified and best effort.

## The problem

Moving a file or a short piece of text between devices can require accounts, setup, or a cloud service that retains a copy. DropLink's goal is to make occasional sharing straightforward while keeping sessions temporary and sending content directly between browsers when network conditions allow.

## Planned MVP

The MVP includes implemented session coordination and content-sharing capabilities:

- Temporary sessions discovered with a pairing code, including creator approval, rejection, and joiner withdrawal (implemented and covered by user-confirmed manual browser acceptance).
- Explicit receiver consent before content is sent (implemented).
- File, text, and link sharing with transfer progress and cancellation (implemented; I.5 and I.6 same-computer browser acceptance is user-confirmed).
- Peer-to-peer content transfer over the existing reliable ordered DataChannel (implemented; connectivity remains best effort).
- Session expiration and backend resource cleanup (implemented); the developer confirmed the requested responsive viewport and keyboard checks.
- A complete sharing experience without mandatory registration (planned beyond the implemented pairing interface).

The documented initial limits include two occupied participant slots, one transfer per session, and a maximum file size of 100 MiB inclusive. Text limits and other lifecycle behavior are specified in the requirements documents. Automatic transfer resume, permanent transfer history, and cloud content storage are outside the MVP scope.

## Planned technology

Badges identify the current frontend/backend implementation or planned technology. They do not certify production readiness or browser compatibility.

- **Backend:** ASP.NET Core Web API on .NET 10, organized as a single-instance modular monolith.
- **Frontend:** React, TypeScript, and Vite, with Tailwind CSS.
- **Coordination:** The backend implements authenticated session and transfer REST operations, SignalR ticket authentication, lifecycle and transfer notifications, bounded SDP/ICE signaling, transfer timeout cleanup, and caller-scoped REST reconciliation. Transfer notifications are best-effort; REST remains authoritative.
- **Content transfer:** Backend admission and receiver consent are metadata-only. UTF-8 text and links and file bytes use the existing versioned binary DataChannel framing, readiness gate, receiver validation, progress reconciliation, and completion flow. I.6 adds bounded in-memory retention and explicit clipboard actions for text and links; all 21 I.6 browser acceptance checks were confirmed by the developer. No content is sent before consent and matching receiver readiness.
- **Cancellation:** The client stops applicable local work immediately, attempts the existing DataChannel cancel control on a best-effort basis, and serializes the authorized REST cancellation with any in-flight mutation. REST snapshots remain authoritative. If completion or another terminal transition wins, the client preserves that result. Peer notification cannot recall bytes already sent or guarantee remote delivery. I.7 frontend verification passed typecheck, lint, 390 tests across 34 files, production build, and npm audit with zero vulnerabilities. The developer subsequently confirmed all 15 I.7 browser checks.
- **Backend state:** Temporary, bounded in-memory state; no required database or permanent server-side content storage.

The current browser configuration uses host-only ICE. Direct WebRTC connectivity is best effort and may fail behind NATs, firewalls, mDNS restrictions, or across networks. A paid TURN relay is not required by the design; no STUN or TURN provider is configured. Physical-device, cross-network and production-host behavior remain unverified. The interruption grace period remains provisional, and browser-memory limits are application estimates rather than guarantees.

## System architecture

The system uses HTTP and SignalR as the **control plane** for authorized coordination, initial SDP/ICE signaling, and best-effort transfer lifecycle notifications. After approval, browsers establish one WebRTC peer connection and an expected reliable, ordered DataChannel. The frontend reports local readiness; the backend reaches authoritative Connected only after distinct reports from both authorized participants. REST transfer endpoints coordinate metadata-only admission, consent, progress, outcomes and cancellation, while REST snapshots remain authoritative after missed notices. File, text and link payloads travel peer-to-peer in binary frames; the backend does not inspect or carry content. See [Transfer Architecture](docs/12-Transfer-Architecture.md) for validation, retention and clipboard rules.

```mermaid
flowchart LR
    subgraph Browsers[Participant browsers]
        S[Sender browser]
        R[Receiver browser]
    end

    subgraph Backend[ASP.NET Core backend]
        API[HTTP API]
        HUB[SignalR coordination and signaling]
        STATE[(Temporary in-memory state)]
        API <--> STATE
        HUB <--> STATE
    end

    S <-->|Control plane: HTTP| API
    R <-->|Control plane: HTTP| API
    S <-->|Control plane: SignalR| HUB
    R <-->|Control plane: SignalR| HUB
    S <-->|WebRTC peer connection and DataChannel readiness| R
```

*Browser peer-connection and DataChannel readiness were verified by the user in two same-computer browser contexts. Physical-device and cross-network connectivity remain unverified.*

## Security and privacy design

Implemented security boundaries include session-bound backend authorization, one-use SignalR tickets, exact participant connection binding, authorized SDP/ICE signaling, browser peer-generation ownership, bounded candidate buffers and operation deadlines, and fail-closed lifecycle cleanup. Backend transfer admission, receiver consent, lifecycle controls, bounded progress reporting, and cleanup are implemented. The frontend validates text and HTTP/HTTPS link content, transmits it as UTF-8 binary DataChannel payload, validates received content, renders it as inert plain text, and retains content in bounded tab memory. The developer confirmed all 21 I.6 text/link browser acceptance checks; this is not a production security certification. The backend does not receive content. No malware scanning, malware-free content, guaranteed connectivity, or endpoint-compromise protection is claimed.

Remaining design intentions are not implemented or verified controls. DropLink does not claim malware scanning, malware-free content, guaranteed peer connectivity, or protection from compromised devices, browsers, or backend systems.

## Current repository structure

This is the current repository layout. The frontend implements pairing, lifecycle coordination, browser peer-connection setup, and file/text/link sharing. I.6 same-computer text/link browser acceptance is user-confirmed; physical-device and cross-network behavior remain unverified.

Session implementation files are organized by layer: `backend/src/DropLink.Core/Sessions/` contains the domain and contracts; `backend/src/DropLink.Infrastructure/Sessions/` contains the in-memory manager and cryptographic implementations; `backend/src/DropLink.Api/Sessions/` contains HTTP controllers, DTOs, authentication, security and cleanup; and `backend/src/DropLink.Api/RealTime/` contains ticket authentication, the SignalR hub, connection registry, notifications, and signaling relay. Backend unit and integration tests cover the session lifecycle, HTTP, WebSocket, authorization, security, and hosting behavior.

```text
DropLink/
|-- AGENTS.md
|-- README.md
|-- LICENSE
|-- backend/
|   |-- DropLink.slnx
|   |-- src/
|   |   |-- DropLink.Api/
|   |   |   |-- Program.cs
|   |   |   |-- Sessions/ (HTTP API, authentication, security, cleanup)
|   |   |   `-- RealTime/ (SignalR hub, tickets, notifications, signaling)
|   |   |-- DropLink.Core/Sessions/ (session domain and contracts)
|   |   `-- DropLink.Infrastructure/Sessions/ (in-memory and cryptographic services)
|   |-- tests/
|       |-- DropLink.UnitTests/
|       `-- DropLink.IntegrationTests/ (API, security and hosting tests)
|-- docs/
|   |-- 01-Project-Overview.md through 07-System-Architecture.md
|   |-- 08-REST-API.md
|   |-- 09-SignalR-and-WebRTC-Signaling.md
|   |-- 10-Frontend-Architecture.md
|   `-- 11-WebRTC-Architecture.md
`-- frontend/
    |-- package.json and package-lock.json
    |-- vite.config.ts (secure /health, /api, and /hubs/session proxies)
    `-- src/ (session and backend-health features)
```

The frontend keeps typed HTTP contracts, temporary credentials, reducer/context state, SignalR lifecycle handling, and pairing views in separate feature modules. See [10-Frontend-Architecture.md](docs/10-Frontend-Architecture.md) for the architecture and security boundaries.

Foundational frontend files (the current session feature modules are summarized above and detailed in the architecture document):

```text
frontend/
├── package.json
├── package-lock.json
├── index.html
├── vite.config.ts
├── eslint.config.js
├── tsconfig.json
├── tsconfig.app.json
├── tsconfig.node.json
└── src/
    ├── App.tsx
    ├── App.test.tsx
    ├── main.tsx
    ├── index.css
    ├── vite-env.d.ts
    ├── features/
    │   └── backendHealth/
    │       ├── healthCheck.ts
    │       ├── healthCheck.test.ts
    │       ├── BackendHealthStatus.tsx
    │       └── BackendHealthStatus.test.tsx
    └── test/
        └── setup.ts
```

## Project documentation

- [Project Overview](docs/01-Project-Overview.md)
- [Product Requirements Document](docs/02-PRD.md)
- [Functional Requirements](docs/03-Functional-Requirements.md)
- [Non-Functional Requirements](docs/04-Non-Functional-Requirements.md)
- [Use Cases](docs/05-Use-Cases.md)
- [Security and Threat Model](docs/06-Security-and-Threat-Model.md)
- [System Design &amp; Architecture](docs/07-System-Architecture.md)
- [REST API](docs/08-REST-API.md)
- [SignalR and WebRTC Signaling](docs/09-SignalR-and-WebRTC-Signaling.md)
- [Frontend Architecture](docs/10-Frontend-Architecture.md)
- [WebRTC Architecture](docs/11-WebRTC-Architecture.md)
- [Transfer Architecture](docs/12-Transfer-Architecture.md)

## Development roadmap

1. Product requirements and architecture planning — completed.
2. Repository and backend scaffolding — completed.
3. Implement and verify the MVP in approved, reviewable stages.
4. Evaluate deployment options and browser/network behavior without requiring paid services.

Milestones describe intended work and do not imply that application features or tests are complete.

## Getting started

The backend has been built and tested with the .NET 10 SDK. The following commands reproduce restore, Debug and Release builds, and solution test runs.

### Prerequisites

- .NET SDK **10.0.405**, selected by the root `global.json`.
- A trusted ASP.NET Core development HTTPS certificate for local HTTPS. If your development environment does not have one, run `dotnet dev-certs https --trust` in your normal developer terminal.

### Restore, build, and test

Run these commands from the repository root:

```powershell
dotnet --version
dotnet restore backend/DropLink.slnx
dotnet build backend/DropLink.slnx --configuration Debug --no-restore
dotnet build backend/DropLink.slnx --configuration Release --no-restore
```

The test projects use xUnit v3 with Microsoft.Testing.Platform, selected in `global.json`. Run solution-level tests after building both configurations:

```powershell
dotnet test --solution backend/DropLink.slnx --configuration Debug --no-build --no-restore
dotnet test --solution backend/DropLink.slnx --configuration Release --no-build --no-restore
```

Session configuration keeps the five-minute pairing-code, 60-second approval, and 30-second initial connection deadlines. Once connected, there is no ordinary inactivity or absolute session expiry: the backend reclaims a session after neither approved participant has a current authenticated SignalR registration for 24 continuous hours. A current registration resets that clock, and an active nonterminal transfer temporarily suppresses reclamation under its own bounded deadlines. Presence is in memory and does not infer WebRTC state. The periodic cleanup interval defaults to 30 seconds. Capacity remains provisionally 1,000 sessions (configurable to 10,000), with 10 default code-generation attempts (maximum 20). These capacity values are not measured production targets; reassess them with load testing. Sessions remain in memory and are lost when the backend process restarts.

Run the full Debug and Release solution test suites after building both configurations. The integration tests use an in-memory ASP.NET Core host; their HTTPS request URI does not test real TLS. Production HSTS behavior is covered by an HTTPS TestServer response, but this does not verify a deployed TLS termination setup.

### Run the API

```powershell
$env:DropLink__SignalR__TrustedOrigins__0 = 'http://127.0.0.1:5173'
$env:DropLink__SignalR__TrustedOrigins__1 = 'http://127.0.0.1:4173'
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

The local profile listens on `https://localhost:5001` and `http://localhost:5000`; HTTP redirects to HTTPS. Check the health endpoint at <https://localhost:5001/health>. It is intended to return HTTP 200 with `Healthy`. Real HTTPS requires a trusted development certificate.

The REST session lifecycle API, frontend pairing interface, and authenticated frontend SignalR lifecycle client are implemented. Peer-to-peer sharing is not. Local development and testing remain the zero-additional-cost fallback; public hosting options remain subject to verification.

### Run the frontend and backend together

Prerequisites: Node.js **26.15.0**, npm **11.21.3**, and a trusted ASP.NET Core development HTTPS certificate. Start the backend in one PowerShell terminal from the repository root:

```powershell
$env:DropLink__SignalR__TrustedOrigins__0 = 'http://127.0.0.1:5173'
$env:DropLink__SignalR__TrustedOrigins__1 = 'http://127.0.0.1:4173'
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

In a second terminal, start Vite from the frontend directory:

```powershell
cd frontend
node --use-system-ca ./node_modules/vite/bin/vite.js
```

The frontend is at `http://127.0.0.1:5173/`. Same-origin `/health`, `/api`, and `/hubs/session` requests are proxied by Vite to `https://localhost:5001`; TLS certificate verification remains enabled (`secure: true`) and the browser's original Origin is forwarded for backend validation. The two localhost origins are development-only and are not trusted in production. Session REST routes can be reached through `http://127.0.0.1:5173/api/...` without adding browser CORS configuration.

In this Windows development environment, the ASP.NET Core HTTPS certificate is trusted by Windows, but the default Node.js trust store may not include it (`DEPTH_ZERO_SELF_SIGNED_CERT`). `--use-system-ca` lets Node use the system certificate store while keeping certificate verification enabled. Use these commands rather than disabling TLS verification or setting `NODE_TLS_REJECT_UNAUTHORIZED=0`.

Manually verify the backend response with `curl.exe -i https://localhost:5001/health`. The frontend health panel performs a manual check and expects HTTP 200, `text/plain`, and body `Healthy`. This is a basic API liveness response, not a comprehensive infrastructure readiness check. Frontend unit and component tests use mocked network responses and do not require the backend:

Run these commands from the `frontend` directory:

```powershell
npm run typecheck
npm run lint
npm test
npm run build
```

To preview the production build locally with the same HTTPS trust settings, run from `frontend`:

```powershell
npm run build
node --use-system-ca ./node_modules/vite/bin/vite.js preview --host 127.0.0.1 --port 4173 --strictPort
```

The preview server also proxies /health, /api, and /hubs/session to the local HTTPS API. This local preview is not a production hosting solution. Production hosting must route same-origin API requests and WebSocket upgrades to the backend or use a separately approved cross-origin design. The user confirmed H.8 and H.8.1 browser acceptance in two browser contexts on one computer, including peer/ICE/DTLS connectivity, stable signaling, open DataChannels, authoritative Connected state, reload cleanup, and successful creator- and joiner-initiated termination with remote observation. I.5.4 file-transfer acceptance, all 21 I.6 text/link checks, all 15 I.7 resilience checks, and all 13 I.8 production-build browser checks are developer-confirmed. Phase 8 — Content Transfer is accepted. Physical-device connectivity, cross-network behavior, broader browser compatibility, assistive-technology behavior, and production deployment remain unverified. Host-only ICE remains configured. The interruption grace remains a provisional 10 seconds.

## Engineering methodology

DropLink uses a controlled AI-assisted workflow:

**Learn → Design → Analyze → Approve → Implement → Verify → Review → Commit**

AI may assist with analysis and implementation; engineering decisions and verification remain under human ownership. Work is analyzed before implementation, limited to an explicitly approved scope, and reviewed before any separately authorized Git operation. See [AGENTS.md](AGENTS.md) for the working instructions.

## Known limitations

- The user confirmed H.8/H.8.1 same-computer, two-context browser acceptance, including WebRTC readiness and explicit session termination by both roles. Physical-device connectivity, cross-network behavior, broader browser compatibility, assistive-technology behavior, and production deployment remain unverified.
- REST authentication, authorization, rate limiting, request limits, and HTTP security controls are implemented and covered by backend tests. They have not undergone an independent penetration test or production deployment review.
- Session state and rate limits are in memory on one backend instance. Restart clears active sessions and rate-limit quotas; instances do not share state.
- Hashed rate-limit bucket collisions may cause unrelated IPs or participants to share a quota. Forwarded headers are intentionally ignored; reverse-proxy IP configuration needs deployment-specific review.
- Backend SignalR ticket authentication, lifecycle notifications, and bounded SDP/ICE signaling are implemented, along with frontend peer-connection and DataChannel readiness. File, text and link sharing have user-confirmed same-computer browser acceptance. Participant reports alone do not prove connectivity in other environments.
- Host-only ICE is configured. Direct WebRTC connectivity depends on browser and network conditions; physical-device and cross-network connectivity remain unverified. No paid TURN relay is planned.
- Broader browser compatibility, performance, assistive-technology behavior, and production deployment remain unverified.
- Received content is bounded by application quotas and estimated memory use. Actual browser memory consumption has not been independently measured. The backend relies on authenticated participant reports and cannot independently inspect or verify peer-transmitted content. No application-level file hashing or malware scanning is implemented.
- Peer cancellation is best effort. Automatic transfer resumption, mutation or transfer retries, reconnection, renegotiation and ICE restart remain outside the implemented scope.
- Candidate timeout values and experimental transfer parameters remain subject to detailed design and testing.
- Session state is in memory; a backend restart invalidates active sessions under the fail-closed approach.

## License

DropLink is licensed under the [MIT License](LICENSE). See the license text for its terms.

## Phase 10 — UI and PWA

Phase 10 delivers the responsive Daylight/Midnight/System interface, SVG-first DropLink branding, pairing and transfer presentation, recovery guidance, and a native installable PWA shell. Its service worker caches a versioned allowlist of static application assets only. Offline navigation can show a static fallback; session coordination still requires backend connectivity, and offline mode does not promise peer availability or transfer resumption. Developer-reported K.8.1 and K.9.2 browser acceptance passed 29 and 20 checks respectively; these reports are not agent-executed tests. Automated frontend verification passed typecheck, lint, 457 tests and production build. The developer reported npm audit with zero vulnerabilities and a NuGet vulnerability audit with no vulnerable packages across all five backend projects. Remaining work includes the 503.63 kB minified JavaScript warning, formal accessibility/assistive-technology verification, physical cross-device and cross-network testing, and production HTTPS/service-worker validation. Droppy integration remains deferred.

## Phase 11 — QR pairing and sequential file sharing

Phase 11 adds local SVG QR pairing through `qrcode.react@4.2.0`, strict fragment-based six-digit code prefill with explicit Join, native multi-file selection and drag-and-drop, and a sequential file queue. The queue admits at most five files, 250 MiB total and 100 MiB per file (including zero-byte files); each file still requires separate receiver consent. The next file starts only after authoritative successful completion, while unsuccessful or uncertain outcomes pause or block advancement. Probable duplicates are detected in tab memory using the exact raw filename, size and last-modified metadata tuple. That match is not proof of identical contents. Visible duplicate feedback is available through both picker and drop paths. Device naming remains deferred. Developer-reported manual browser acceptance for L.3.4, L.3.5.3 and L.3.5.3.2 passed; this report is not an independently executed browser test. The L.5.1 automated verification passed typecheck, lint, 539 frontend tests across 48 files, build, and both Debug and Release backend test runs (165 tests each; 165 unique backend tests). The production build emitted a 555.14 kB minified JavaScript chunk warning. The developer reported npm audit with zero vulnerabilities; the audit could not independently reach the npm registry in the current environment. NuGet vulnerability listing was likewise blocked by sandbox network access. Physical-device QR scanning, cross-network connectivity and production deployment remain unverified.

## Phase 12 — Security and testing readiness

Phase 12 adds regression coverage and targeted hardening for authorization, logging, signaling and transfer boundaries, resource handling, browser startup and accessibility, plus static PWA cache-miss and offline navigation recovery. M.8.3 local verification on 2026-12-22 passed: 173 backend tests in both Debug and Release, frontend typecheck and lint, and 586 frontend tests across 49 files (759 unique tests; the 18 service-worker tests are included). Debug and Release builds and production asset inspection also passed. The developer separately reported fresh NuGet and npm audits completed in the normal PowerShell environment with exit code 0 and zero reported vulnerabilities; Codex audit attempts were blocked by sandbox registry restrictions, so those audit outputs are developer-reported. M.7.3.3 browser acceptance remains developer-reported. Public HTTPS/WSS, infrastructure logging, production capacity, physical-device and cross-network checks remain open. See [Security and Testing](docs/15-Security-and-Testing.md) for evidence, gates and limitations. The developer confirmed Phase 12 commit 437f646ca1498db12c5bc1cc29b73dbce4b42cff was pushed successfully, local and remote hashes matched, and the working tree was clean at closure. This repository publication does not establish deployment or production security clearance. Phase 13 N.2 serves the published Vite frontend from the API physical wwwroot only in Production, requires index.html at startup, and keeps unknown paths and API, hub, and health routes out of static serving. N.3.4 local production acceptance (23/23) and N.4.2 environment acceptance (14/14) were reported by the developer. N.4.3 added Docker packaging and a shared artifact validator; Docker image/runtime verification remains blocked by Engine and WSL access restrictions. Render Free was only a hosting candidate at the N.4.3 checkpoint. The developer later reports that the recovery revision is deployed to the existing Render service; physical-device recovery acceptance remains outstanding. N.2 verification passed six focused static-hosting tests, 179 backend tests in Debug and Release (65 unit and 114 integration), and Debug/Release builds. A local HTTP smoke using copied existing frontend/dist assets confirmed root, manifest MIME, worker, fingerprinted immutable asset, and unknown-path 404.

## Production packaging

Build and validate a local framework-dependent production artifact with Windows PowerShell 5.1:

```powershell
.\scripts\Publish-Production.ps1
.\scripts\Start-Published.ps1
```

The first command builds the locked frontend and publishes the API into `artifacts/publish/DropLink/`; it does not deploy. The second runs the published application over localhost HTTPS using an existing trusted development certificate. It does not create or trust a certificate. See [Deployment and DevOps](docs/16-Deployment-and-DevOps.md) for prerequisites, artifact checks, safe replacement, configuration boundaries and remaining deployment gates.

A multi-stage Linux Docker build is also provided for packaging review. Docker Desktop with Linux containers and WSL 2 are required. Run `docker build --platform linux/amd64 -t droplink-local:review .` and inspect with `docker image inspect droplink-local:review`. Container smoke checks should bind ports only to `127.0.0.1`; see the deployment guide. Packaging does not deploy to Render. Node.js is required for artifact-validation preflight on Windows but is not an application runtime dependency.

### N.4.5 local security milestone closure

N.4.5 local implementation and verification are complete. Trusted proxy forwarding remains disabled by default; CSP remains disabled by default and report-only when enabled. The published artifact validator resolves relative paths against the PowerShell FileSystem provider and rejects non-FileSystem paths. The launcher process reference is distinct from the `-Child` switch. See the [local run guide](DropLink-Local-Run-Guide.md) for commands and the [deployment guide](docs/16-Deployment-and-DevOps.md) for evidence and limitations.

The developer reports a hardened Linux image, 10 Docker acceptance groups, 13 local Chrome/Edge CSP acceptance groups, and successful local launcher checks. Reported automated inventory is 786 unique application tests plus 21 unique packaging tests (807 across relevant runs, not one simultaneous run). The latest Windows artifact report is 21 files / 1,073,884 bytes with worker version `f288c3cc297d6eb11119` and 11 allowlist entries. The 556.65 kB JavaScript chunk warning remains. Developer-reported evidence is not production deployment or security certification.

The previously pushed recovery revision is deployed to the existing Render service; the current uncommitted D.10.5 correction is not. Deployment does not establish physical-device acceptance. Render ingress ranges and forwarding topology, edge WebSocket ticket-query logging, deployed CSP/health behavior, physical-device/cross-network WebRTC, free-tier lifecycle/resource limits, and hardened-container graceful-shutdown log evidence remain open. Keep TC-SEC-011 and TC-SEC-012 open; this repository does not claim unrestricted production readiness or guaranteed connectivity.
