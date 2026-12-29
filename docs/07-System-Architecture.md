# DropLink — System Design & Architecture

Version: 0.1 | Status: Draft — Architecture planning baseline | Release: MVP 1.0

## 1. Purpose, scope, architectural drivers and principles

This document records the approved architecture direction for DropLink MVP. It is a planning baseline, not application implementation. The PRD remains the product baseline; docs/03 through docs/06 refine behavior, security and quality constraints. See those documents for normative state transitions, limits, threat detail and acceptance criteria.

### Drivers

- Anonymous two-device sharing of files, text and URLs, with creator pairing approval and receiver content consent.
- Peer-to-peer content when possible; no direct-connectivity guarantee and no mandatory paid TURN.
- Temporary, bounded session state; no required database, permanent content or permanent transfer history.
- Zero mandatory additional expenditure and a learning-oriented, testable structure.
- Safe authorization, independent receiver validation, truthful transfer completion and cleanup after failures.

### Principles

1. Preserve existing FR/NFR/PNFR/BR/UC/AC/SR/TH identifiers and meanings.
2. Prefer the simplest design that satisfies an explicit requirement.
3. Keep backend coordination separate from browser-to-browser content transport.
4. Validate every protected operation and every untrusted input at the relevant boundary.
5. Treat shared content and participant-reported state as untrusted.
6. Keep temporary state bounded and make restart invalidation explicit.
7. Mark candidate defaults and experimental values as unvalidated.

## 2. Requirements traceability and decision status conventions

The PRD’s MVP scope and exclusions remain authoritative. Must requirements include anonymous sessions, pairing/approval, file/text/link sharing, receiver consent, progress, cancellation, expiry and error handling. Accounts, permanent cloud storage, group transfers and resumable transfers remain out of MVP. QR pairing, multiple files, drag-and-drop, device naming, themes, PWA and local history retain their documented priority status.

| Architecture concern | Trace references |
|---|---|
| Anonymous access, session and pairing | FR-001–FR-005, FR-013–FR-016; BR-001–BR-018; UC-001–UC-004, UC-012–UC-014; AC-001–AC-003, AC-008. |
| Content transfer and completion | FR-006–FR-012; BR-019–BR-037; UC-005–UC-011; AC-004–AC-007, AC-009–AC-010. |
| Quality, privacy and cost | NFR-001–NFR-012; PNFR-001–PNFR-005. |
| Security and verification | SR-001–SR-006; TH-001–TH-023; TC-TH-*, TC-SEC-* placeholders. |
| Existing functional verification | TC-FR-* placeholders in docs/05. |

Status labels used below:

- **Existing:** already present in the approved product/architecture baseline.
- **Selected:** explicitly approved architecture direction in this authorization; implementation details may remain open.
- **Candidate:** approved for documentation as a candidate technical choice, not implementation-complete or validated.
- **Proposed:** refinement that still needs validation or separate approval.
- **Open:** unresolved detail deferred to technical design.

All `TC-ARCH-*` IDs are proposed future verification placeholders, not evidence of tests run or passed.

## 3. System context, trust boundaries and high-level architecture

The browser application communicates with the backend over HTTPS and secure SignalR. The backend authorizes temporary session operations, forwards coordination/signaling and owns transfer admission/reservation. Once consent is granted and the DataChannel is ready, browsers exchange actual content directly through reliable, ordered, DTLS-protected WebRTC DataChannels. ICE/STUN supports connectivity discovery. Direct connectivity can fail; paid relay service is not required.

The backend does not receive or inspect individual WebRTC content chunks and cannot independently verify receiver byte counts or assembly. It observes participant-reported progress and terminal outcomes as untrusted coordination input. A receiver’s local validation establishes its result; a sender reports success only after the correlated receiver acknowledgement.

### 3.1 System context and trust boundaries

```mermaid
flowchart LR
    User[Creator / joiner / sender / receiver]
    Browser[DropLink browser application]
    Api[ASP.NET Core API and SignalR]
    Peer[Other participant browser]
    Net((Network / ICE-STUN))
    Host[Hosting and operational logs]
    User --> Browser
    Browser -->|HTTPS / WSS: credentials and control| Api
    Api -->|Authorized signaling and coordination| Browser
    Browser <-->|DTLS WebRTC DataChannel: consented content| Peer
    Browser <-->|Connectivity metadata| Net
    Api -->|Sanitized diagnostics; retention TBD| Host
    subgraph UserBoundary[User and endpoint trust boundary]
        User
        Browser
    end
    subgraph ServiceBoundary[Application service boundary]
        Api
    end
    subgraph PeerBoundary[Remote endpoint boundary]
        Peer
    end
```

Trust assumptions and limitations follow docs/06: no guarantee against compromised browsers/endpoints, compromised signaling backend or malicious authorized recipients; no guaranteed anonymity, malware scanning, forensic memory erasure or connectivity.

### 3.2 High-level component architecture

```mermaid
flowchart LR
    UI[React UI and feature state]
    Http[Focused HTTP client]
    Hub[SignalR client]
    Rtc[WebRTC connection service]
    Transfer[Transfer engine]
    Api[DropLink.Api]
    Core[DropLink.Core]
    Infra[DropLink.Infrastructure]
    Peer[Peer browser]
    UI --> Http
    UI --> Hub
    UI --> Rtc
    UI --> Transfer
    Http --> Api
    Hub <-->|Authorized control and signaling| Api
    Api --> Core
    Api --> Infra
    Infra --> Core
    Rtc <-->|Signaling messages via SignalR| Hub
    Transfer --> Rtc
    Transfer <-->|Content only over DataChannel| Peer
```

Logical control messages may use HTTP or SignalR according to endpoint design; the carrier does not change authorization requirements. The only content path shown is peer DataChannel. The backend does not proxy the direct-mode content path.

## 4. Backend projects, component responsibilities and dependency boundaries

The three production projects are selected for the future design. Avoid empty modules or abstractions without a requirement.

| Project/component | Responsibility | Boundary |
|---|---|---|
| `DropLink.Api` | HTTP endpoints, SignalR hub endpoints, authentication/authorization integration, request mapping, validation orchestration and application composition root. | May reference Core and Infrastructure; framework transport concerns stay here. |
| `DropLink.Core` | Logically separated business rules, use cases, state-transition decisions and necessary ports/abstractions. | Must not reference API or Infrastructure. Do not put ASP.NET-specific types here. |
| `DropLink.Infrastructure` | Concrete in-memory registry/session/credential-verifier implementations, rate/capacity integration and other adapters selected later. | May reference Core; does not own product policy. |
| `DropLink.UnitTests` | Fast tests of Core rules, transitions, authorization decisions and pure validation. | References test targets; no paid service dependency. |
| `DropLink.IntegrationTests` | ASP.NET Core host, HTTP/SignalR authorization, lifecycle and coordination tests using local/in-memory substitutes. | Does not require deployed paid infrastructure. |

API is the composition root. Dependency direction:

```mermaid
flowchart BT
    Core[DropLink.Core]
    Infra[DropLink.Infrastructure]
    Api[DropLink.Api]
    Unit[DropLink.UnitTests]
    Integration[DropLink.IntegrationTests]
    Infra --> Core
    Api --> Core
    Api --> Infra
    Unit --> Core
    Integration --> Api
    Integration --> Core
    Integration --> Infra
```

The tests’ project references are implementation choices. No generic repository, MediatR, CQRS, AutoMapper, EF Core, Identity, JWT, Redis, broker, microservice or Kubernetes is selected.

### 4.1 Backend component responsibilities

Within the small project set, organize responsibilities by feature: session lifecycle and code registry; participant credentials/authorization; pairing reservations; signaling; transfer admission and terminal reconciliation; cleanup; and diagnostics. Core expresses rules and required ports; Infrastructure supplies volatile implementations; API authenticates, validates transport input and invokes use cases. These are responsibilities, not a mandate for one class, interface or folder per noun.

## 5. Frontend component architecture

Use React with TypeScript, Vite and Tailwind CSS. Organize by feature and keep shared components focused. Built-in React state is sufficient initially; no Redux or Zustand requirement.

```mermaid
flowchart TB
    App[Application shell and routing]
    Features[Session, pairing and transfer features]
    UI[Shared accessible UI components]
    State[User-facing session and transfer state]
    Http[HTTP client]
    Signal[SignalR client]
    Credential[Private temporary credential holder]
    WebRtc[WebRTC connection manager]
    Engine[Transfer engine]
    Types[Shared types and validation]
    App --> Features
    Features --> UI
    Features --> State
    Features --> Http
    Features --> Signal
    Features --> WebRtc
    Features --> Engine
    Http --> Credential
    Signal --> Credential
    Signal --> Types
    Engine --> WebRtc
    Engine --> Types
```

UI components do not own network protocols or binary transfer loops. Large binary buffers stay outside React rendering state. Keep credentials in private temporary browser memory; this does not prevent theft by compromised endpoints, extensions, developer tools or memory inspection. Do not persist credentials in localStorage/sessionStorage or across page refresh.

## 6. HTTP, SignalR and WebRTC communication architecture

| Channel | Intended use | Security/limits |
|---|---|---|
| HTTP over HTTPS | Request-response operations such as session creation or transfer-admission request where selected. | Bearer authorization header candidate; validate credential, session, participant, permission, resource and state per operation. Apply HTTP rate limits. |
| SignalR over secure transport | Authorized real-time pairing events, signaling metadata, consent decisions, lifecycle and coordination notifications. | Explicit authentication and connection binding; connection IDs/groups are not authority. Separately limit invocation rate and message sizes. Reconnect and token transport are open. |
| WebRTC DataChannel | Actual file/text content and receiver completion acknowledgement. Reliable and ordered initially; DTLS-protected. | Receiver independently validates metadata/chunks/cumulative bytes and assembly. Backend cannot inspect individual chunks. |
| ICE/STUN connectivity discovery | Discover viable direct network paths. | Network metadata may be exposed; no guaranteed connectivity. No mandatory TURN relay. |

The distinction between message and carrier matters: admission is a backend-authorized decision whether carried by HTTP or SignalR; file content is not a backend message. Production site/API/SignalR use HTTPS/WSS. Do not invent cryptography or claim security from encryption alone.

### 6.1 Session creation and pairing sequence

```mermaid
sequenceDiagram
    actor Creator
    actor Joiner
    participant API as API / SignalR control plane
    participant CB as Creator browser
    participant JB as Joiner browser
    Creator->>API: Create temporary session
    API-->>Creator: Pairing code and separate credential
    Joiner->>API: Join six-digit code
    API->>API: Validate code and atomically reserve pending slot
    API-->>Creator: Pairing request
    alt Creator rejects or joiner withdraws
        opt Creator rejects
            Creator->>API: Reject request
        end
        opt Joiner withdraws
            Joiner->>API: Withdraw own pending request
        end
        API->>API: Release matching reservation if code valid
    else Approval/code expires
        API->>API: Reject request; expire session if code expired
    else Creator approves before code expiry
        Creator->>API: Approve request
        API->>API: Invalidate code; transition permissions
        CB->>API: Offer and ICE signaling
        API-->>JB: Forward authorized signaling
        JB->>API: Answer and ICE signaling
        API-->>CB: Forward authorized signaling
        CB->>JB: Establish encrypted peer connection
        alt DataChannel ready within 30 seconds
            CB->>JB: DataChannel open; session Connected
        else Readiness fails or times out
            API->>API: Fail and invalidate session
        end
    end
    Note over API: No file or text content traverses the backend
```

### 6.2 Successful transfer with rejection, cancellation and reconciliation

```mermaid
sequenceDiagram
    actor Sender
    actor Receiver
    participant SB as Sender browser
    participant API as Backend admission/control
    participant RB as Receiver browser
    participant DC as WebRTC DataChannel
    Sender->>API: Request admission(sessionId, transferId, metadata)
    API->>API: Authorize and reserve matching transfer slot
    alt Busy
        API-->>SB: Reject as busy; no reservation
    else Admitted
        API-->>RB: Offer metadata and transferId
        alt Receiver rejects or approval expires
            RB->>API: Reject or timeout outcome
            API->>API: Release matching reservation
        else Receiver accepts
            RB->>API: Accept transferId
            API-->>SB: Authorized decision
            Note over SB,DC: Wait for consent and DataChannel readiness
            SB->>DC: Content chunks after both guards
            DC-->>RB: Peer content chunks
            RB->>RB: Validate limits and assemble
            alt Sender or receiver cancels / connection fails
                SB->>API: Correlated terminal report (best effort)
                RB->>API: Correlated terminal report (best effort)
                API->>API: Reconcile only matching reservation; bounded wait
            else Receiver validates successfully
                RB->>DC: Completion acknowledgement
                DC-->>SB: Acknowledgement
                RB->>API: Receiver terminal outcome
                SB->>API: Sender-observed outcome
                API->>API: Reconcile and release matching reservation
            end
        end
    end
    Note over API,DC: Backend coordinates; actual content and acknowledgement use the peer DataChannel
```

If reports are lost or outcomes disagree, retain existing local terminal semantics and do not invent an `Unconfirmed` state. Reconciliation details and timeout remain open.

## 7. State ownership, lifecycle and synchronization boundaries

### 7.1 Ownership

| State/data | Authority/owner | Notes |
|---|---|---|
| Session lifecycle and pairing-code validity | Backend | Existing session states and timers are defined in docs/03. Backend restart invalidates in-memory sessions. |
| Participant membership, permissions and pending reservation | Backend | Per-operation authorization; pending joiner has restricted permissions; approval transition is atomic. |
| Transfer admission and reservation | Backend | One admitted transfer per session; slot release is correlated to matching session and transfer ID. |
| Signaling/coordination state | Backend | Backend-observed state does not prove peer content progress or validation. |
| Peer connection/DataChannel state | Each browser locally | A browser reports its state; backend cannot forcibly close a malicious modified client. |
| Sender progress and outgoing buffers | Sender browser | Local forward progress differs from server-observed participant reports. |
| Received bytes, assembly and validation | Receiver browser | Receiver performs independent metadata, cumulative-byte and assembly checks. |
| Completion acknowledgement | Receiver sends; sender observes; backend reconciles reports | Distinct local observations can differ if acknowledgement is lost. |
| Downloaded file / clipboard content | User/browser/OS | User-controlled data may persist outside DropLink. |

### 7.2 Synchronization boundaries

Global registry coordination covers active-code uniqueness/registration, global session capacity and locating/removing session entries. Per-session coordination covers occupied participant slots, pending pairing request, permission transition, lifecycle state, one transfer reservation and its terminal reports. Do not hold registry synchronization while notifying over the network. Prevent stale-object mutation after removal and define safe cleanup/lookup rules.

Compound business operations must be atomic: check-and-register a code, check-and-reserve capacity, reserve peer slot, approve and change permissions, admit a transfer, and release only its matching reservation. `ConcurrentDictionary` makes individual collection operations thread-safe; it does not make mutable session objects or multi-step business operations atomic. The specific lock, immutable-state, lock-order and synchronization mechanisms are deferred. Keep critical transitions short, notifications outside them, and document a lock-order policy during detailed design.

### 7.3 State ownership, synchronization boundaries and backend loss

```mermaid
flowchart LR
    subgraph Backend[Backend-owned authoritative coordination]
        Registry[Global registry: codes and capacity]
        Session[Per-session membership, permissions and lifecycle]
        Reservation[Per-session pending slot and transfer reservation]
        Registry --> Session
        Session --> Reservation
    end
    subgraph Browser[Browser-owned local state]
        Peer[Peer connection and DataChannel]
        Progress[Local progress, buffers, received bytes]
        Assembly[Assembly and receiver validation]
        Peer --> Progress --> Assembly
    end
    User[User-owned downloads and clipboard]
    Reservation <-->|Authorized messages and reported outcomes| Peer
    Assembly -->|Acknowledgement after validation| Peer
    Assembly -->|Explicit user action| User
    Backend -->|Terminal state, expiry, or authorization loss| Stop[Stop protected activity; close locally; discard incomplete data]
    Stop --> New[Require a new session after invalidation]
    Peer -->|Established transport interruption| Recovery[Backend-bounded passive recovery; preserve peer]
    Recovery -->|Authoritative bilateral Ready| Peer
    Recovery -->|Authorized advanced epoch| Replacement[Prepare one replacement peer]
```

Backend state and synchronization are separated between global registry operations and per-session transitions. Browser-reported progress/terminal state is not independent proof of content receipt. Loss detection is delayed/best effort; malicious modified clients may ignore coordinated closure.

## 8. Credential, authorization and transfer coordination/reconciliation architecture

### 8.1 Credentials and authorization

Selected candidate design: generate a cryptographically random 256-bit opaque participant credential, encode as Base64URL, and store a SHA-256 verifier server-side. Base64URL is only an encoding; SHA-256 is a one-way hash, not encryption. A uniformly random 256-bit secret has high entropy unlike a human password, so a fast verifier hash is not exposed to the same low-entropy guessing risk as password hashes. Exact verifier construction, key protection, comparison and credential format remain open.

Do not retain raw credentials unnecessarily. Keep them in browser memory only. Use an Authorization bearer header candidate for protected HTTP. Custom opaque-credential authentication is the selected candidate integration direction; exact handler/middleware remains open. SignalR needs explicit authentication/connection binding; connection IDs and groups are routing state, not authorization.

For each operation, deny by default and validate credential validity, session membership, participant permission, resource/session/transfer association and current state. Pending participants can only act on their own pending request and receive its status. On creator approval, permissions change atomically. Initial direction is to retain the credential and evaluate current server permissions on every operation. **Trade-off:** a stolen pending credential may inherit expanded permissions after approval; dynamic authorization does not prevent bearer theft. Rotation at approval is a reconsideration option, with added delivery/race/reconnect complexity.

Revoke on participant removal, expiry or session termination. Page refresh loses the in-memory credential; transparent recovery is not assumed. Exact expiry, rotation, reconnect, credential revocation propagation and connection binding are open.

If browser SignalR transport requires a credential in a query string, it can leak through URL/access logs, diagnostics, proxies and monitoring. Prefer a transport that avoids URL secrets when supported; otherwise require WSS, short credential exposure, strict log redaction, no third-party URL propagation and an explicit residual-risk review. Transport choice and reconnection behavior remain open; browser-memory storage does not prevent credential theft.

### 8.2 Credential lifecycle and per-operation authorization

```mermaid
flowchart TD
    Create[Create session and random opaque credential] --> Raw[Keep raw value in browser memory only]
    Create --> Verify[Store server-side verifier and scoped participant record]
    Raw --> Present[Present over selected secure transport]
    Present --> Check{Credential valid and unexpired?}
    Check -- No --> Deny[Deny; no state mutation]
    Check -- Yes --> Membership{Membership and current permission valid?}
    Membership -- No --> Deny
    Membership -- Yes --> Resource{Resource/session/transfer association and state valid?}
    Resource -- No --> Deny
    Resource -- Yes --> Allow[Authorize this operation]
    Pending[Pending participant] --> Restricted[Restricted pending permissions]
    Restricted --> Approve{Creator approves?}
    Approve -- No --> Revoke[Expire/revoke credential]
    Approve -- Yes --> Promote[Atomic server-side permission transition]
    Promote --> Check
    Allow --> Active[Credential remains scoped for later operations]
    Active --> Check
    Active --> Revoke
```

The diagram describes intended checks, not a selected authentication handler. Credential retention at approval means every operation must evaluate current server-side permissions; it does not neutralize theft of the bearer secret.

### 8.3 Transfer admission and reconciliation

Proposed workflow: sender requests admission; backend authorizes session/participant and atomically reserves the only slot; receiver receives the offer; receiver explicitly accepts/rejects; backend communicates the authorized decision; sender waits for consent and DataChannel readiness before sending; receiver validates metadata, cumulative limits and assembly; receiver acknowledges over WebRTC; each participant reports its own terminal observation to backend; backend reconciles only the matching reservation and releases it when safe.

| Outcome | Browser state behavior | Backend coordination behavior |
|---|---|---|
| Slot occupied | Competing offer is rejected as busy; no content starts. | Keep the existing reservation; do not admit overlapping transfer. |
| Receiver rejects or offer expires | Existing `Rejected` semantics; no content sent. | Release only the matching reservation after rejection/expiry is accepted. |
| Cancellation | Preserve local terminal state; stop and discard incomplete output where possible. | Correlate cancellation to session/transfer and release that reservation when safe. |
| Interruption or session termination | Existing local `Failed`/terminal rules apply; no automatic resume. | Mark coordination outcome, release matching slot or terminate session if safe reconciliation is impossible. |
| Receiver acknowledgement missing | Receiver may have validated/assembled; sender cannot claim success without acknowledgement. Do not invent a normative `Unconfirmed` terminal state. | Keep outcome as a reason/coordination condition; bound reconciliation and then use documented `Failed`/session termination semantics. |
| Duplicate/late terminal report | Idempotently retain local terminal state; ignore stale transfer IDs. | Deduplicate by session, transfer and authorized participant; never release a newer reservation. |
| Backend restart or terminal coordination invalidation | Stop protected activity when detected; close locally, clean incomplete output; preserve previously verified completed content as appropriate. | In-memory authority is lost; invalidate sessions and require a new session. |
| Established WebRTC transport interruption | Retain the peer during the backend-bounded passive recovery window. Do not send new content while transport is not authoritatively Ready. | Reconcile one backend recovery cycle, epoch, readiness generation and deadlines; authorize at most one replacement negotiation. Exhaustion alone does not terminate a valid logical session. |

Bounded reconciliation and possible bounded terminal-record retention are selected design directions; exact protocol, retention duration and release conditions are open. Participant-reported progress is not proof of receipt. If safe coordination cannot be restored, session termination is safer than unsafe reservation reuse. Content never passes through or is inspected by backend reconciliation.

## 9. Transfer engine, timeout/resource management and failure handling

### 9.1 File/text transfer direction

Use incremental Blob slicing into binary chunks over a reliable, ordered DataChannel. Enforce sender and receiver limits; validate metadata independently; count cumulative bytes at the receiver; assemble and validate expected byte count; acknowledge only after successful validation/assembly. Do not automatically resume or cryptographically hash files in MVP. Never auto-render or execute received files. Byte-count validation is not cryptographic integrity proof.

Experimental values for later measurement: 16 KiB chunk payload, 1 MiB outgoing high-water mark and 256 KiB low-water mark. These are unvalidated proposals, not defaults. Account for negotiated message size and protocol framing, queued DataChannel data, temporary copies, receiver assembly memory, Blob/object URL lifetime and cleanup. Chunking/backpressure do not guarantee constant memory. Exact buffer thresholds and cleanup timing remain open.

### 9.2 Timeout and resource policy

| Policy | Existing documented default | Additional candidate for documentation | Ownership/trigger still to define |
|---|---:|---:|---|
| Unused pairing code | 5 min | — | Backend from session creation; approval does not extend it. |
| Pending pairing approval | 60 sec | — | Backend from accepted pending request; releases slot if code remains valid. |
| Peer connection and DataChannel readiness | 30 sec | — | Browser connection event and backend/session timeout coordination. |
| Pending transfer approval | 60 sec | — | Backend request state; no content before consent. |
| Transfer inactivity | 60 sec from `Accepted` | — | Browser observes progress; backend sees only reports. Reset only on actual forward progress. |
| Connected-session abandonment | 24 continuous hours | — | Backend; starts only when neither approved participant has a current authenticated SignalR registration; either registration resets it; active nonterminal transfers suppress cleanup under their own deadlines. |
| Receiver verification | Unresolved | 30 sec | Candidate, configurable and unvalidated; exact start/stop event open. |
| Completion acknowledgement | Unresolved | 15 sec | Candidate, configurable and unvalidated; sender/receiver clocks and retry policy open. |
| Terminal outcome reconciliation | Unresolved | 30 sec | Candidate, configurable and unvalidated; backend bounded coordination. |
| Maximum transfer duration | Unresolved | 30 min | Candidate; affects active transfer even if forward progress continues. |

The verification, acknowledgement, reconciliation and maximum transfer-duration values above remain candidate defaults where identified as such. The 24-hour absence policy is the accepted connected-session cleanup rule, not an absolute lifetime: a healthy WebRTC-only session can still be reclaimed after 24 hours without either authenticated SignalR registration, unless a bounded nonterminal transfer remains active. Registration ownership and cleanup are synchronized so a stale disconnect cannot mark a replacement connection absent. SignalR presence does not infer WebRTC state. Backend restart still loses all in-memory sessions.

Preserve limits: two occupied participant slots, one pending pairing request, one admitted transfer, 104,857,600-byte inclusive file maximum, zero-byte files, 10,000 UTF-16 code units, 30,000 UTF-8 text payload bytes, malformed Unicode rejected. Proposed unvalidated rate defaults remain 5 session creations/minute/IP and 10 pairing attempts/minute/IP. Separate HTTP limits from SignalR invocation/message controls. Code-scoped throttling, participant/session operation limits, global capacity, proxy trust, overload handling and avoidance of permanent lockout are open/configurable. Do not invent remaining numeric limits.

### 9.3 Coordination loss and bounded recovery policy

The accepted D.5 recovery design supersedes the earlier fail-closed-only MVP decision for established transport interruptions. The backend owns transport state, negotiation epochs, readiness generations, recovery-cycle identity and deadlines. A temporary transport interruption withdraws local readiness while the current peer is retained for the bounded passive window. Recovery is successful only after the backend confirms bilateral `Ready` for the applicable cycle, epoch and readiness generation.

After passive recovery expires, one replacement peer may be created only from current backend-confirmed authorization for the active cycle, advanced epoch and readiness generation. D.5.5 adds creator-only offer initiation, joiner offer handling, exact peer-owner-bound signaling and replacement-phase readiness. The existing SignalR recovery coordinator is reused before SDP starts when signaling is unavailable; no second retry loop or competing recovery cycle is introduced. Creator ICE may be relayed after its accepted replacement offer and before the answer, while Joiner ICE remains gated on answer acceptance. Recovery exhaustion, replacement failure, or deadline expiry does not automatically close a still-valid logical session, start another cycle, or resume/replay interrupted transfers. Initial negotiation failure, authorization loss, expiry and terminal session state retain their existing cleanup behavior. Backend restart still invalidates in-memory sessions.

The bounded design preserves authorization safety but cannot guarantee transport restoration. Browser suspension, asymmetric loss, missed notifications, physical network changes and free-host restart behavior remain relevant. The backend cannot inspect peer content or prove its delivery. A modified client can ignore application cleanup instructions. No automatic transfer resume or ICE restart is introduced.

## 10. Security, privacy, deployment and zero-cost constraints

Preserve docs/06 security requirements: HTTPS/WSS production transport; DTLS WebRTC; deny-by-default per-operation authorization; independent receiver validation; safe plain-text treatment; no automatic URL navigation/fetch or file execution; rate/resource bounds; sensitive-data logging exclusions; temporary state cleanup. Keep planned controls distinct from implemented/verified controls.

No claim of malware scanning, malware-free files, forensic memory erasure, anonymity, guaranteed direct connectivity, or protection from compromised endpoints/backend or malicious recipients. Backend credential revocation does not itself terminate an established peer connection. Application-coordinated closure is best effort against modified clients.

Deploy one backend instance with in-memory state for MVP. Process restart invalidates session, pairing, participant and coordination state. Hosting sleep/recycling can have the same user-visible effect. Public free hosting quotas and relay/network availability require verification; local development/testing remains the zero-additional-cost fallback. No mandatory paid service or TURN relay.

## 11. Proposed repository layout and testing strategy

This is a future proposal only; no directories or files are created here.

```text
DropLink/
├── docs/
│   ├── 01-Project-Overview.md
│   ├── 02-PRD.md
│   ├── 03-Functional-Requirements.md
│   ├── 04-Non-Functional-Requirements.md
│   ├── 05-Use-Cases.md
│   ├── 06-Security-and-Threat-Model.md
│   └── 07-System-Architecture.md
├── backend/
│   ├── src/
│   │   ├── DropLink.Api/
│   │   ├── DropLink.Core/
│   │   └── DropLink.Infrastructure/
│   └── tests/
│       ├── DropLink.UnitTests/
│       └── DropLink.IntegrationTests/
├── frontend/
│   ├── src/{app,features,components,lib,types}/
│   └── tests/
├── .github/
├── AGENTS.md
├── .gitignore
├── README.md
└── LICENSE
```

Create folders/files only when they have content and a demonstrated purpose. Keep the six existing documentation filenames unchanged.

Candidate free testing tools: xUnit, ASP.NET Core integration testing, Vitest, React Testing Library, Playwright, axe-core, k6 and OWASP ZAP. Versions, installation, licenses and suitability must be checked during the relevant phase. No tool is installed or test run by this architecture document.

Future verification should reuse existing TC-FR-*, TC-NFR-*, TC-TH-* and TC-SEC-* placeholders. Proposed additions may use TC-ARCH-001 onward, clearly marked as future placeholders. Cover concurrency and atomic reservations, authorization and credential lifecycle, timeout races, stale messages, cleanup/restart, missing acknowledgement, receiver byte limits, backpressure, safe rendering, logging exclusions and two-browser E2E sharing. Distinguish local simulations from real-device and real-network testing; neither simulated browser runs nor emulators establish universal compatibility.

## 12. Architecture Decision Records, risks, limitations, unresolved decisions and reconsideration criteria

ADR statuses: **Existing** is a documented direction; **Selected** is approved by this architecture authorization; **Candidate** is accepted for planning but unvalidated; **Open** is deferred. Consequences and reconsideration criteria are included per record. No ADR claims implementation or verification.

| ADR | Status, context and alternatives | Decision, rationale and consequences | Traceability / future verification / reconsideration |
|---|---|---|---|
| ADR-001 Modular monolithic backend | Selected. MVP needs one authority for temporary mutable state; alternative: microservices. | Use one deployable backend divided by feature. Simpler local state and deployment; less independent scaling. | NFR-007, BR-012, BR-018; TC-ARCH-001. Reconsider if independently scalable boundaries emerge. |
| ADR-002 Pragmatic Clean Architecture principles | Selected. Need test seams without ceremony; alternatives: one undifferentiated project or strict layered framework. | Keep business rules independent of framework; use only useful boundaries. Some navigation cost; avoid abstraction for its own sake. | NFR-007; FR-001–FR-016; TC-ARCH-002. Reconsider if boundaries impede comprehension. |
| ADR-003 ASP.NET Core Web API and .NET 10 | Existing direction; alternatives: other runtime/version. | Use ASP.NET Core and .NET 10 LTS. Microsoft currently lists .NET 10 as active LTS through Nov 14, 2028 ([support policy](https://dotnet.microsoft.com/en-us/platform/support/policy)); keep current patches. Consequence: plan upgrades before support ends. | NFR-001, NFR-007, NFR-010; TC-ARCH-003. Reconsider at lifecycle/compatibility review. |
| ADR-004 React and TypeScript | Existing direction; alternatives: other UI stacks. | Retain React/TypeScript; aligns with project plan and browser UI. Requires frontend toolchain. | FR-001–FR-015, NFR-004–NFR-008; TC-ARCH-004. Reconsider if learning/product goals change. |
| ADR-005 SignalR for coordination | Existing direction; alternatives: raw WebSockets or polling. | Use authorized SignalR for realtime coordination/signaling. Must separately design auth, hub limits and reconnect; it is not an authorization boundary. | FR-004–FR-005, FR-015; NFR-001, NFR-011; SR-001, SR-002. Reconsider if operational constraints show mismatch. |
| ADR-006 WebRTC DataChannel for content | Existing direction; alternatives: backend relay. | Use reliable ordered DTLS-protected DataChannel for content. Direct paths can fail; backend cannot inspect chunks. | FR-006–FR-011; BR-024, BR-035; NFR-001, NFR-009. Reconsider only with explicit product/cost approval. |
| ADR-007 Temporary in-memory state | Existing direction; alternative: database/persistent store. | Keep session/participant/transfer coordination temporary and in memory. No DB requirement; restart invalidates active sessions. | FR-002, FR-016; BR-002, BR-012; PNFR-004. TC-ARCH-005. Reconsider if persistence becomes a separately approved need. |
| ADR-008 Opaque participant credentials | Credential separation is existing; selected candidate details: 256-bit random opaque credential, Base64URL, SHA-256 verifier, bearer header for HTTP, browser memory and server-side permissions. Alternative: accounts/JWT or rotate on approval. | Retain credential during approval; atomically update server-side permissions. Simple continuity; stolen pending bearer may inherit approval. Rotation remains reconsideration option. No local/session storage. | FR-004, FR-014–FR-016; BR-006; PNFR-001, PNFR-003; SR-001; TH-002, TH-017. TC-ARCH-006. Reconsider after handler, transport and threat review. |
| ADR-009 Backend-authoritative transfer admission | Existing approved direction; alternative: peer-only slot decisions. | Backend reserves one matching slot and coordinates decisions; cannot prove content delivery. Requires reconciliation. | FR-006–FR-010; BR-019, BR-022, BR-031–BR-033; TH-009–TH-012. TC-ARCH-007. Reconsider if backend authority cannot be made safe. |
| ADR-010 Built-in React state management | Selected initial direction; alternative: Redux/Zustand. | Use React state/context where sufficient. Lower dependency and concepts; cross-feature coordination may grow. | NFR-007; FR-005, FR-009; TC-ARCH-008. Reconsider when measured complexity warrants a store. |
| ADR-011 Single backend instance | Existing approved direction; alternative: multi-instance deployment. | Start with one instance and local volatile state. No distributed consistency; capacity and restart limitations. | BR-012, PNFR-004, NFR-010; TC-ARCH-009. Reconsider only with an approved scale requirement and state design. |
| ADR-012 No mandatory paid TURN relay | Existing product constraint; alternative: require hosted TURN. | Direct connection best effort; no paid relay dependency. Some networks will fail. | FR-015, BR-035, NFR-010; TC-ARCH-010. Reconsider only with cost/product approval. |
| ADR-013 Bounded authoritative transport recovery | Accepted D.5 decision superseding the earlier fail-closed-only text. | Retain the peer during the backend-bounded passive window; require authoritative bilateral readiness; permit peer preparation only after backend replacement authorization. Exhaustion alone does not terminate a valid logical session or replay a transfer. D.5.5 implements one replacement SDP negotiation after backend authorization. D.7 binds transfer operations to the snapshot epoch/readiness generation, retires DataChannel work on interruption, reconciles the exact active transfer, and pauses queued files. A remaining file may continue only after authoritative settlement and explicit user continuation. | FR-014–FR-016; BR-018, BR-025, BR-033; SR-001, SR-005; TC-ARCH-011. Physical-device and cross-network behavior remains to be verified. |
| ADR-014 Feature-oriented organization | Selected direction; alternative: type-only folders. | Group related session/pairing/transfer behavior. Improves locality; avoid excessive feature scaffolding. | NFR-007; TC-ARCH-012. Reconsider if navigation becomes harder. |
| ADR-015 Three production backend projects | Selected future structure; alternative: one backend project. | Use API/Core/Infrastructure with stated directions; separate test projects. More project/build setup; do not create empty folders. | NFR-007; TC-ARCH-013. Reconsider if project split adds more cost than boundary value. |
| ADR-016 Explicit synchronization and atomic transitions | Required behavior is existing; mechanism open. Alternatives: unsynchronized mutations or one broad global critical section. | Use global registry and per-session synchronization boundaries; compound operations atomic; notifications outside critical sections. Exact lock/immutable strategy remains open. | BR-008, BR-018–BR-019, BR-032–BR-033; TH-018, TH-021; TC-ARCH-014. Reconsider under contention/testing evidence. |
| ADR-017 Bounded transfer outcome reconciliation | Proposed direction; alternatives: immediate release, indefinite reservation or unsafe reuse. | Correlate terminal reports, bound reconciliation/terminal records, release only matching reservation; terminate session if safe coordination fails. Durations/protocol open. | BR-019, BR-022, BR-031–BR-033; NFR-006; TH-009–TH-012, TH-021; TC-ARCH-015. Reconsider if observed loss/race behavior warrants protocol revision. |
| ADR-018 Configurable resource and lifecycle limits | Existing bounds plus unresolved capacity; alternative: hard-code unmeasured values. | Preserve approved limits; make unspecified capacities configurable and validate them. Candidate timeout/resource values remain unvalidated and need tests. | NFR-009, NFR-011; BR-005, BR-013, BR-016–BR-027; TH-001, TH-008, TH-018–TH-022; TC-ARCH-016. Reconsider after representative testing. |

### Risks and unresolved technical decisions

- Credential verifier/key handling, Base64URL details, HTTP bearer handling, SignalR credential transport and query-string exposure mitigations, connection binding, rotation, reconnect and revocation.
- HTTP versus SignalR operation split; exact hub invocation/message controls, CORS, CSRF, WebSocket origin, CSP and production header settings.
- Global versus per-session synchronization mechanism, lock ordering, stale-object cleanup, exact linearization points and test strategy.
- Transfer reconciliation protocol, terminal-record retention, release conditions, duplicate-report behavior and safe fallback.
- Ownership/start/stop/precedence/clock handling for backend and browser timers, including the five candidate additional deadlines and absolute lifetime effects.
- Experimental chunk/buffer values, negotiated message limits, framing overhead, assembly copies, background tabs and memory constraints.
- Exact metadata/filename/message/chunk/buffer/global capacity limits, rate limits, trusted proxy configuration and overload behavior.
- Backend restart, hosting sleep/recycling, free hosting availability, real-device/browser matrix and real network coverage.
- Candidate testing-tool versions, licenses and suitability must be checked before adoption.

These questions are deferred to detailed development design. The architecture does not authorize project scaffolding or select implementation mechanisms beyond the explicit directions above.
