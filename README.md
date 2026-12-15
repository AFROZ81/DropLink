<div align="center">

# DropLink

### Connect. Share. Done.

Browser-based cross-device file, text and link sharing.

![.NET 10 — API implemented](https://img.shields.io/badge/.NET%2010-REST%20API-512BD4?style=flat-square)
![React — scaffold](https://img.shields.io/badge/React-scaffold-149ECA?style=flat-square)
![TypeScript — scaffold](https://img.shields.io/badge/TypeScript-scaffold-3178C6?style=flat-square)
![SignalR — backend signaling implemented](https://img.shields.io/badge/SignalR-backend%20signaling%20implemented-6B3FA0?style=flat-square)
![WebRTC — planned](https://img.shields.io/badge/WebRTC-planned-333333?style=flat-square)
![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

**Active development** · Product planning and architecture completed · Session REST API and backend SignalR signaling implemented · Browser sharing interface remains planned

</div>

## Project overview

DropLink is planned as a lightweight way to share files, text, and links between browsers on different devices. A temporary session and pairing code help participants find each other; people remain in control of joining and accepting content. No mandatory registration is planned.

## Current development status

**Early development:** product planning and architecture are completed. The .NET 10 API exposes session creation, pairing, participant authentication, scoped status, approval, rejection, withdrawal, connection reporting, and session closure. Its SignalR hub provides temporary connection tickets, lifecycle notifications, and an authorized, bounded SDP/ICE signaling relay. The React and TypeScript scaffold can proxy same-origin `/health`, `/api`, and `/hubs/session` requests to the local HTTPS backend; no user-facing pairing interface or SignalR client exists yet. Browser WebRTC connectivity and content transfer remain unimplemented.

## The problem

Moving a file or a short piece of text between devices can require accounts, setup, or a cloud service that retains a copy. DropLink's goal is to make occasional sharing straightforward while keeping sessions temporary and sending content directly between browsers when network conditions allow.

## Planned MVP

The following are planned capabilities, not implemented features:

- Temporary browser-based sharing sessions discovered with a pairing code.
- Explicit creator approval before a participant joins and explicit receiver consent before content is sent.
- File, text, and link sharing with transfer progress and cancellation.
- Peer-to-peer content transfer when browser and network connectivity permit.
- Session expiration and resource cleanup.
- A responsive browser experience, without mandatory user registration.

The documented initial limits include two occupied participant slots, one transfer per session, and a maximum file size of 100 MiB inclusive. Text limits and other lifecycle behavior are specified in the requirements documents. Automatic transfer resume, permanent transfer history, and cloud content storage are outside the MVP scope.

## Planned technology

The badges show the current backend scaffold or planned technologies; they do not indicate that product features are implemented or verified.

- **Backend:** ASP.NET Core Web API on .NET 10, organized as a single-instance modular monolith.
- **Frontend:** React, TypeScript, and Vite, with Tailwind CSS.
- **Coordination:** The backend implements HTTP session operations and ASP.NET Core SignalR ticket authentication, lifecycle notifications, and bounded WebRTC SDP/ICE signaling. The frontend SignalR client is not implemented.
- **Content transfer:** WebRTC DataChannel between participant browsers, using reliable, ordered delivery initially.
- **Backend state:** Temporary, bounded in-memory state; no required database or permanent server-side content storage.

Direct WebRTC connectivity is best effort. A paid TURN relay is not required by the design; some network paths may therefore fail to connect directly.

## Planned system architecture

The planned system uses HTTP and SignalR as the **control plane** for authorized coordination, and WebRTC DataChannel as the **data plane** for peer-to-peer content. Session REST endpoints, opaque participant authentication, lifecycle authorization, HTTP security, and the backend SignalR ticket/notification/signaling path are implemented. The browser SignalR client, `RTCPeerConnection`, WebRTC connectivity, DataChannel, and direct content transfer are not implemented. In the planned direct-transfer path, file chunks do not pass through the backend.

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

This is the current repository layout. The REST session API and backend SignalR ticket, notification, and signaling services are implemented; user-facing pairing and sharing behavior are not available.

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
|   `-- 09-SignalR-and-WebRTC-Signaling.md
`-- frontend/
    |-- package.json and package-lock.json
    |-- vite.config.ts (secure /health and /api proxy in dev and preview)
    `-- src/features/backendHealth/
```

Frontend scaffold:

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

The REST session lifecycle API and backend SignalR signaling are implemented, but the frontend SignalR client and peer-to-peer sharing functionality are not. Local development and testing remain the zero-additional-cost fallback; public hosting options remain subject to verification.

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

The preview server also proxies `/health`, `/api`, and `/hubs/session` to the local HTTPS API. This local preview is not a production hosting solution. Production hosting must route same-origin API requests and WebSocket upgrades to the backend or use a separately approved cross-origin design. The frontend still has no session, pairing, authentication, SignalR client, WebRTC, or file-transfer interface. Browser compatibility, responsive rendering, accessibility compliance, and real-device behavior have not been established by automated tests.

## Engineering methodology

DropLink uses a controlled AI-assisted workflow:

**Learn → Design → Analyze → Approve → Implement → Verify → Review → Commit**

AI may assist with analysis and implementation; engineering decisions and verification remain under human ownership. Work is analyzed before implementation, limited to an explicitly approved scope, and reviewed before any separately authorized Git operation. See [AGENTS.md](AGENTS.md) for the working instructions.

## Known limitations

- The REST API exposes session lifecycle operations, but no user-facing pairing interface exists.
- REST authentication, authorization, rate limiting, request limits, and HTTP security controls are implemented and covered by backend tests. They have not undergone an independent penetration test or production deployment review.
- Session state and rate limits are in memory on one backend instance. Restart clears active sessions and rate-limit quotas; instances do not share state.
- Hashed rate-limit bucket collisions may cause unrelated IPs or participants to share a quota. Forwarded headers are intentionally ignored; reverse-proxy IP configuration needs deployment-specific review.
- Backend SignalR ticket authentication, lifecycle notifications, and bounded SDP/ICE signaling are implemented. Participant connection reports do not prove WebRTC connectivity; browser SignalR, WebRTC, and content transfer are unimplemented.
- Direct WebRTC connectivity depends on browsers and network conditions; no paid TURN relay is planned.
- Browser compatibility, performance, and real-network behavior remain unverified.
- Candidate timeout values and experimental transfer parameters remain subject to detailed design and testing.
- Session state is in memory; a backend restart invalidates active sessions under the fail-closed approach.

## License

DropLink is licensed under the [MIT License](LICENSE). See the license text for its terms.
