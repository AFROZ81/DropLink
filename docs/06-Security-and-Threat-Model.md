# DropLink — Security and Threat Model

Version: 0.1 | Status: Draft | Release: MVP 1.0

## 1. Purpose, scope and status

This document records the original planning threat model for DropLink MVP. Its threat descriptions, trust boundaries, requirements and residual risk estimates remain authoritative; the original `Planned` mitigation and future verification labels below are historical planning status, not the current implementation record. Current source evidence, automated/manual verification status and open production gates are maintained in [Security and Testing](15-Security-and-Testing.md). The PRD is the product baseline; approved FR/BR/UC documents refine its behavior. No threat score is a measured probability.

## 2. Security objectives and system overview

### 2.1 Objectives

- **Confidentiality:** protect credentials and shared content in transit and avoid permanent server-side content storage.
- **Integrity:** authorize session operations, validate received data and avoid false transfer completion.
- **Availability:** bound session, signaling and browser resource consumption and clean temporary state.
- **Privacy:** minimize retained identifiers/content and exclude secrets and content from application logs.

These objectives do not promise anonymity, protection from compromised endpoints/backend, or protection from an authorized recipient who saves or redistributes content.

### 2.2 System and data flow assumptions

Users access a React/TypeScript browser application and an ASP.NET Core API with SignalR coordination/signaling. Pairing uses a six-digit code for discovery only. Approved participants use separate proposed 256-bit cryptographically random opaque credentials. The backend is authoritative for session authorization and single-transfer admission. Content transfers directly between browsers over DTLS-protected WebRTC DataChannels when connectivity permits. The backend does not directly inspect or validate individual peer file chunks. No mandatory TURN service is assumed; direct connectivity may fail.

The initial deployment direction is a single backend instance with temporary in-memory session and participant state. Restart invalidates that state. No application database, permanent transfer history or permanent content storage is required.

## 3. Assets and data classification

| Asset/data | Classification | Handling objective |
|---|---|---|
| Participant credentials and credential verifiers | Secret/authentication material | Opaque 256-bit random credentials proposed; browser-memory storage; verifier only server-side; never log; revoke on terminal session. Verifier construction is unresolved. |
| Pairing codes and pending request IDs | Temporary sensitive coordination data | Six ASCII digits; short-lived discovery only; not authentication; do not log raw codes; expire/invalidate per BR-005, BR-013–BR-015. |
| Session membership, permissions and state | Sensitive temporary metadata | In-memory, session-scoped, deny-by-default authorization; cleared on close/expiry/restart. |
| Transfer IDs, metadata and progress | Potentially sensitive operational metadata | Scope to session; validate and minimize; avoid unnecessary filenames; backend observes admission/control state, not every peer chunk. |
| File/text content, URLs and filenames | User content, potentially sensitive | Direct peer transfer after consent; temporary browser processing; no application server persistence; no raw content logging. |
| Network/IP/connection metadata | Personal/operational data | Exposed as required by network operation; minimize collection; hosting/provider logs and retention are unresolved. |
| Diagnostics and aggregate metrics | Operational data | Sanitize; no content, credentials, codes, auth headers, private URLs or unnecessary filenames. |
| Downloaded files and clipboard contents | User-controlled data | The receiving user's browser/device controls subsequent use; DropLink does not scan or guarantee safe content. |

Temporary browser data may include buffers, object URLs and assembled files/text. Release references and object URLs when no longer needed. Do not promise forensic memory erasure. Users may retain downloaded/copied content.

## 4. Actors, assumptions and trust boundaries

### 4.1 Actors and dependencies

- **External human actors:** creator, joining participant, and after pairing, temporary sender and receiver roles.
- **External platform dependencies:** browsers, operating systems, clipboard/download facilities and the network path.
- **Internal components:** web application, API/session authorization, SignalR signaling and transfer admission/coordination.
- **Potential adversaries:** unauthenticated internet clients, malicious websites, unauthorized session participants, compromised dependencies, malicious authorized recipients and attackers controlling a browser/network endpoint.

### 4.2 Trust boundaries

1. Browser/user input to application code.
2. Browser to HTTPS/API/SignalR backend.
3. Backend authorization and temporary session/transfer state.
4. Backend signaling metadata forwarded to peer browsers.
5. Direct WebRTC DataChannel between participant browsers.
6. Received content to browser rendering, download, clipboard and local file handlers.
7. Application diagnostics to hosting/infrastructure logging providers.

Authentication of the signaling service does not establish independent peer identity beyond the application/session authorization design. An authorized recipient can read, copy, download, photograph or redistribute content.

## 5. Attack surface and entry points

Session creation and pairing-code submission; approval/rejection/withdrawal; HTTP endpoints; SignalR connection and hub invocations; session and transfer identifiers; WebRTC offer/answer/ICE signaling; transfer metadata and receiver decisions; WebRTC DataChannel chunks; filenames and shared text/URLs; clipboard/download operations; logs, deployment configuration and dependencies. WebRTC chunk enforcement is principally receiver-side; backend controls do not inspect each chunk.

## 6. Authentication, credentials and authorization

### 6.1 Credential lifecycle (proposed direction)

1. Create temporary session; issue distinct 256-bit cryptographically random opaque participant credentials.
2. Keep raw credentials in browser memory only; do not persist in localStorage/sessionStorage.
3. Submit credentials through a secure transport using a transport/encoding mechanism selected during technical design.
4. Backend validates a server-side cryptographic verifier associated with the credential and current session/participant state. Verifier construction, key handling and comparison details remain unresolved; do not store/log raw credentials.
5. Pending joiners receive only permissions needed to submit/withdraw that pending request and receive its status. Creator approval is required before approved participant authorization.
6. Scope each credential to participant, session, permissions and lifecycle state. Expire/revoke on rejection, expiry, closure, failure or cleanup. Credential rotation and transition at approval remain unresolved.
7. Reconnect behavior and middleware integration are technical design decisions. SignalR connection IDs and groups are routing/context, never sole proof of identity or authority.

### 6.2 Authorization rules

Use deny-by-default. For each protected operation, validate credential, session membership, participant permission, target resource association, current lifecycle state and request identity (including session/transfer ID) before mutation. Repeat checks on every HTTP or SignalR operation; do not infer authorization from a prior connection, group membership, client UI, pairing code or participant-reported progress. Reject stale, duplicate, cross-session and invalid-state operations idempotently where appropriate. Avoid revealing session existence to invalid pairing attempts.

| Operation | Creator | Pending joiner | Approved participant | Receiver role | Backend rule |
|---|---|---|---|---|---|
| Create session | May request | N/A | N/A | N/A | Rate/capacity checks; issue own credential. |
| Submit join / withdraw own pending request | N/A | Only own request | N/A | N/A | Valid code, one reserved slot, request/session association. |
| Approve/reject pending pairing | Own session only | No | N/A | N/A | Creator credential, matching request and `AwaitingApproval` state. |
| Exchange signaling | Own session | Pending-only scope; no peer signaling authorization | Session member | Session member | Validate credential, session, state and signaling type. |
| Admit/offer transfer | Session member | No | Session member | N/A | Backend reserves at most one active transfer; validate session and transfer association. |
| Accept/reject content | N/A | No | Session member | Current receiver for matching transfer | Validate ID, role, state, consent and metadata bounds. |
| Cancel transfer | N/A | No | Session member | Sender or receiver in current transfer | Validate ID, membership, nonterminal state; idempotent. |
| Disconnect session | Own session/participant | May withdraw own pending request only | Authorized participant | Authorized participant | Revoke/close matching session state; pending joiner cannot close session. |

This matrix is a draft behavioral model; exact operation names and credential transition details await technical design.

## 7. Transport security and control/data planes

Production website, API and SignalR communications require HTTPS/WSS. Peer content uses DTLS-protected WebRTC DataChannels. Do not implement custom cryptographic algorithms. Additional application-level encryption, independent peer identity verification and cryptographic file hashing are outside MVP unless separately approved.

Backend control plane: authenticate and authorize session operations, pairing, signaling metadata, transfer admission, consent coordination and lifecycle events. It may observe reported transfer states and coordination events but cannot directly inspect/enforce individual WebRTC chunks. Participant-reported progress/completion is untrusted input for coordination and UI status; it is not proof that bytes were received or validated. Only the receiver's local validation can establish its result, and the sender requires the correlated receiver acknowledgement before reporting success.

Peer data plane: after receiver consent and DataChannel readiness, browsers exchange file/text content directly. Receiver independently validates metadata, message type, transfer ID, chunk/message sizes, cumulative bytes and assembled output. Sender identity and transport encryption do not remove this requirement.

Backend credential revocation does not automatically close an already established WebRTC connection. Application-coordinated closure should signal peers to close DataChannels/peer connections and discard temporary output. A malicious modified client may ignore a closure request; a backend cannot guarantee termination of a peer connection it does not control. Session closure must prevent new backend-authorized operations and transfer admission even if an existing peer connection lingers.

## 8. Input validation and content safety

- Validate untrusted values at every applicable boundary: HTTP/API, SignalR, session/transfer coordination and receiving browser.
- Pairing code: exactly six ASCII digits; short-lived; never sole authentication.
- Validate identifiers, message types, session/transfer association, state transitions and cumulative received byte counts.
- Preserve file limit 104,857,600 bytes inclusive and valid zero-byte files. Enforce on sender and receiver.
- Preserve text limits: 10,000 UTF-16 code units and 30,000 UTF-8 payload bytes excluding protocol envelope; reject malformed Unicode and validate consistently on both clients.
- Bound metadata, filename lengths, signaling/control messages, individual chunks/messages and receiver buffers. Exact bounds and schemas remain unresolved; never accept unbounded values pending finalization.
- Normalize/restrict unsafe filenames to prevent path/control-character hazards; exact policy is technical design.
- Treat text/URLs as plain text; do not execute HTML/scripts, navigate to URLs or fetch them automatically.
- Do not automatically execute or render received files as active content. Treat downloads as untrusted user content. No malware scanning or malware-free guarantee is made.
- Receiver rejection prevents content transfer. Malformed/excessive content fails safely and partial output is discarded.

## 9. Rate limiting and resource protection

Proposed configurable, unvalidated HTTP defaults: five session creations per minute per source IP; ten pairing attempts per minute per source IP. Add configurable code-scoped pairing protection and avoid permanent code lockouts that enable denial of service. HTTP limits do not constrain SignalR hub invocations; separately bound SignalR connections, invocation rates and message sizes. Also define participant/session operation limits, one pending pairing request per session, backend-authoritative one-transfer admission and global active-session capacity. Configure trusted proxies before using source IP for policy decisions. Exact limits and capacity are unresolved; graceful overload should fail closed for protected operations while returning meaningful non-sensitive errors.

Bound long-running resource use with existing pairing, connection, recovery, transfer and 24-hour continuous SignalR-absence cleanup rules. Connected sessions have no ordinary inactivity or absolute lifetime; an active nonterminal transfer suppresses absence cleanup only under its own bounded deadlines. SignalR presence is authenticated registration state and must not be treated as WebRTC status. Use chunking, bounded buffers and backpressure; heartbeats do not count as transfer progress. Release buffers/object URLs/session state when no longer required. Browser resource limits and background-tab behavior need testing.

## 10. Privacy, lifecycle and logging

No permanent server-side content storage, permanent transfer history or required database. Temporary session, participant, credential-verifier and transfer coordination state is in memory for initial MVP; backend restart invalidates it. Do not intentionally persist raw signaling payloads. No localStorage/sessionStorage for credentials under the accepted direction. Do not log raw credentials, pairing codes, authentication headers, shared text, file content, private URLs or unnecessary filenames. Sanitized diagnostics and non-sensitive aggregate metrics are permitted.

Minimize IP and network metadata. Network peers may observe connectivity metadata required by WebRTC; hosting providers may retain access/network logs according to policies that are not yet reviewed. Operational log locations and retention periods remain unresolved. No guarantee of anonymity or forensic memory erasure is made. Downloads and copied text leave DropLink's control at the user's discretion.

## 11. Browser and application security controls

The following are planned review areas, not selected framework implementations: broken object-level authorization checks; XSS-safe text handling and file presentation; CSRF analysis based on eventual credential transport; restrictive CORS; WebSocket origin validation; Content Security Policy; production security headers; secure non-sensitive errors; secret management; dependency inventory/update review; least privilege; defense in depth; fail-secure authorization; replay/duplicate/stale-event handling. Exact policies and framework settings remain unresolved. Do not introduce JWT, ASP.NET Core Identity, OAuth or permanent accounts without a justified requirement.

## 12. Threat model method and risk model

Threats use STRIDE categories: **S**poofing, **T**ampering, **R**epudiation, **I**nformation disclosure, **D**enial of service and **E**levation of privilege. A threat may have multiple categories.

Risk score = likelihood × impact. Both scales run from 1 (lowest) to 5 (highest). Bands: 1–4 Low, 5–9 Medium, 10–15 High, 16–25 Critical. Scores are engineering estimates based on the stated unauthenticated exposure, asset value, existing controls in the design and plausible abuse; they are not measured probabilities. Inherent risk is before proposed mitigations. Residual risk is an estimate assuming planned mitigations are implemented effectively; it is not verified. Mitigations are marked **Planned** unless already an existing product requirement; none is marked verified here.

**Likelihood scale:** 1 Unlikely under stated assumptions; 2 Possible but requires meaningful access/conditions; 3 Plausible with ordinary internet access or common failure; 4 Likely without specific controls; 5 Expected/repeated at exposed scale.

**Impact scale:** 1 Negligible inconvenience; 2 limited user/session impact; 3 material single-user/session compromise or disruption; 4 significant content/privacy impact or broad service degradation; 5 severe systemic compromise, extensive disclosure or loss of core service.

## 13. STRIDE threat register

At document creation, verification IDs were future placeholders and mitigation status was `Planned`. Preserve those historical estimates and assumptions; consult [Security and Testing](15-Security-and-Testing.md) for current evidence and do not infer that every threat is fully verified. Residual scores are estimates, not measured probabilities.

| ID | STRIDE | Asset / entry / scenario and preconditions | Impact | L×I inherent | Planned mitigations | Related requirements | Future verification | Residual estimate/status |
|---|---|---|---|---:|---|---|---|---|
| TH-001 Pairing-code guessing | S, D | Session access; join endpoint. Attacker guesses six-digit codes; requires exposed join flow and insufficient throttling. | Unauthorized request/approval nuisance or session discovery. | 4×4=16 Critical | Secure random codes, short expiry, no detail disclosure, per-IP and code-scoped limits, explicit creator approval. | FR-003–FR-004, FR-013, NFR-011; BR-003–BR-010, BR-013 | TC-TH-001-01 guessing/expiry; TC-TH-001-02 throttling | 2×3=6 Medium; Planned |
| TH-002 Participant impersonation | S, E | Session authority; credential/signaling boundary. Attacker claims a participant role; requires stolen/guessed credential or authorization flaw. | Unauthorized session control/content access. | 3×5=15 High | Separate 256-bit opaque credentials, server verifier, scoped deny-by-default per-operation checks, memory-only client storage. | FR-004, FR-014–FR-016; NFR-001, NFR-012; BR-006, BR-010 | TC-TH-002-01 credential/role spoofing | 2×4=8 Medium; Planned |
| TH-003 Unauthorized signaling | S, T, E | Signaling control plane; SignalR/HTTP operations. Caller sends offers, ICE or state changes without current authorization. | Connection manipulation or unauthorized peer access. | 4×4=16 Critical | Validate credential, membership, permission, resource and state on every invocation; connection IDs/groups not authority. | FR-004–FR-005, FR-015; BR-006, BR-010, BR-032 | TC-TH-003-01 unauthorized hub operations | 2×3=6 Medium; Planned |
| TH-004 Oversized incoming content | T, D | Receiver memory; DataChannel. Peer sends excess bytes or chunks; receiver validation is bypassed/incorrect. | Browser memory exhaustion, partial/corrupt output. | 4×4=16 Critical | Independent receiver metadata, chunk and cumulative-byte checks; exact file limit; bounded buffers/backpressure; fail and discard. | FR-006, FR-009, FR-011, NFR-009; BR-020–BR-022, BR-030 | TC-TH-004-01 boundary/excess input | 2×3=6 Medium; Planned |
| TH-005 Malicious shared text/XSS | T, E | Rendering boundary; text contains markup/script/URL payload. | Script execution, UI manipulation or user redirection. | 3×4=12 High | Plain-text rendering; no script execution, auto-navigation or fetch; context-safe presentation. | FR-007, FR-012; BR-027–BR-029 | TC-TH-005-01 inert text cases | 1×3=3 Low; Planned |
| TH-006 Unsafe filenames | T | Metadata/download boundary; crafted path/control characters reach UI or download handling. | Confusing display, path misuse or unsafe local handling. | 3×3=9 Medium | Bound length; normalize/restrict path separators and controls; safe display/download name. | FR-006, FR-011; BR-021, BR-037 | TC-TH-006-01 filename cases | 2×2=4 Low; Planned |
| TH-007 Sensitive data in logs | I | Application/hosting logs; errors or telemetry capture credentials, codes, content or URLs. | Credential compromise or privacy disclosure. | 3×4=12 High | Explicit logging exclusions, sanitization, diagnostic review, restricted log access and retention decision. | FR-015; NFR-012; BR-006, BR-010 | TC-TH-007-01 synthetic log inspection | 1×4=4 Low; Planned |
| TH-008 Excessive session creation | D | Create-session endpoint; automated source consumes session capacity. | Resource exhaustion and service unavailability. | 4×4=16 Critical | Proposed 5/min/IP default, global capacity, operation limits, trusted proxy setup, graceful overload. | FR-002, FR-016; NFR-011; BR-011–BR-012 | TC-TH-008-01 rate/capacity abuse | 2×3=6 Medium; Planned |
| TH-009 Stalled transfers | D | Transfer/session resources; peer stops forward progress or holds accepted slot. | Slot and browser resources remain occupied. | 3×3=9 Medium | 60-second inactivity from Accepted, reset only on forward progress; bounded verification/ack waits; release slot and cleanup. | FR-009–FR-010, FR-016; BR-019, BR-026, BR-033 | TC-TH-009-01 stall and cleanup | 2×2=4 Low; Planned |
| TH-010 Duplicate or stale events | T, R | Session/transfer state; replayed/late approval, cancel, completion or signaling event. | Invalid state changes, duplicate transfer or misleading outcome. | 3×4=12 High | Session/request/transfer IDs, state-transition guards, idempotency, terminal state immutability. | FR-005, FR-008–FR-010, FR-015; BR-022, BR-025, BR-032–BR-033 | TC-TH-010-01 replay/race cases | 2×3=6 Medium; Planned |
| TH-011 Cross-session access | S, T, E | Session and transfer objects; attacker substitutes IDs or reuses credentials across sessions. | Unauthorized signaling/content coordination. | 3×5=15 High | Per-operation membership/resource association/state validation; unguessable credential; no ID-only authority. | FR-004–FR-005, FR-014–FR-016; BR-006, BR-010, BR-022 | TC-TH-011-01 cross-session object access | 1×5=5 Medium; Planned |
| TH-012 False transfer completion | T, R | Completion state; sender reports queued bytes as delivered or accepts forged completion. | User believes content arrived when incomplete/corrupt. | 3×4=12 High | Receiver validates/assembles, explicit acknowledgement; sender success only after acknowledgement; bound waits. | FR-009–FR-011; NFR-006; BR-030–BR-033 | TC-TH-012-01 missing/forged ack | 1×4=4 Low; Planned |
| TH-013 Compromised dependencies | T, E | Build/deployment supply chain; malicious or vulnerable package/build tooling enters application. | Code execution, credential/content compromise. | 2×5=10 High | Minimize dependencies, review provenance/advisories, update process, lock and inspect dependency graph during technical design. | NFR-007, NFR-010; PNFR-001 | TC-TH-013-01 dependency inventory/review | 2×4=8 Medium; Planned |
| TH-014 Network metadata exposure | I | Peer/network/provider boundary; IP addresses, timing or connection metadata visible to peers/providers. | Privacy or location inference. | 4×3=12 High | Explain connectivity exposure; minimize collection/logging; review ICE/TURN and provider retention; do not promise anonymity. | FR-005, FR-015; NFR-001–NFR-002, NFR-012; BR-024, BR-035 | TC-TH-014-01 data-flow/privacy review | 3×3=9 Medium; Planned |
| TH-015 Malicious file contents | T, E | Download/browser/OS file handler; authorized sender supplies harmful content. | User/device compromise if opened or executed. | 3×5=15 High | Treat as untrusted; do not execute or actively render; safe filename; user-controlled download and clear handling. No malware scan/guarantee. | FR-006, FR-011, FR-015; BR-021, BR-037 | TC-TH-015-01 file presentation review | 2×5=10 High; Planned |
| TH-016 Signaling backend compromise | S, T, I, E | Backend/control plane; attacker or malicious operator controls service. | Credential/session manipulation, metadata disclosure, peer coordination abuse. | 2×5=10 High | Limit secrets/logging, least privilege, secure deployment/dependency review; explicitly acknowledge trust. No claim of protection from compromised backend. | FR-004–FR-005, FR-015–FR-016; NFR-001, NFR-012; BR-006, BR-024 | TC-TH-016-01 threat-boundary/security review | 2×5=10 High; Planned |
| TH-017 Credential theft/replay | S, E, I | Credential memory/transport/log boundary; attacker obtains or replays participant credential. | Participant impersonation until expiry/revocation. | 3×5=15 High | 256-bit random opaque credentials, HTTPS, memory-only storage, server-side verifier, no logging, scope/expiry/revocation; rotation and reconnect open. | FR-004, FR-014–FR-016; NFR-001, NFR-012; BR-006 | TC-TH-017-01 replay, expiry, revocation | 2×4=8 Medium; Planned |
| TH-018 Pending-request abuse | S, D | Pairing request boundary; attacker reserves capacity or floods creator prompts. | Legitimate join blocked or creator harassed. | 4×3=12 High | One pending request per session, atomic reservation, withdrawal/rejection timeout release, rate limits, no permanent lockout. | FR-004, FR-013, FR-015; NFR-011; BR-008–BR-014 | TC-TH-018-01 pending capacity abuse | 2×2=4 Low; Planned |
| TH-019 Malicious signaling payload | T, D, E | HTTP/SignalR signaling parser; malformed/oversized offer, ICE or control data. | Parser/resource failure, state confusion or unauthorized behavior. | 3×4=12 High | Validate type/schema/size, authorize every operation, bound invocation/message sizes, fail securely. | FR-004–FR-005, FR-015; NFR-011; BR-010, BR-032 | TC-TH-019-01 malformed signaling | 2×3=6 Medium; Planned |
| TH-020 Receiver browser resource exhaustion | T, D | Browser buffers/assembly; peer sends high-rate valid-looking chunks or many allocations. | Tab crash, device slowdown or loss of incomplete content. | 4×4=16 Critical | Cumulative byte limits, bounded chunk/buffer sizes, backpressure, one transfer, inactivity and cleanup. Numeric buffer limits unresolved. | FR-006, FR-009–FR-011, FR-016; NFR-009; BR-019–BR-026 | TC-TH-020-01 memory/backpressure | 2×3=6 Medium; Planned |
| TH-021 Session lifecycle race | T, R, E | Session/transfer state; concurrent expiry, disconnect, approval, cancellation or completion. | Closed state reopened, slot leak or unauthorized late operation. | 3×4=12 High | Explicit transitions, IDs, idempotent operations, terminal immutability; fail nonterminal transfers on parent terminal; atomic decisions deferred to design. | FR-004–FR-005, FR-010, FR-013–FR-016; BR-018, BR-025, BR-032–BR-033 | TC-TH-021-01 lifecycle race matrix | 2×3=6 Medium; Planned |
| TH-022 Rate-limit bypass/overload | D | HTTP, SignalR and proxy boundary; attacker bypasses per-IP controls or floods invocations. | Session/signaling capacity exhausted. | 4×4=16 Critical | Separate HTTP and SignalR limits, trusted proxy configuration, global capacity, graceful overload, operation limits. Values unresolved. | FR-002–FR-004, FR-015; NFR-011 | TC-TH-022-01 bypass/overload | 2×3=6 Medium; Planned |
| TH-023 Malicious authorized recipient | I, T | Peer/user boundary; approved recipient saves, redistributes or misuses received data. | Content disclosure beyond sender intent. | 3×4=12 High | Explicit consent, clear sharing UX and data minimization. Cannot technically prevent copying after receipt; residual risk accepted by product model. | FR-008, FR-011–FR-012; BR-009, BR-023, BR-029 | TC-TH-023-01 consent/privacy review | 3×4=12 High; Planned |

Risk ratings should be reviewed when architecture, deployment exposure, credentials, rate limits and browser resource bounds are decided. Residual estimates are not acceptance approvals.

## 14. Required Mermaid diagrams

### 14.1 System context and security trust boundaries

```mermaid
flowchart LR
    User[Creator / joiner / sender / receiver]
    Browser[Browser application and local APIs]
    Backend[ASP.NET Core API and SignalR]
    Peer[Other participant browser]
    Network((Internet / network path))
    HostLogs[Hosting and infrastructure logs]
    User --> Browser
    Browser -->|HTTPS / WSS: credentials and control| Backend
    Backend -->|Authorized signaling metadata| Browser
    Browser <-->|DTLS WebRTC DataChannel: content after consent| Peer
    Browser <-->|Network metadata / connectivity| Network
    Backend -->|Operational diagnostics subject to retention policy| HostLogs
    subgraph TB1[Trust boundary: user input to browser]
        User
    end
    subgraph TB2[Trust boundary: application to backend]
        Browser
        Backend
    end
    subgraph TB3[Trust boundary: direct peer content]
        Peer
    end
```

### 14.2 Control-plane and data-plane communication

```mermaid
sequenceDiagram
    actor Sender
    actor Receiver
    participant SB as Sender browser
    participant BE as Backend control plane
    participant RB as Receiver browser
    participant DC as WebRTC DataChannel
    Sender->>SB: Select content
    SB->>BE: Authenticated transfer admission request and metadata
    BE->>BE: Authorize; reserve one transfer slot
    BE-->>RB: Offer metadata and transfer ID
    Receiver->>RB: Explicit accept
    RB->>BE: Authorized consent decision
    BE-->>SB: Consent coordination
    Note over SB,DC: Wait for consent and DataChannel readiness
    SB->>DC: Content chunks after both guards pass
    DC-->>RB: Peer content chunks
    RB->>RB: Independently validate and assemble
    RB->>DC: Completion acknowledgement after validation
    DC-->>SB: Peer acknowledgement
    Note over BE: Backend coordinates and observes reported state; it does not inspect or verify individual WebRTC chunks
```

### 14.3 Credential issuance, validation and revocation lifecycle

```mermaid
stateDiagram-v2
    [*] --> Issued: create temporary session / 256-bit random opaque credential
    Issued --> InMemory: store in browser memory; server retains verifier
    InMemory --> Presented: send over secure transport
    Presented --> Authorized: verifier valid and session/participant active
    Presented --> Denied: invalid, expired, revoked or out of scope
    Authorized --> Authorized: per-operation checks pass
    Authorized --> Revoked: session close, expiry, failure or explicit revocation
    InMemory --> Revoked: local session ends / clear reference
    Denied --> [*]
    Revoked --> [*]
```

The credential transport, verifier construction, rotation, approval transition and reconnect behavior remain unresolved; this diagram expresses lifecycle intent only.

### 14.4 Authorization decision workflow

```mermaid
flowchart TD
    A[Protected HTTP or SignalR operation] --> B{Credential valid and unexpired?}
    B -- No --> X[Deny; safe response; no state change]
    B -- Yes --> C{Session membership and participant state valid?}
    C -- No --> X
    C -- Yes --> D{Permission allows operation?}
    D -- No --> X
    D -- Yes --> E{Resource/session/transfer IDs belong together?}
    E -- No --> X
    E -- Yes --> F{Current state permits transition?}
    F -- No --> X
    F -- Yes --> G[Perform authorized operation idempotently]
    G --> H[Return minimal result; sanitized diagnostics only]
```

### 14.5 Data lifecycle and cleanup

```mermaid
flowchart TD
    A[Create temporary session] --> B[In-memory session, participant and verifier state]
    B --> C[Approved pairing and temporary transfer metadata]
    C --> D[Content remains in sender/receiver browser memory]
    D --> E[Receiver validates and assembles]
    E --> F[User may download file or copy text]
    B --> G{Close, expiry, failure or backend restart?}
    C --> G
    D --> H[Release buffers and object URLs when no longer needed]
    E --> H
    G --> I[Revoke credentials and clean temporary session/transfer state]
    H --> J[User-controlled local content may persist outside DropLink]
    I --> K[No application permanent content/history storage]
```

### 14.6 Threat mitigation and security verification workflow

```mermaid
flowchart LR
    Threat[Threat register and STRIDE scenario] --> Req[Linked FR / NFR / BR requirement]
    Req --> Control[Planned mitigation and owner/design decision]
    Control --> Test[Future verification case placeholder]
    Test --> Result{Implemented and verified?}
    Result -- No --> Open[Remain planned; release gate open as applicable]
    Result -- Yes --> Review[Record evidence and reassess residual risk]
    Review --> Residual[Residual risk estimate; approval decision]
```

## 15. Security release gates and verification plan

The following are the original proposed release-blocking checks. Their identifiers and required evidence are unchanged. Current local, pending and production status is recorded in [Security and Testing](15-Security-and-Testing.md); this planning table by itself is not evidence of completion.

| Gate | Required future evidence | Placeholder |
|---|---|---|
| Unauthorized session/cross-session access | Invalid credentials, wrong membership/resource IDs and stale states are denied. | TC-SEC-001 |
| Unauthorized signaling | Hub/API operations reject unauthorized types, participants and states; connection IDs/groups alone fail authorization. | TC-SEC-002 |
| Credential lifecycle | Expiry/revocation blocks new backend operations; reconnect/approval behavior is specified and checked. | TC-SEC-003 |
| Pairing code | Guessing controls, expiry, invalidation and generic invalid-code responses work as specified. | TC-SEC-004 |
| Untrusted content | Text is inert; URLs are not fetched/navigated; files are not auto-executed/rendered. | TC-SEC-005 |
| Receiver input enforcement | Receiver independently rejects excessive size, malformed metadata/messages and cumulative-byte overflow. | TC-SEC-006 |
| Rate/resource protection | HTTP and SignalR limits, capacity, pending reservation, buffers and overload cleanup are checked. | TC-SEC-007 |
| Logging exclusions | Synthetic credentials, codes, headers and content do not appear in application logs. | TC-SEC-008 |
| Accurate completion | Loss, forgery, cancellation race and partial transfer do not create false sender success. | TC-SEC-009 |
| Cleanup | Expiry, disconnect, failure and restart invalidate temporary state and release resources. | TC-SEC-010 |
| Encrypted production communication | HTTPS/WSS and DTLS WebRTC transport are configured and inspected. | TC-SEC-011 |
| Release security review | No unresolved release-blocking security defects; residual risks documented and reviewed. | TC-SEC-012 |

Release criteria also depend on the PRD browser/network matrix and operational deployment decision. Paid relay infrastructure is not mandatory. Free hosting/relay availability is not guaranteed.

## 16. Traceability

Threat rows reference relevant FR/NFR/BR IDs directly. The following cross-cutting security requirements are proposed with new non-conflicting identifiers; they do not alter existing IDs:

| Proposed security requirement | Summary | Threat / product trace |
|---|---|---|
| SR-001 | Authenticate every protected operation with scoped credential and validate membership, permission, resource association and state. | TH-002, TH-003, TH-011, TH-017; FR-004, FR-014–FR-016; BR-006, BR-010, BR-022, BR-032. |
| SR-002 | Pairing code is discovery only; rate-limit attempts and protect pending capacity. | TH-001, TH-008, TH-018, TH-022; FR-003–FR-004, FR-013; NFR-011; BR-003–BR-014. |
| SR-003 | Validate bounded metadata and content independently at receiver; enforce cumulative limits. | TH-004, TH-006, TH-019–TH-020; FR-006–FR-011; NFR-009; BR-020–BR-030, BR-037. |
| SR-004 | Keep content out of permanent application storage/logs and minimize credential/metadata exposure. | TH-007, TH-014, TH-016–TH-017; NFR-002, NFR-012; BR-002, BR-006, BR-034. |
| SR-005 | Require receiver-confirmed completion and immutable, correlated transfer lifecycle handling. | TH-009–TH-012, TH-021; FR-008–FR-010, FR-014–FR-016; NFR-006; BR-025–BR-033. |
| SR-006 | Use secure production transport and document endpoint/backend trust limits. | TH-013–TH-016, TH-023; NFR-001, NFR-010; BR-024, BR-035. |

Future `TC-TH-*`, `TC-NFR-*` and `TC-SEC-*` identifiers are planning placeholders only. Existing PRD acceptance criteria AC-001–AC-010 remain unchanged; threat/security verification supplements rather than replaces them.

## 17. Residual risks, non-goals and unresolved decisions

### 17.1 Explicit non-goals and residual risks

- No protection guarantee against a compromised signaling backend, compromised browser/device or malicious authorized recipient.
- No malware scanning or guarantee files are safe; no automatic execution/rendering of active content.
- No guaranteed anonymity, direct connectivity, or protection from all network metadata exposure.
- Backend credential revocation does not itself terminate an established WebRTC peer connection; malicious modified clients can ignore coordinated close requests.
- No forensic memory-erasure guarantee. User downloads/copies can persist outside the application.
- Cryptographic file hashing, automatic transfer resumption, custom application-layer cryptography and mandatory paid TURN are outside MVP.
- Hosting/provider logs may contain network metadata; their access and retention are not controlled by application requirements yet.

### 17.2 Day 5 technical design questions

- Credential transport/encoding, verifier construction and protection, rotation, pending-to-approved transition, expiry, revocation and reconnect semantics.
- Authentication middleware and per-operation authorization integration without relying on connection/group identity.
- Exact HTTP and SignalR limits, trusted proxy configuration, code-scoped throttling, participant/session limits and global capacity.
- Metadata schemas, filename policy, message/chunk/buffer bounds and safe receiver-side backpressure.
- Backend transfer-slot admission, simultaneous offers, release semantics and reconciliation when peers observe different terminal outcomes.
- Whether and how transfer inactivity is observed when content travels peer-to-peer; backend cannot verify each chunk. Define treatment of participant-reported progress and malicious clients.
- Completion acknowledgement channel, bounded timeout values, status reconciliation and behavior after session closure.
- Coordinated peer-connection closure after credential revocation/session termination and limits against modified clients.
- Maximum transfer duration, verification timeout and completion acknowledgement timeout.
- CORS, CSRF applicability, WebSocket origin validation, CSP, security headers, secrets management, dependency security and least-privilege deployment settings.
- Operational/hosting log sources, retention, IP handling, incident response and aggregate metrics.
- Browser/version matrix, real-device availability, background-tab behavior and accessibility verification scope.
- Threat likelihood/impact ratings and residual estimates should be revisited after architecture, deployment exposure and mitigations are designed.

No framework-specific security architecture is selected here. These questions are reserved for the next technical design phase.
