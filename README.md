<div align="center">

# DropLink

### Connect. Share. Done.

Browser-based cross-device file, text and link sharing.

![.NET 10 — API implemented](https://img.shields.io/badge/.NET%2010-REST%20API-512BD4?style=flat-square)
![React — pairing interface implemented](https://img.shields.io/badge/React-pairing%20interface-149ECA?style=flat-square)
![TypeScript — typed session client](https://img.shields.io/badge/TypeScript-typed%20session%20client-3178C6?style=flat-square)
![SignalR — authenticated frontend client](https://img.shields.io/badge/SignalR-authenticated%20client-6B3FA0?style=flat-square)
![WebRTC — planned](https://img.shields.io/badge/WebRTC-planned-333333?style=flat-square)
![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

**Active development** · Session pairing interface and backend coordination are implemented · Browser WebRTC and content sharing remain planned

</div>

## Project overview

DropLink is planned as a lightweight way to share files, text, and links between browsers on different devices. A temporary session and pairing code help participants find each other; people remain in control of joining and accepting content. No mandatory registration is planned.

## Current development status

**Active development:** product planning and architecture are complete. The React and TypeScript frontend provides session creation and joining, creator approval and rejection, joiner withdrawal, live lifecycle updates, status refresh, explicit SignalR recovery, typed REST integration, in-memory credential handling, sanitized error feedback, and an application error boundary. The .NET 10 API provides the corresponding authorized session lifecycle and SignalR coordination/signaling contracts. The developer confirmed the G.8 manual browser acceptance checks, including a pairing flow reaching authoritative `Connecting` with SignalR live updates connected. Automated checks and the G.8.2 regression correction are recorded in [Frontend Architecture](docs/10-Frontend-Architecture.md). Browser WebRTC peer connections, DataChannels, frontend connectivity confirmation, content sharing, PWA functionality, and production deployment are not implemented.

G.8.1 backend Debug and Release tests both passed **123/123**, after correcting a test-helper race following remote WebSocket closure. The latest frontend checks passed **162/162**. G.8.2 added an App-level StrictMode regression test; it reproduced a reducer-generation synchronization defect and the provider setup was corrected. The regression test does not establish that this was the cause of every symptom in the original browser report. The developer has now confirmed the manual browser acceptance checks passed. These checks establish session coordination only, not WebRTC connectivity.

## The problem

Moving a file or a short piece of text between devices can require accounts, setup, or a cloud service that retains a copy. DropLink's goal is to make occasional sharing straightforward while keeping sessions temporary and sending content directly between browsers when network conditions allow.

## Planned MVP

The MVP includes implemented session coordination and planned content-sharing capabilities:

- Temporary sessions discovered with a pairing code, including creator approval, rejection, and joiner withdrawal (implemented and covered by user-confirmed manual browser acceptance).
- Explicit receiver consent before content is sent (planned; no content sending is implemented).
- File, text, and link sharing with transfer progress and cancellation.
- Peer-to-peer content transfer when browser and network connectivity permit.
- Session expiration and backend resource cleanup (implemented); the developer confirmed the requested responsive viewport and keyboard checks.
- A complete sharing experience without mandatory registration (planned beyond the implemented pairing interface).

The documented initial limits include two occupied participant slots, one transfer per session, and a maximum file size of 100 MiB inclusive. Text limits and other lifecycle behavior are specified in the requirements documents. Automatic transfer resume, permanent transfer history, and cloud content storage are outside the MVP scope.

## Planned technology

Badges identify the current frontend/backend implementation or planned technology. They do not certify production readiness or browser compatibility.

- **Backend:** ASP.NET Core Web API on .NET 10, organized as a single-instance modular monolith.
- **Frontend:** React, TypeScript, and Vite, with Tailwind CSS.
- **Coordination:** The backend implements HTTP session operations and ASP.NET Core SignalR ticket authentication, lifecycle notifications, and bounded WebRTC SDP/ICE signaling. The frontend has a typed REST client and authenticated SignalR lifecycle client.
- **Content transfer:** WebRTC DataChannel between participant browsers, using reliable, ordered delivery initially.
- **Backend state:** Temporary, bounded in-memory state; no required database or permanent server-side content storage.

Direct WebRTC connectivity is best effort. A paid TURN relay is not required by the design; some network paths may therefore fail to connect directly.

## Planned system architecture

The system uses HTTP and SignalR as the **control plane** for authorized coordination, with WebRTC DataChannel planned as the **data plane** for peer-to-peer content. Session REST endpoints, opaque participant authentication, lifecycle authorization, HTTP security, the backend SignalR signaling path, and the frontend pairing/lifecycle client are implemented. Browser `RTCPeerConnection`, DataChannels, frontend connectivity confirmation, and direct content transfer are not implemented. In the planned direct-transfer path, file chunks do not pass through the backend.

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
    S <-->|Data plane: WebRTC DataChannel content| R
```

*Planned architecture; implementation and connectivity behavior have not been verified.*

## Security and privacy design

Implemented through the REST API and SignalR backend: cryptographically random opaque participant credentials with server-side SHA-256 verifiers, constant-time verifier comparison, session-bound authentication, one-use temporary SignalR tickets, exact participant connection binding, participant/role/permission checks, temporary bounded in-memory session state, pairing-code expiration, lifecycle deadlines, cleanup, rate limits, HTTPS redirection, production HSTS, security response headers, and authorized SDP/ICE signaling. These controls have backend automated tests; this is not a production security certification. Planned but not implemented: browser peer-connection handling, receiver consent/content validation, safe content rendering, and file transfer controls. The backend does not coordinate transfers or receive content. Diagnostic `ToString()` output is redacted for credential-bearing result types; this does not guarantee safety under arbitrary structured serialization. No malware scanning, malware-free content, guaranteed connectivity, or endpoint-compromise protection is claimed.

Remaining design intentions are not implemented or verified controls. DropLink does not claim malware scanning, malware-free content, guaranteed peer connectivity, or protection from compromised devices, browsers, or backend systems.

## Current repository structure

This is the current repository layout. The frontend implements pairing and session lifecycle coordination; browser peer connections and content sharing are not available.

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
|   `-- 10-Frontend-Architecture.md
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

The preview server also proxies `/health`, `/api`, and `/hubs/session` to the local HTTPS API. This local preview is not a production hosting solution. Production hosting must route same-origin API requests and WebSocket upgrades to the backend or use a separately approved cross-origin design. The developer confirmed the G.8 manual pairing, lifecycle, recovery, responsive viewport, keyboard, and browser-storage checks. This does not certify broader browser compatibility or assistive-technology behavior. WebRTC peer connections, DataChannels, frontend connectivity confirmation, and file, text, or link transfer are not implemented.

## Engineering methodology

DropLink uses a controlled AI-assisted workflow:

**Learn → Design → Analyze → Approve → Implement → Verify → Review → Commit**

AI may assist with analysis and implementation; engineering decisions and verification remain under human ownership. Work is analyzed before implementation, limited to an explicitly approved scope, and reviewed before any separately authorized Git operation. See [AGENTS.md](AGENTS.md) for the working instructions.

## Known limitations

- The developer confirmed the required G.8 manual browser acceptance checks. Broader browser compatibility, assistive-technology behavior, and production deployment remain unverified.
- REST authentication, authorization, rate limiting, request limits, and HTTP security controls are implemented and covered by backend tests. They have not undergone an independent penetration test or production deployment review.
- Session state and rate limits are in memory on one backend instance. Restart clears active sessions and rate-limit quotas; instances do not share state.
- Hashed rate-limit bucket collisions may cause unrelated IPs or participants to share a quota. Forwarded headers are intentionally ignored; reverse-proxy IP configuration needs deployment-specific review.
- Backend SignalR ticket authentication, lifecycle notifications, and bounded SDP/ICE signaling are implemented, along with the frontend authenticated lifecycle client. Participant connection reports do not prove WebRTC connectivity; browser peer connections and content transfer are unimplemented.
- Direct WebRTC connectivity depends on browsers and network conditions; no paid TURN relay is planned.
- Browser compatibility, performance, and real-network behavior remain unverified.
- Candidate timeout values and experimental transfer parameters remain subject to detailed design and testing.
- Session state is in memory; a backend restart invalidates active sessions under the fail-closed approach.

## License

DropLink is licensed under the [MIT License](LICENSE). See the license text for its terms.
