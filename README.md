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

**Active development** · Session coordination and browser peer-connection setup are implemented · Content sharing remains unimplemented

</div>

## Project overview

DropLink is planned as a lightweight way to share files, text, and links between browsers on different devices. A temporary session and pairing code help participants find each other; people remain in control of joining and accepting content. No mandatory registration is planned.

## Current development status

**Active development:** product planning and architecture are complete. The React and TypeScript frontend provides session creation and joining, creator approval and rejection, joiner withdrawal, live lifecycle updates, typed REST integration, in-memory credential handling, sanitized errors, and an application error boundary. After approval, it owns a generation-scoped browser peer connection, negotiates one SDP offer/answer, exchanges bounded ICE candidates, observes the expected reliable ordered DataChannel, and reports local readiness through the API. Backend Connected requires reports from both distinct authorized participants. The user has confirmed H.8 browser acceptance: both browser contexts connected at the peer, ICE, signaling, and DTLS layers; the expected DataChannels opened; and the backend reached authoritative Connected. H.8.1 adds an End session action for both approved participants. File, text, and link transfer, PWA functionality, and production deployment are not implemented.

H.8 and H.8.1 manual browser acceptance is user-confirmed for two browser contexts on the same computer. Both participants observed connected peer and ICE states, stable signaling, successful host candidate pairs, connected DTLS, and open `droplink-content-v1` DataChannels; the backend reached authoritative Connected. Reload returned to Create/Join without restoring the prior session. Creator and joiner each ended an established session successfully, with remote termination observed; a fresh session also connected. The user confirmed no participant credentials were present in localStorage or sessionStorage. These results are specific to the tested same-computer setup and do not establish physical-device or cross-network connectivity.

Final closure verification passed: Debug and Release backend builds each reported 0 warnings and 0 errors; each solution test run passed 126 tests with 0 failures and 0 skips. Frontend typecheck, lint, 252 tests across 19 files, and production build passed. NuGet and npm audits reported no vulnerable packages. H.7's same-participant connectivity reports remain idempotent; only a distinct participant completes the backend transition. Operation-discovered expirations are retained for bounded cleanup after immediate credential/code invalidation. A temporary post-establishment interruption has a provisional fixed 10-second grace on the same peer; this is not automatic reconnection. Host-only ICE is best effort and cannot guarantee connectivity on other devices or networks. Backend Connected by itself is not proof of peer connectivity outside the user's observed browser session.

H.7 makes same-participant connectivity reports idempotent; only a distinct participant completes the backend transition. Operation-discovered expirations are retained for bounded cleanup after immediate credential/code invalidation. A temporary post-establishment interruption has a provisional fixed 10-second grace on the same peer; this is not automatic reconnection. Host-only ICE is best effort and cannot guarantee cross-network connectivity.

## The problem

Moving a file or a short piece of text between devices can require accounts, setup, or a cloud service that retains a copy. DropLink's goal is to make occasional sharing straightforward while keeping sessions temporary and sending content directly between browsers when network conditions allow.

## Planned MVP

The MVP includes implemented session coordination and planned content-sharing capabilities:

- Temporary sessions discovered with a pairing code, including creator approval, rejection, and joiner withdrawal (implemented and covered by user-confirmed manual browser acceptance).
- Explicit receiver consent before content is sent (planned; no content sending is implemented).
- Planned: file, text, and link sharing with transfer progress and cancellation.
- Planned: peer-to-peer content transfer when browser and network connectivity permit.
- Session expiration and backend resource cleanup (implemented); the developer confirmed the requested responsive viewport and keyboard checks.
- A complete sharing experience without mandatory registration (planned beyond the implemented pairing interface).

The documented initial limits include two occupied participant slots, one transfer per session, and a maximum file size of 100 MiB inclusive. Text limits and other lifecycle behavior are specified in the requirements documents. Automatic transfer resume, permanent transfer history, and cloud content storage are outside the MVP scope.

## Planned technology

Badges identify the current frontend/backend implementation or planned technology. They do not certify production readiness or browser compatibility.

- **Backend:** ASP.NET Core Web API on .NET 10, organized as a single-instance modular monolith.
- **Frontend:** React, TypeScript, and Vite, with Tailwind CSS.
- **Coordination:** The backend implements HTTP session operations, SignalR ticket authentication and lifecycle notifications, and bounded SDP/ICE signaling. The frontend has typed REST and authenticated SignalR clients plus an active browser peer-connection controller.
- **Content transfer:** The expected reliable, ordered WebRTC DataChannel is created and monitored for readiness. Application messages, receiver consent, and file, text, or link transfer are not implemented.
- **Backend state:** Temporary, bounded in-memory state; no required database or permanent server-side content storage.

The current browser configuration uses host-only ICE. Direct WebRTC connectivity is best effort and may fail behind NATs, firewalls, mDNS restrictions, or across networks. A paid TURN relay is not required by the design; no STUN or TURN provider is configured.

## System architecture

The system uses HTTP and SignalR as the **control plane** for authorized coordination and initial SDP/ICE signaling. After approval, browsers establish one WebRTC peer connection and an expected reliable, ordered DataChannel. The frontend reports local readiness; the backend reaches authoritative Connected only after distinct reports from both authorized participants. The backend does not inspect or carry peer content. No application-level DataChannel protocol or file, text, or link transfer is implemented.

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

Implemented security boundaries include session-bound backend authorization, one-use SignalR tickets, exact participant connection binding, authorized SDP/ICE signaling, browser peer-generation ownership, bounded candidate buffers and operation deadlines, and fail-closed lifecycle cleanup. Backend controls have automated tests; this is not a production security certification. Receiver consent, content validation/rendering, and transfer controls remain unimplemented because no content transfer exists. The backend does not coordinate transfers or receive content. Credential-bearing diagnostic ToString output is redacted; this does not guarantee safety under arbitrary structured serialization. No malware scanning, malware-free content, guaranteed connectivity, or endpoint-compromise protection is claimed.

Remaining design intentions are not implemented or verified controls. DropLink does not claim malware scanning, malware-free content, guaranteed peer connectivity, or protection from compromised devices, browsers, or backend systems.

## Current repository structure

This is the current repository layout. The frontend implements pairing, lifecycle coordination, and browser peer-connection setup; content sharing is not available.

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

Session configuration uses the five-minute pairing-code, 60-second approval, 30-second connection, and 15-minute inactivity defaults. The periodic cleanup interval defaults to 30 seconds. Provisional safety bounds cap pairing, approval, connection, and inactivity lifetimes at 1 hour, 10 minutes, 10 minutes, and 1 day respectively; cleanup intervals range from 1 second to 5 minutes. Capacity remains provisionally 1,000 sessions (configurable to 10,000), with 10 default code-generation attempts (maximum 20). These bounds and capacities are not measured production targets; reassess them with load testing.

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

The preview server also proxies /health, /api, and /hubs/session to the local HTTPS API. This local preview is not a production hosting solution. Production hosting must route same-origin API requests and WebSocket upgrades to the backend or use a separately approved cross-origin design. The user confirmed H.8 and H.8.1 browser acceptance in two browser contexts on one computer, including peer/ICE/DTLS connectivity, stable signaling, open DataChannels, authoritative Connected state, reload cleanup, and successful creator- and joiner-initiated termination with remote observation. The H.8.1 End session action is covered by frontend regression tests for both approved roles. Physical-device connectivity, cross-network behavior, broader browser compatibility, assistive-technology behavior, and production deployment remain unverified. Host-only ICE remains configured; the interruption grace remains a provisional 10 seconds. File, text, and link transfer are unimplemented.

## Engineering methodology

DropLink uses a controlled AI-assisted workflow:

**Learn → Design → Analyze → Approve → Implement → Verify → Review → Commit**

AI may assist with analysis and implementation; engineering decisions and verification remain under human ownership. Work is analyzed before implementation, limited to an explicitly approved scope, and reviewed before any separately authorized Git operation. See [AGENTS.md](AGENTS.md) for the working instructions.

## Known limitations

- The user confirmed H.8/H.8.1 same-computer, two-context browser acceptance, including WebRTC readiness and explicit session termination by both roles. Physical-device connectivity, cross-network behavior, broader browser compatibility, assistive-technology behavior, and production deployment remain unverified.
- REST authentication, authorization, rate limiting, request limits, and HTTP security controls are implemented and covered by backend tests. They have not undergone an independent penetration test or production deployment review.
- Session state and rate limits are in memory on one backend instance. Restart clears active sessions and rate-limit quotas; instances do not share state.
- Hashed rate-limit bucket collisions may cause unrelated IPs or participants to share a quota. Forwarded headers are intentionally ignored; reverse-proxy IP configuration needs deployment-specific review.
- Backend SignalR ticket authentication, lifecycle notifications, and bounded SDP/ICE signaling are implemented, along with the frontend peer-connection controller and DataChannel readiness observation. User-supplied H.8 results verified these on two browser contexts on one computer; participant reports alone do not prove WebRTC connectivity in other environments. Content transfer is unimplemented.
- Host-only ICE is configured. Direct WebRTC connectivity depends on browser and network conditions; physical-device and cross-network connectivity remain unverified. No paid TURN relay is planned.
- Broader browser compatibility, performance, assistive-technology behavior, and production deployment remain unverified.
- Candidate timeout values and experimental transfer parameters remain subject to detailed design and testing.
- Session state is in memory; a backend restart invalidates active sessions under the fail-closed approach.

## License

DropLink is licensed under the [MIT License](LICENSE). See the license text for its terms.
