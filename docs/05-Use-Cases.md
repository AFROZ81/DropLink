# DropLink — Use Cases and System Workflows

Version: 0.1 | Status: Draft | Release: MVP 1.0

## 1. Scope and actor conventions

These use cases refine PRD FR-001 through FR-016. A **creator** is the user who creates a session; a **joiner** requests access. After pairing, **sender** and **receiver** are temporary per-transfer roles and can switch. External actors are people. Browser APIs, WebRTC/network and clipboard/download facilities are external platform dependencies. The application, signaling service, session/transfer managers and timers are internal system participants; timer expirations and connection events are system-triggered workflows, not external actors. Direct WebRTC content transport is distinguished from backend signaling throughout.

Priority, validation defaults, detailed business rules and state definitions are in [03-Functional-Requirements.md](03-Functional-Requirements.md). Business rule references below use its BR catalogue.

## 2. Actor and use-case overview

```mermaid
flowchart LR
    Creator[Creator / User]
    Joiner[Joiner / User]
    Sender[Sender role]
    Receiver[Receiver role]
    Browser[Browser / Clipboard / Download]
    System[Internal system workflows]
    Network((WebRTC network))
    Creator --> UC1([UC-001 Create sharing session])
    Joiner --> UC2([UC-002 Join sharing session])
    Creator --> UC3([UC-003 Approve or reject pairing])
    UC2 --> UC3
    UC3 --> UC4([UC-004 Establish peer connection])
    Network --> UC4
    Sender --> UC5([UC-005 Send file])
    Sender --> UC7([UC-007 Send text or link])
    Receiver --> UC6([UC-006 Accept or reject transfer])
    UC5 --> UC6
    UC7 --> UC6
    Sender --> UC8([UC-008 Monitor transfer progress])
    Receiver --> UC8
    Sender --> UC9([UC-009 Cancel transfer])
    Receiver --> UC9
    Receiver --> UC10([UC-010 Download received file])
    Browser --> UC10
    Receiver --> UC11([UC-011 Copy received text])
    Browser --> UC11
    Creator --> UC12([UC-012 Disconnect session])
    Joiner --> UC12
    System --> UC13([UC-013 Handle session expiration])
    System --> UC14([UC-014 Handle connection failure])
```

## 3. Use cases

### UC-001 — Create sharing session
- **Primary actor:** Creator.
- **External dependencies:** Browser capabilities.
- **Internal participants:** Session manager and expiry timer.
- **Goal:** Start a temporary share session and obtain a pairing code.
- **Trigger:** Creator selects “Create session.”
- **Preconditions:** Application is available; no registration required; creation is not rate-limited.
- **Main success flow:** 1. System validates capability/rate limit. 2. Creates temporary session and separate secure credentials. 3. Generates unique six-digit code using secure randomness and bounded collision retry. 4. Starts five-minute unused-code timer. 5. Displays code and `WaitingForPeer` status.
- **Alternative flows:** Collision retries succeed; user may leave before a peer joins, leading to UC-012.
- **Exception flows:** Rate limit returns a non-sensitive error. If allocation or code generation fails, remove partial session/credentials and issue no usable code; bounded collision retries then fail safely.
- **Postconditions:** Session exists temporarily in memory; no content or permanent history stored.
- **Related requirements:** FR-001, FR-002, FR-003, FR-005, FR-015.
- **Related business rules:** BR-001–BR-006, BR-011–BR-012.
- **Acceptance criteria:** User can create a session without registration and sees a unique six-digit code and expiry/status; code alone cannot authenticate operations.

### UC-002 — Join sharing session
- **Primary actor:** Joiner.
- **Secondary actors:** Creator.
- **Internal participants:** Signaling service and session manager.
- **Goal:** Request to join the creator's temporary session.
- **Trigger:** Joiner submits a pairing code.
- **Preconditions:** Application is available; code input can be submitted.
- **Main success flow:** 1. System validates six-digit format and rate limit. 2. Looks up an active unexpired code without disclosing session detail. 3. Atomically reserves the second-device slot. 4. Creates pending request and starts 60-second approval timer without extending code expiry. 5. Notifies creator and shows joiner pending status.
- **Alternative flows:** A current pending request already holds capacity: reject competing join as unavailable. Creator declines (UC-003) or unapproved joiner withdraws their request; release the slot if code remains valid. Withdrawal does not close the session.
- **Exception flows:** Malformed, invalid, expired or unauthorized request receives generic rejection. If code expires while pending, request is rejected and session expires.
- **Postconditions:** Either one pending request reserves capacity or no session detail/capacity is exposed.
- **Related requirements:** FR-001, FR-003, FR-004, FR-013, FR-015.
- **Related business rules:** BR-003–BR-010, BR-013–BR-014.
- **Acceptance criteria:** Only a valid code creates a pending request; concurrent requests cannot reserve the same slot; approval timer does not extend code validity.

### UC-003 — Approve or reject pairing
- **Primary actor:** Creator.
- **Secondary actors:** Joiner.
- **Internal participants:** Session manager and approval timer.
- **Goal:** Decide whether the requesting device may join.
- **Trigger:** Creator receives a pairing request.
- **Preconditions:** Session is `AwaitingApproval`; request matches its session and is still pending.
- **Main success flow:** 1. Creator reviews available request context. 2. Creator approves. 3. System verifies code has not expired and request remains valid. 4. System immediately invalidates code and enters `Connecting`. 5. Both users see connecting status; UC-004 begins.
- **Alternative flows:** Creator rejects or unapproved joiner withdraws; system releases reserved slot and returns to `WaitingForPeer` if code remains valid.
- **Exception flows:** Approval arrives after rejection, timeout or code expiry: ignore/reject idempotently. Approval timeout after 60 seconds releases slot if code remains valid; otherwise expires session.
- **Postconditions:** Approved request proceeds to connection; rejected/expired request cannot authorize signaling.
- **Related requirements:** FR-004, FR-005, FR-013, FR-015, FR-016.
- **Related business rules:** BR-006–BR-009, BR-013–BR-016, BR-032.
- **Acceptance criteria:** No connection authorization occurs without creator approval; rejection/timeout releases capacity only while code remains valid; successful approval invalidates code immediately.

### UC-004 — Establish peer connection
- **Primary actor:** System workflow triggered by approved pairing.
- **Secondary actors:** Creator and joiner.
- **External dependencies:** WebRTC-capable browsers and network.
- **Internal participants:** Signaling service and session manager.
- **Goal:** Establish an authenticated encrypted peer connection for sharing.
- **Trigger:** Pairing is approved.
- **Preconditions:** Session is `Connecting`; separate credentials authorize signaling; pairing code has been invalidated.
- **Main success flow:** 1. Browsers exchange session-scoped offer/answer and ICE signaling through backend. 2. Browsers establish encrypted WebRTC peer connection and open DataChannel. 3. Only then does the system enter `Connected` and display connection-ready status.
- **Alternative flows:** Network path succeeds directly when conditions permit.
- **Exception flows:** Unauthorized or stale signaling is rejected. If the authenticated peer connection and DataChannel are not both ready within 30 seconds, or irrecoverable failure occurs, terminate session as `Failed`; users must create a new session. No paid relay is required.
- **Postconditions:** Connected peers may offer content; signaling backend has not received direct-mode file content.
- **Related requirements:** FR-004, FR-005, FR-014–FR-016.
- **Related business rules:** BR-006, BR-015–BR-018, BR-024, BR-035.
- **Acceptance criteria:** Only credential-authorized peers signal; direct WebRTC content path is not depicted or treated as backend content transfer; connection failure is reported within the configured timeout policy.

### UC-005 — Send file
- **Primary actor:** Sender (temporary role).
- **Secondary actors:** Receiver.
- **External dependencies:** Browser file picker and WebRTC DataChannel.
- **Internal participants:** Backend transfer admission service and transfer manager.
- **Goal:** Offer and transfer one valid file.
- **Trigger:** Sender selects a file and chooses send.
- **Preconditions:** Session connected; no active transfer; one sender role is active for this transfer.
- **Main success flow:** 1. Sender client validates metadata and size ≤100 MiB, including zero-byte allowance. 2. Backend authoritatively admits one offer and reserves the active-transfer slot; competing offers are rejected as busy. 3. System assigns/correlates transfer ID and sends metadata offer. 4. Receiver runs UC-006. 5. Only after consent and DataChannel readiness, sender transmits chunks directly over WebRTC DataChannel. 6. Receiver validates and assembles content, then acknowledges completion. 7. File download is a separate user action; UC-008 monitors.
- **Alternative flows:** Receiver rejects; sender cancels with UC-009; valid zero-byte file proceeds directly to verification/assembly.
- **Exception flows:** Invalid metadata/size, competing offer, interruption, unexpected data or transfer inactivity fails without successful partial delivery; no automatic resumption.
- **Postconditions:** Transfer reaches a terminal state; server does not persist file content or history.
- **Related requirements:** FR-005, FR-006, FR-008–FR-011, FR-015.
- **Related business rules:** BR-019–BR-026, BR-030–BR-037.
- **Acceptance criteria:** Backend admits at most one active transfer; no bytes are sent before receiver acceptance and DataChannel readiness; sender success requires acknowledgement after byte-count and assembly checks, not file download.

### UC-006 — Accept or reject transfer
- **Primary actor:** Receiver (temporary role).
- **Secondary actors:** Sender.
- **Internal participants:** Transfer admission service and approval timer.
- **Goal:** Retain control over whether offered content is received.
- **Trigger:** Receiver receives a file/text offer.
- **Preconditions:** Session connected; offer is valid, uniquely identified and is the only active request.
- **Main success flow:** 1. Backend has admitted the offer and reserved capacity. 2. Receiver independently validates metadata and applicable size/text limits. 3. Receiver reviews offer. 4. Receiver accepts. 5. System sends acceptance for transfer ID. 6. Sender may begin content only after the WebRTC DataChannel is open.
- **Alternative flows:** Receiver rejects; system records `Rejected`, sends no content and notifies sender. If no decision within 60 seconds, reject/expire request.
- **Exception flows:** Duplicate approval is idempotent; late decision, prior transfer ID or unauthorized decision does not change state. Invalid metadata is rejected.
- **Postconditions:** Only accepted transfer can receive content; rejection transfers none.
- **Related requirements:** FR-006–FR-008, FR-015.
- **Related business rules:** BR-019–BR-023, BR-028, BR-032–BR-033.
- **Acceptance criteria:** Receiver approval is explicit and scoped to one transfer ID; rejection and approval timeout send no content.

### UC-007 — Send text or link
- **Primary actor:** Sender (temporary role).
- **Secondary actors:** Receiver.
- **Internal participants:** Backend transfer admission service and transfer manager.
- **Goal:** Offer plain text or a URL for sharing.
- **Trigger:** Sender enters text and selects send.
- **Preconditions:** Session connected; no active transfer.
- **Main success flow:** 1. Sender validates Unicode and both limits: 10,000 UTF-16 code units and 30,000 UTF-8 payload bytes. 2. Backend admits one transfer and reserves the active slot; competing offers are rejected as busy. 3. System assigns/correlates transfer ID and sends offer. 4. Receiver uses UC-006. 5. After consent and DataChannel readiness, accepted text travels over WebRTC DataChannel. 6. Receiver validates and assembles text, then acknowledges completion. 7. Copying is a separate user action.
- **Alternative flows:** Receiver rejects; sender cancels.
- **Exception flows:** Malformed Unicode or either limit exceeded is rejected; HTML/scripts are never executed and URLs are not auto-opened.
- **Postconditions:** Transfer completion is acknowledged independently of explicit copy; text remains available for a separate copy action; no permanent server storage.
- **Related requirements:** FR-007–FR-010, FR-012, FR-015.
- **Related business rules:** BR-019, BR-022–BR-025, BR-027–BR-029, BR-031–BR-034.
- **Acceptance criteria:** Text is validated consistently on both clients, received unchanged as plain text and never automatically executed/opened.

### UC-008 — Monitor transfer progress
- **Primary actor:** Sender and receiver.
- **Internal participants:** Transfer manager and backend admission service.
- **Goal:** Understand current transfer state and outcome.
- **Trigger:** A transfer is accepted or changes state.
- **Preconditions:** Transfer ID is active or has recently reached a terminal state.
- **Main success flow:** 1. Backend admits one transfer and reserves its slot. 2. Clients report actual forward content progress for current ID. 3. UI distinguishes content received, validated, completion acknowledged and user download/copy. 4. Receiver validates and assembles, then acknowledges within a bounded wait. 5. Sender marks success only after acknowledgement. 6. File download or text copy is separate.
- **Alternative flows:** Zero-byte transfer displays completion stages without division by zero; rejection/cancel/failure is displayed accordingly.
- **Exception flows:** Timer starts on `Accepted`; heartbeats do not count as progress and reset occurs only on actual forward progress. Stalled transfer fails after 60 seconds. Verification and acknowledgement waits are bounded, with exact durations unresolved. If confirmation is lost, receiver and sender may differ; sender never claims success absent confirmation.
- **Postconditions:** Status is truthful and transfer terminal state is not overwritten by stale events.
- **Related requirements:** FR-005, FR-009, FR-010, FR-015.
- **Related business rules:** BR-022, BR-025–BR-026, BR-030–BR-033.
- **Acceptance criteria:** Local queuing is not completion; receiver acknowledgement follows validation and assembly; download/copy is independent; sender success requires acknowledgement.

### UC-009 — Cancel transfer
- **Primary actor:** Sender or receiver.
- **Secondary actors:** Other peer.
- **Internal participants:** Transfer manager and backend admission service.
- **Goal:** Stop a nonterminal transfer.
- **Trigger:** Either user selects cancel.
- **Preconditions:** Transfer is `Requested`, `Accepted`, `Transferring` or `Verifying` and actor is authorized.
- **Main success flow:** 1. Client sends cancel associated with transfer ID. 2. Local processing stops and incomplete output is discarded. 3. Backend releases reserved slot when cancellation is admitted. 4. Peer is notified where possible. 5. Local state becomes `Cancelled` if no terminal state already won.
- **Alternative flows:** If transfer already completed, cancellation is ignored and completion remains terminal.
- **Exception flows:** Lost cancellation notification can create differing peer observations; each side preserves its terminal state and reports uncertainty accurately.
- **Postconditions:** No incomplete file is offered as successful; terminal state is immutable.
- **Related requirements:** FR-009, FR-010, FR-015.
- **Related business rules:** BR-019, BR-022, BR-025–BR-026, BR-032–BR-033.
- **Acceptance criteria:** Cancellation is idempotent, scoped to transfer ID and cannot overwrite an existing terminal state.

### UC-010 — Download received file
- **Primary actor:** Receiver.
- **External dependency:** Browser download capability.
- **Goal:** Save a fully received file.
- **Trigger:** Receiver chooses download after successful receipt.
- **Preconditions:** Receiver assembled file and validated exact expected byte count; transfer may already be acknowledged complete.
- **Main success flow:** 1. After successful validation and assembly, receiver acknowledges completion independently of this use case. 2. UI presents safe filename and download action. 3. Browser initiates user-controlled download.
- **Alternative flows:** User may defer download while browser keeps the completed local result available for the session lifecycle as supported.
- **Exception flows:** Unsafe filename is normalized; download API failure is shown and content is not misreported as saved. Hash integrity is not guaranteed by MVP.
- **Postconditions:** Browser download is separate from transfer acknowledgement; server has no permanent copy.
- **Related requirements:** FR-006, FR-009, FR-011, FR-015.
- **Related business rules:** BR-020–BR-022, BR-030–BR-031, BR-037.
- **Acceptance criteria:** No partial or byte-count-invalid file is presented as complete/downloadable; choosing not to download does not prevent sender completion.

### UC-011 — Copy received text
- **Primary actor:** Receiver.
- **External dependency:** Browser clipboard capability.
- **Internal participant:** Transfer acknowledgement is handled by the transfer workflow independently of this use case.
- **Goal:** Copy accepted text to clipboard.
- **Trigger:** Receiver selects Copy.
- **Preconditions:** Valid text was accepted, received and displayed as plain text.
- **Main success flow:** 1. Receiver chooses Copy. 2. Browser copies original text. 3. UI confirms success. Transfer completion may already have been acknowledged independently.
- **Alternative flows:** If clipboard API is unavailable, text remains selectable for manual copy where possible.
- **Exception flows:** Permission denial is reported; no automatic copy occurs.
- **Postconditions:** Clipboard contains original text only after explicit user action.
- **Related requirements:** FR-007, FR-012, FR-015.
- **Related business rules:** BR-027–BR-029, BR-031.
- **Acceptance criteria:** Copy preserves plain text; HTML/script is not executed and URL is not opened; choosing not to copy does not prevent sender completion.

### UC-012 — Disconnect session
- **Primary actor:** Creator or joined participant.
- **Secondary actors:** Other peer; internal cleanup workflow.
- **Goal:** End the current session and revoke access.
- **Trigger:** User selects Disconnect or peer departure is detected.
- **Preconditions:** Actor holds valid session credentials, or system detects departure.
- **Main success flow:** 1. System authorizes disconnect. 2. Closes session and any nonterminal transfer. 3. Revokes credentials and temporary state. 4. Notifies peer best-effort.
- **Alternative flows:** A peer can disconnect independently; local closure proceeds even if remote notification fails.
- **Exception flows:** Stale/unauthorized operation is rejected; browser closure may be detected only through connection loss/timeout.
- **Postconditions:** Session is `Closed`; old credentials cannot be reused.
- **Related requirements:** FR-005, FR-010, FR-014–FR-016.
- **Related business rules:** BR-002, BR-016–BR-019, BR-025–BR-026, BR-033, BR-035.
- **Acceptance criteria:** Authorized disconnect closes access and cleans temporary state; no permanent content/history remains.

### UC-013 — Handle session expiration
- **Primary actor:** Internal timer/system workflow.
- **Secondary actors:** Creator and joiner receive status where reachable.
- **Goal:** Expire unused or inactive sessions safely.
- **Trigger:** Unused-code, approval, or session-inactivity timer fires.
- **Preconditions:** Corresponding session state and timer are active.
- **Main success flow:** 1. System checks state, timer identity and guard. 2. At five minutes, unused code/session expires. 3. Pending approval is rejected if code expires; a 60-second approval timeout releases capacity only if code is still valid. 4. An approved connected session is reclaimed after 24 continuous hours with neither approved participant holding a current authenticated SignalR registration, provided no nonterminal transfer remains active. 5. System invalidates credentials and cleans temporary state.
- **Alternative flows:** A current authenticated registration by either approved participant resets the continuous-absence clock. Active transfer deadlines continue independently and suppress abandonment only while a nonterminal transfer remains active. Presence does not describe WebRTC connectivity.
- **Exception flows:** Stale timer for a replaced/terminal state is ignored idempotently; peer notification is best effort.
- **Postconditions:** Expired session is terminal and cannot accept operations.
- **Related requirements:** FR-005, FR-013, FR-014–FR-016.
- **Related business rules:** BR-005, BR-013–BR-018, BR-026.
- **Acceptance criteria:** Code, approval, connection and inactivity timeouts are distinct; timeout processing cannot extend another timer or reopen terminal state.

### UC-014 — Handle connection failure
- **Primary actor:** Internal connection/signaling workflow.
- **Secondary actors:** Creator and joiner; browser WebRTC capability.
- **Goal:** Report and clean up failed peer establishment or interrupted transfer.
- **Trigger:** Connection fails, 30-second establishment timeout elapses, or active transfer is interrupted/stalled.
- **Preconditions:** Session is connecting or transfer is active.
- **Main success flow:** 1. System correlates failure to current session/transfer. 2. For establishment failure, marks session `Failed`, closes it and asks users to create a new session. 3. For transfer interruption, marks transfer `Failed`, discards partial output and reports no successful delivery. 4. Cleans temporary state where applicable.
- **Alternative flows:** If session remains connected after recoverable signaling noise and no active transfer is affected, report status without changing terminal state.
- **Exception flows:** Duplicate/late failure events are idempotent; an event for an old transfer cannot affect a newer one. No automatic transfer resumption or paid relay dependency.
- **Postconditions:** Session/transfer outcome is accurate; no partial transfer is called successful.
- **Related requirements:** FR-005, FR-009, FR-010, FR-014–FR-016.
- **Related business rules:** BR-016–BR-019, BR-022, BR-025–BR-026, BR-030–BR-036.
- **Acceptance criteria:** Failed establishment terminates session; interrupted transfer is not reported successful; late failure cannot overwrite a different or terminal transfer.

## 4. System workflows and diagrams

### 4.1 Session creation workflow

```mermaid
flowchart TD
    A[Creator requests session] --> B{Rate limit and browser capability valid?}
    B -- No --> E[Show safe error]
    B -- Yes --> C[Allocate temporary session and credentials]
    C --> C1{Allocation succeeds?}
    C1 -- No --> E1[Remove partial temporary state; show safe error]
    C1 -- Yes --> D[Generate secure six-digit code]
    D --> D1{Code generation succeeds?}
    D1 -- No --> E2[Remove session and credentials; show safe error]
    D1 -- Yes --> F{Active-code collision?}
    F -- Yes --> G{Retry bound reached?}
    G -- No --> D
    G -- Yes --> E2
    F -- No --> H[Start five-minute unused-code timer]
    H --> I[Display code and WaitingForPeer]
```

### 4.2 Device pairing sequence

```mermaid
sequenceDiagram
    actor Creator
    actor Joiner
    participant API as ASP.NET Core / SignalR signaling
    participant C as Creator browser
    participant J as Joiner browser
    Joiner->>API: Join(code)
    API->>API: Validate code, expiry, rate limit; atomically reserve slot
    API-->>Creator: PairingRequest(requestId, safe context)
    alt Creator rejects
        Creator->>API: Reject(requestId)
        API->>API: Release reserved slot
        API-->>Joiner: Rejected status
    else Joiner withdraws while pending
        Joiner->>API: Withdraw(requestId)
        API->>API: Release slot if original code remains valid
    else Approval times out after 60 seconds while code valid
        API->>API: Reject request and release reserved slot
        API-->>Creator: Request expired
        API-->>Joiner: Request expired
    else Original pairing code expires before approval
        API->>API: Expire session and reject pending request
        API-->>Creator: Session expired
        API-->>Joiner: Request expired
    else Creator approves before code expiry
        Creator->>API: Approve(requestId)
        API->>API: Invalidate code immediately; authorize session credentials
        C->>API: WebRTC offer and ICE signaling
        API-->>J: Forward offer and ICE signaling
        J->>API: WebRTC answer and ICE signaling
        API-->>C: Forward answer and ICE signaling
        C->>J: Establish encrypted WebRTC peer connection
        J-->>C: Peer connection established
        alt DataChannel opens within 30 seconds
            C->>J: DataChannel open
            J-->>C: DataChannel open; session becomes Connected
        else Connection establishment fails or times out
            API->>API: Mark session Failed; release temporary state
            API-->>Creator: Connection failed; create a new session
            API-->>Joiner: Connection failed
        end
    end
    Note over API: Signaling/admission metadata only; no direct-mode file or text content
```

### 4.3 File transfer sequence

```mermaid
sequenceDiagram
    actor Sender
    actor Receiver
    participant S as Sender browser
    participant API as ASP.NET Core / SignalR signaling
    participant R as Receiver browser
    participant DC as WebRTC DataChannel
    Sender->>S: Select file
    S->>S: Validate metadata and <= 100 MiB; assign transferId
    S->>API: Request transfer admission(transferId, metadata)
    API->>API: Reserve sole active-transfer slot
    API-->>S: Admitted (or busy rejection)
    S->>API: Offer metadata(transferId)
    API-->>R: Forward offer metadata
    Receiver->>R: Approve or reject
    R->>API: Decision(transferId)
    API-->>S: Forward decision
    alt Accepted and DataChannel open
        S->>DC: File chunks(transferId)
        DC-->>R: File chunks(transferId)
        R->>R: Validate bytes, assemble, verify expected byte count
        R->>DC: Completion acknowledgement after validation/assembly
        DC-->>S: Confirmation
        S->>S: Mark completed only after acknowledgement
        R->>R: Optional user-initiated download, independent of acknowledgement
    else Rejected or connection fails before channel opens
        Note over S,R: No file content is sent
        API->>API: Release active-transfer slot
    end
    Note over API,DC: Backend admits/coordinates only; actual file content uses WebRTC DataChannel
```

The receiver confirmation is an application-level message sent over the established WebRTC peer channel and correlated with the transfer ID. If it is lost, sender success is not assumed; receiver and sender may observe different outcomes.

### 4.4 Transfer cancellation and failure workflow

```mermaid
flowchart TD
    A[Transfer active or requested] --> B{Cancel or failure event?}
    B -- Cancel --> C[Authorize and correlate transfer ID]
    C --> D{Already terminal locally?}
    D -- Yes --> E[Ignore idempotently; preserve terminal state]
    D -- No --> F[Stop work and discard incomplete output]
    F --> G[Mark Cancelled, release slot; notify peer best-effort]
    B -- Failure --> H{Malformed/excessive data, interruption, mismatch, no progress 60s, or parent session terminal?}
    H -- Yes --> I[Check local terminal state]
    I --> I1{Already terminal locally?}
    I1 -- Yes --> E
    I1 -- No --> I2[Stop work, discard incomplete output, release slot]
    I2 --> J[Mark Failed; notify peer best-effort]
    H -- No --> A
    K[Receiver validates assembly and byte count] --> L{Receiver confirmation received by sender?}
    L -- Yes --> M[Sender may mark Completed]
    L -- No --> N[Sender remains unconfirmed/fails on policy timeout; never reports success]
```

## 5. Requirements traceability matrix

Future test identifiers are planning placeholders only; no tests are asserted to exist or have run. A test may cover multiple requirements. NFR references in FR details remain authoritative for nonfunctional constraints.

| Requirement | Use case(s) | Proposed future test case IDs |
|---|---|---|
| FR-001 | UC-001, UC-002 | TC-FR-001-01, TC-FR-001-02 |
| FR-002 | UC-001 | TC-FR-002-01, TC-FR-002-02 |
| FR-003 | UC-001, UC-002 | TC-FR-003-01, TC-FR-003-02, TC-FR-003-03 |
| FR-004 | UC-002–UC-004 | TC-FR-004-01, TC-FR-004-02, TC-FR-004-03 |
| FR-005 | UC-001, UC-003–UC-005, UC-008, UC-012–UC-014 | TC-FR-005-01, TC-FR-005-02 |
| FR-006 | UC-005, UC-006, UC-010 | TC-FR-006-01, TC-FR-006-02, TC-FR-006-03 |
| FR-007 | UC-006, UC-007, UC-011 | TC-FR-007-01, TC-FR-007-02, TC-FR-007-03 |
| FR-008 | UC-005–UC-007 | TC-FR-008-01, TC-FR-008-02, TC-FR-008-03 |
| FR-009 | UC-005, UC-007–UC-010, UC-014 | TC-FR-009-01, TC-FR-009-02 |
| FR-010 | UC-005, UC-007–UC-009, UC-012, UC-014 | TC-FR-010-01, TC-FR-010-02, TC-FR-010-03 |
| FR-011 | UC-005, UC-010 | TC-FR-011-01, TC-FR-011-02, TC-FR-011-03 |
| FR-012 | UC-007, UC-011 | TC-FR-012-01, TC-FR-012-02 |
| FR-013 | UC-002, UC-003, UC-013 | TC-FR-013-01, TC-FR-013-02, TC-FR-013-03 |
| FR-014 | UC-004, UC-012–UC-014 | TC-FR-014-01, TC-FR-014-02 |
| FR-015 | UC-001–UC-014 | TC-FR-015-01, TC-FR-015-02 |
| FR-016 | UC-003, UC-004, UC-012–UC-014 | TC-FR-016-01, TC-FR-016-02, TC-FR-016-03 |

