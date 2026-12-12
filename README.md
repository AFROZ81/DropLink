<div align="center">

# DropLink

### Connect. Share. Done.

Browser-based cross-device file, text and link sharing.

![.NET 10 — planned](https://img.shields.io/badge/.NET%2010-planned-512BD4?style=flat-square)
![React — planned](https://img.shields.io/badge/React-planned-149ECA?style=flat-square)
![TypeScript — planned](https://img.shields.io/badge/TypeScript-planned-3178C6?style=flat-square)
![SignalR — planned](https://img.shields.io/badge/SignalR-planned-6B3FA0?style=flat-square)
![WebRTC — planned](https://img.shields.io/badge/WebRTC-planned-333333?style=flat-square)
![MIT License](https://img.shields.io/badge/license-MIT-blue?style=flat-square)

**Active development** · Product planning and architecture completed · Application scaffolding pending  
Technology badges describe the **planned stack**, not implemented or verified dependencies.

</div>

## Project overview

DropLink is planned as a lightweight way to share files, text, and links between browsers on different devices. A temporary session and pairing code help participants find each other; people remain in control of joining and accepting content. No mandatory registration is planned.

## Current development status

**Early development:** product planning and architecture are completed; application scaffolding is pending. The repository currently contains the project documentation and engineering guidance, not a runnable application.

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

The badges above describe the selected planning baseline; they do not indicate installed dependencies or a running application.

- **Backend:** ASP.NET Core Web API on .NET 10, organized as a single-instance modular monolith.
- **Frontend:** React, TypeScript, and Vite, with Tailwind CSS.
- **Coordination:** HTTP and ASP.NET Core SignalR for session coordination, authorization, and WebRTC signaling.
- **Content transfer:** WebRTC DataChannel between participant browsers, using reliable, ordered delivery initially.
- **Backend state:** Temporary, bounded in-memory state; no required database or permanent server-side content storage.

Direct WebRTC connectivity is best effort. A paid TURN relay is not required by the design; some network paths may therefore fail to connect directly.

## Planned system architecture

SignalR and HTTP form the **control plane** for authorized coordination. WebRTC DataChannel forms the **data plane** for peer-to-peer content. The backend keeps temporary coordination state; the planned direct-transfer path does not send file chunks through the backend.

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

This is the repository's current planning-stage layout. Application and test projects have not been scaffolded.

```text
.
├── .gitattributes
├── .gitignore
├── AGENTS.md
├── LICENSE
├── README.md
└── docs/
    ├── 01-Project-Overview.md
    ├── 02-PRD.md
    ├── 03-Functional-Requirements.md
    ├── 04-Non-Functional-Requirements.md
    ├── 05-Use-Cases.md
    ├── 06-Security-and-Threat-Model.md
    └── 07-System-Architecture.md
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
2. Repository and application scaffolding — pending.
3. Implement and verify the MVP in approved, reviewable stages.
4. Evaluate deployment options and browser/network behavior without requiring paid services.

Milestones describe intended work and do not imply that application features or tests are complete.

## Getting started

Application scaffolding is pending, so there is no runnable app, installation procedure, build command, or startup command yet. The planning documents above describe the intended design. Local development and testing are the zero-additional-cost fallback; public hosting options remain subject to verification.

## Engineering methodology

DropLink uses a controlled AI-assisted workflow:

**Learn → Design → Analyze → Approve → Implement → Verify → Review → Commit**

AI may assist with analysis and implementation; engineering decisions and verification remain under human ownership. Work is analyzed before implementation, limited to an explicitly approved scope, and reviewed before any separately authorized Git operation. See [AGENTS.md](AGENTS.md) for the working instructions.

## Known limitations

- Application implementation and scaffolding have not started.
- Security controls are designed but not implemented or verified.
- Direct WebRTC connectivity depends on browsers and network conditions; no paid TURN relay is planned.
- Browser compatibility, performance, and real-network behavior remain unverified.
- Candidate timeout values and experimental transfer parameters remain subject to detailed design and testing.
- Backend state is temporary; a backend restart invalidates active sessions under the planned fail-closed approach.

## License

DropLink is licensed under the [MIT License](LICENSE). See the license text for its terms.
