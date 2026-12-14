<div align="center">

# DropLink

### Connect. Share. Done.

Browser-based cross-device file, text and link sharing.

![.NET 10 — backend scaffold](https://img.shields.io/badge/.NET%2010-backend%20scaffold-512BD4?style=flat-square)
![React — planned](https://img.shields.io/badge/React-planned-149ECA?style=flat-square)
![TypeScript — planned](https://img.shields.io/badge/TypeScript-planned-3178C6?style=flat-square)
![SignalR — planned](https://img.shields.io/badge/SignalR-planned-6B3FA0?style=flat-square)
![WebRTC — planned](https://img.shields.io/badge/WebRTC-planned-333333?style=flat-square)
![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

**Active development** · Product planning and architecture completed · Backend scaffold in place
The API currently contains only a health endpoint. The frontend and all sharing features remain planned.

</div>

## Project overview

DropLink is planned as a lightweight way to share files, text, and links between browsers on different devices. A temporary session and pairing code help participants find each other; people remain in control of joining and accepting content. No mandatory registration is planned.

## Current development status

**Early development:** product planning and architecture are completed. The .NET 10 backend scaffold and an initial React, TypeScript, Vite, and Tailwind CSS frontend scaffold are in place. The frontend includes a manual API liveness check; sharing behavior is not implemented. The API exposes only `GET /health`.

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
- **Coordination:** HTTP and ASP.NET Core SignalR for session coordination, authorization, and WebRTC signaling.
- **Content transfer:** WebRTC DataChannel between participant browsers, using reliable, ordered delivery initially.
- **Backend state:** Temporary, bounded in-memory state; no required database or permanent server-side content storage.

Direct WebRTC connectivity is best effort. A paid TURN relay is not required by the design; some network paths may therefore fail to connect directly.

## Planned system architecture

The planned system uses HTTP and SignalR as the **control plane** for authorized coordination, and WebRTC DataChannel as the **data plane** for peer-to-peer content. The backend scaffold currently provides only a health endpoint; session state and direct transfer are not implemented. In the planned direct-transfer path, file chunks do not pass through the backend.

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

The design calls for temporary opaque participant credentials, per-operation authorization, explicit approval and consent, bounded resource use, safe handling of received text, links, and filenames, and lifecycle cleanup. The backend coordinates transfers but cannot inspect individual peer-to-peer content chunks or independently verify the receiver's assembled content. Credentials and transferred content are not intended for logs.

These are design intentions, not implemented or verified controls. DropLink does not claim malware scanning, malware-free content, guaranteed peer connectivity, or protection from compromised devices, browsers, or backend systems.

## Current repository structure

This is the current repository layout. Backend projects are scaffolds, and the frontend contains only its initial application scaffold; product behavior has not been implemented.

```text
.
├── .gitattributes
├── .gitignore
├── .editorconfig
├── global.json
├── AGENTS.md
├── LICENSE
├── README.md
├── backend/
│   ├── DropLink.slnx
│   ├── src/
│   │   ├── DropLink.Api/
│   │   │   ├── DropLink.Api.csproj
│   │   │   ├── Program.cs
│   │   │   └── Properties/launchSettings.json
│   │   ├── DropLink.Core/DropLink.Core.csproj
│   │   └── DropLink.Infrastructure/DropLink.Infrastructure.csproj
│   └── tests/
│       ├── DropLink.UnitTests/DropLink.UnitTests.csproj
│       └── DropLink.IntegrationTests/
│           ├── DropLink.IntegrationTests.csproj
│           └── HealthEndpointTests.cs
└── docs/
    ├── 01-Project-Overview.md
    ├── 02-PRD.md
    ├── 03-Functional-Requirements.md
    ├── 04-Non-Functional-Requirements.md
    ├── 05-Use-Cases.md
    ├── 06-Security-and-Threat-Model.md
    └── 07-System-Architecture.md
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

## Development roadmap

1. Product requirements and architecture planning — completed.
2. Repository and backend scaffolding — completed.
3. Implement and verify the MVP in approved, reviewable stages.
4. Evaluate deployment options and browser/network behavior without requiring paid services.

Milestones describe intended work and do not imply that application features or tests are complete.

## Getting started

The backend scaffold has been restored and verified with the .NET 10 SDK. The following commands reproduce restore, Debug and Release builds, and the integration health test runs.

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

The test projects use xUnit v3 with Microsoft.Testing.Platform, selected in `global.json`. `DropLink.UnitTests` intentionally contains no tests until business logic is implemented. As a result, solution-level testing currently returns Microsoft.Testing.Platform exit code 8 for the empty unit test project. Run the integration tests directly:

```powershell
dotnet test --project backend/tests/DropLink.IntegrationTests/DropLink.IntegrationTests.csproj --configuration Debug --no-build --no-restore
dotnet test --project backend/tests/DropLink.IntegrationTests/DropLink.IntegrationTests.csproj --configuration Release --no-build --no-restore
```

Both integration test runs were verified with 1 passed, 0 failed, and 0 skipped. The integration test uses an in-memory ASP.NET Core host; its HTTPS request URI does not test real TLS. Separately, the API was started with its HTTPS profile and `GET /health` returned HTTP 200 over HTTPS.

### Run the API

```powershell
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

The local profile listens on `https://localhost:5001` and `http://localhost:5000`; HTTP redirects to HTTPS. Check the health endpoint at <https://localhost:5001/health>. It is intended to return HTTP 200 with `Healthy`. Real HTTPS requires a trusted development certificate.

This scaffold has no sharing functionality yet. Local development and testing remain the zero-additional-cost fallback; public hosting options remain subject to verification.

### Run the frontend and backend together

Prerequisites: Node.js **26.15.0**, npm **11.21.3**, and a trusted ASP.NET Core development HTTPS certificate. Start the backend in one PowerShell terminal from the repository root:

```powershell
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

In a second terminal, start Vite from the frontend directory:

```powershell
cd frontend
node --use-system-ca ./node_modules/vite/bin/vite.js
```

The frontend is at `http://127.0.0.1:5173/`. The `/health` request is sent to the exact same-origin path and proxied by Vite to `https://localhost:5001/health`. Vite verifies the backend certificate (`secure: true`); do not disable TLS verification.

In this Windows development environment, the ASP.NET Core HTTPS certificate is trusted by Windows, but the default Node.js Fetch trust did not include it (`DEPTH_ZERO_SELF_SIGNED_CERT`). `--use-system-ca` lets Node use the Windows system certificate store while keeping certificate verification enabled. The npm scripts remain available, but ordinary `npm run dev` and `npm run preview` may fail when proxying this HTTPS endpoint unless Node has appropriate certificate trust.

Manually verify the backend response with `curl.exe -i https://localhost:5001/health`. The frontend health panel performs a manual check and expects HTTP 200, `text/plain`, and body `Healthy`. This is a basic API liveness response, not a comprehensive infrastructure readiness check. Frontend unit and component tests use mocked network responses and do not require the backend:

```powershell
npm run typecheck
npm run lint
npm test
npm run build
```

To preview the production build locally, run from `frontend`:

```powershell
npm run build
node --use-system-ca ./node_modules/vite/bin/vite.js preview
```

With Vite 8.4.2, preview inherits the configured development proxy unless `preview.proxy` is overridden. This local preview is not a production hosting solution. Production hosting must route a same-origin `/health` request to the backend, or use a separately approved cross-origin design. The frontend still has no session, pairing, authentication, SignalR, WebRTC, or file-transfer functionality. Browser compatibility, responsive rendering, accessibility compliance, and real-device behavior have not been established by automated tests.

## Engineering methodology

DropLink uses a controlled AI-assisted workflow:

**Learn → Design → Analyze → Approve → Implement → Verify → Review → Commit**

AI may assist with analysis and implementation; engineering decisions and verification remain under human ownership. Work is analyzed before implementation, limited to an explicitly approved scope, and reviewed before any separately authorized Git operation. See [AGENTS.md](AGENTS.md) for the working instructions.

## Known limitations

- The backend foundation and health endpoint and the initial frontend scaffold with a manual API liveness check are present; sharing application code has not started.
- Security controls are designed but not implemented or verified.
- Direct WebRTC connectivity depends on browsers and network conditions; no paid TURN relay is planned.
- Browser compatibility, performance, and real-network behavior remain unverified.
- Candidate timeout values and experimental transfer parameters remain subject to detailed design and testing.
- The planned in-memory session model is not implemented; once implemented, a backend restart is expected to invalidate active sessions under the fail-closed approach.

## License

DropLink is licensed under the [MIT License](LICENSE). See the license text for its terms.
