# DropLink — Functional Requirements

Version: 0.1 | Status: Draft | Release: MVP 1.0

## 1. Purpose and baseline

This document expands PRD functional requirements FR-001 through FR-016 without changing their identifiers or release scope. The PRD and Project Overview remain authoritative. Priorities use the PRD's Must/Should/Could/Won't classification; all FRs below are Must because they are core MVP requirements. Related non-functional requirements (NFRs) are referenced where relevant.

Values identified as **PRD draft defaults** or **proposed** are not measured or validated limits. The additional policies approved for this draft do not amend the PRD; conflicts and unresolved decisions are recorded in §6.

## 2. Functional requirements

### 2.1 Application access

#### FR-001 — Access without registration
- **Description:** A user can access MVP sharing features without creating an account or providing registration credentials.
- **Priority:** Must.
- **Preconditions:** A supported browser can load the application.
- **Inputs:** User's request to open/use the application.
- **Validation:** Required browser capabilities are checked before dependent actions; no account is required.
- **Expected behavior:** Provide session creation and session joining entry points without a registration gate.
- **Outputs:** Available application interface or a meaningful capability error.
- **Business rules:** BR-001, BR-002.
- **Alternatives/exceptions:** Unsupported browser capabilities are explained; the user may use another supported browser.
- **Postconditions:** No account is created; no session exists until requested.
- **Acceptance criteria:** Given a user opens the application, when they start a sharing flow, then registration is not requested.
- **Related use cases:** UC-001, UC-002.
- **Related NFRs:** NFR-004, NFR-008.

### 2.2 Session management

#### FR-002 — Create temporary sessions
- **Description:** Create a temporary session and issue a pairing code and separate session credentials.
- **Priority:** Must.
- **Preconditions:** Application access is available; creation is not rate-limited.
- **Inputs:** Create-session action.
- **Validation:** Apply session-creation rate limits; generate a unique active code with bounded collision retries; allocate temporary session state.
- **Expected behavior:** Create a one-creator session in `WaitingForPeer`, with code expiry set to five minutes from creation.
- **Outputs:** Pairing code, expiry indication and creator session credentials; no content is stored.
- **Business rules:** BR-002–BR-006, BR-011, BR-012.
- **Alternatives/exceptions:** Rate limit, collision retry exhaustion, or session allocation failure returns a meaningful error and creates no usable session.
- **Postconditions:** Session is temporarily addressable by code; credentials are separate from the code.
- **Acceptance criteria:** Given an eligible user requests a session, when creation succeeds, then a unique active code and separate credentials are issued and the session waits for a peer.
- **Related use cases:** UC-001.
- **Related NFRs:** NFR-003, NFR-010–NFR-012.

#### FR-013 — Expire unused pairing codes
- **Description:** Prevent joining with an unused code after its validity interval.
- **Priority:** Must.
- **Preconditions:** A session has an unused pairing code.
- **Inputs:** Current time and join attempt.
- **Validation:** Compare against the code's original five-minute expiry, not time spent awaiting approval.
- **Expected behavior:** Reject expired-code joins without disclosing session details; expire the associated session. A pending approval does not extend code validity.
- **Outputs:** Join rejection and cleanup event/status.
- **Business rules:** BR-005, BR-013–BR-015.
- **Alternatives/exceptions:** If expiry occurs while approval is pending, reject that request and expire the session. An already approved/active transfer is not stopped merely by code expiry.
- **Postconditions:** Expired code cannot authorize a join; associated unused session state is cleaned up.
- **Acceptance criteria:** Given an unused code, when five minutes elapse, then it cannot be used; a pending approval does not extend that interval.
- **Related use cases:** UC-002, UC-003, UC-013.
- **Related NFRs:** NFR-011, NFR-012.

#### FR-016 — Clean up expired and disconnected sessions
- **Description:** Release temporary session and pairing state after expiry, disconnection or terminal failure.
- **Priority:** Must.
- **Preconditions:** Session or request reaches a cleanup condition.
- **Inputs:** Expiry, disconnection, failure, timeout, server lifecycle event.
- **Validation:** Apply cleanup only to matching session/request identities and current state.
- **Expected behavior:** Remove temporary authorization and session state; do not retain content or permanent transfer history.
- **Outputs:** Session closure status where a peer can be notified; local cleanup otherwise.
- **Business rules:** BR-002, BR-013–BR-019, BR-026, BR-033, BR-035.
- **Alternatives/exceptions:** Abrupt browser closure or server restart may prevent notification; stale state is removed when detectable. Restart invalidates in-memory sessions.
- **Postconditions:** Closed sessions cannot be reused; no permanent session state remains.
- **Acceptance criteria:** Given a session expires or disconnects, when cleanup runs, then its credentials/code cease to authorize operations and temporary state is removed.
- **Related use cases:** UC-003, UC-004, UC-012–UC-014.
- **Related NFRs:** NFR-002, NFR-012.

### 2.3 Device pairing

#### FR-003 — Generate unique active pairing codes
- **Description:** Issue a six-digit numeric code using cryptographically secure randomness, allowing leading zeroes and ensuring active-code uniqueness.
- **Priority:** Must.
- **Preconditions:** Session creation is requested.
- **Inputs:** Secure random source.
- **Validation:** Exactly six digits; collision check against active codes; bounded retries.
- **Expected behavior:** A successful code identifies a candidate session only; it is not an authentication credential.
- **Outputs:** Unique code or creation error.
- **Business rules:** BR-003–BR-006.
- **Alternatives/exceptions:** On collision, retry within a defined bound; if exhausted, fail creation safely. Exact retry bound remains unresolved.
- **Postconditions:** No two live sessions share a code.
- **Acceptance criteria:** Created codes are six numeric digits, may begin with zero, are unique while active, and cannot alone authorize signaling.
- **Related use cases:** UC-001, UC-002.
- **Related NFRs:** NFR-011, NFR-012.

#### FR-004 — Join with valid code and creator approval
- **Description:** Accept a join request only for a valid code and require explicit creator approval before authorizing the peer.
- **Priority:** Must.
- **Preconditions:** A matching session is waiting and code has not expired.
- **Inputs:** Pairing code and join request credentials/context.
- **Validation:** Avoid session-detail disclosure; validate code, capacity and rate limits; atomically reserve the sole second-device slot while processing a valid request; authenticate subsequent signaling separately.
- **Expected behavior:** Enter `AwaitingApproval` and notify the creator. Further joins cannot reserve the same slot. Approval is pending for 60 seconds maximum and never extends original code expiry.
- **Outputs:** Pending request identity/status to creator and generic pending status to joiner.
- **Business rules:** BR-004–BR-010, BR-013–BR-016.
- **Alternatives/exceptions:** Invalid/expired code is rejected generically. Concurrent request loses reservation and is rejected as unavailable. Rejection, approval timeout or unapproved joiner withdrawal releases capacity if code remains valid. Code expiry rejects pending request and expires session. An unapproved joiner cannot close the session.
- **Postconditions:** Pending request reserves capacity only until decision/timeout/expiry; approval invalidates code immediately.
- **Acceptance criteria:** Given a valid code, when a join is processed, then only one second device can reserve capacity and creator approval is required.
- **Related use cases:** UC-002–UC-004.
- **Related NFRs:** NFR-011, NFR-012.

#### FR-005 — Display connection status
- **Description:** Show meaningful session and peer connection state changes.
- **Priority:** Must.
- **Preconditions:** A session or join flow is active.
- **Inputs:** Authorized signaling and local peer-connection state.
- **Validation:** Ignore unauthorized, duplicate, stale or invalid-state events; correlate events to session/request identity.
- **Expected behavior:** Present waiting, approval, connecting, connected, failed, expired and closed states without implying content delivery from signaling alone.
- **Outputs:** User-visible status.
- **Business rules:** BR-008, BR-013–BR-018, BR-035.
- **Alternatives/exceptions:** If a remote notification cannot be delivered, show local state and timeout/failure as appropriate.
- **Postconditions:** User has a current, non-misleading status view.
- **Acceptance criteria:** Given state transitions occur, when they are valid and current, then the user sees the corresponding status; stale events do not revert terminal state.
- **Related use cases:** UC-001, UC-003–UC-005, UC-008, UC-012–UC-014.
- **Related NFRs:** NFR-006, NFR-012.

### 2.4 Content sharing

#### FR-006 — Select and send a file
- **Description:** Allow selection and offer of one file at a time for a peer transfer.
- **Priority:** Must.
- **Preconditions:** Session is connected; no active transfer exists.
- **Inputs:** File metadata and bytes from user-selected file.
- **Validation:** Sender validates metadata and size ≤104,857,600 bytes; receiver independently validates metadata and size. Zero-byte files are valid. Assign unique transfer ID. Do not send content before receiver approval.
- **Expected behavior:** Backend authoritatively admits the offer and reserves the single active-transfer slot; after receiver acceptance and WebRTC DataChannel readiness, send chunked content directly over the DataChannel.
- **Outputs:** Offer/status and, after consent, transfer data.
- **Business rules:** BR-019–BR-026, BR-032–BR-037.
- **Alternatives/exceptions:** Invalid/oversized metadata is rejected; unavailable connection fails visibly. No automatic resumption.
- **Postconditions:** Either no content has moved (not accepted) or a uniquely identified transfer is tracked.
- **Acceptance criteria:** A valid file up to and including 100 MiB, including zero bytes, can be offered; content begins only after acceptance and DataChannel readiness.
- **Related use cases:** UC-005, UC-006, UC-010.
- **Related NFRs:** NFR-001, NFR-006, NFR-009, NFR-012.

#### FR-007 — Send plain text and URLs
- **Description:** Offer plain text, including URLs, for recipient approval and subsequent delivery.
- **Priority:** Must.
- **Preconditions:** Session is connected; no active transfer exists.
- **Inputs:** Unicode text.
- **Validation:** Proposed defaults: ≤10,000 UTF-16 code units and ≤30,000 UTF-8 encoded payload bytes, excluding protocol envelope; reject malformed Unicode. Both clients validate consistently.
- **Expected behavior:** Offer before transfer; after consent, deliver over the established WebRTC DataChannel. Receiver validates and assembles the text payload, then confirms transfer completion independently of any later copy action. Render as plain text; do not execute HTML/scripts or automatically open shared URLs.
- **Outputs:** Offer, accepted text payload, validation result and receiver completion acknowledgement; clipboard output is separate.
- **Business rules:** BR-019–BR-025, BR-027–BR-034.
- **Alternatives/exceptions:** Invalid Unicode or exceeded limit is rejected before offer/acceptance as applicable.
- **Postconditions:** Received text is validated and acknowledged as complete independently of explicit copying; it is not interpreted as active content.
- **Acceptance criteria:** A valid text payload within both limits is delivered only after consent, validated and acknowledged after receipt; copying is a separate user action; markup and URLs are displayed as text.
- **Related use cases:** UC-006, UC-007, UC-011.
- **Related NFRs:** NFR-001, NFR-006, NFR-012.

#### FR-008 — Require receiver consent
- **Description:** Require explicit receiver acceptance or rejection for each content offer before any content transfer.
- **Priority:** Must.
- **Preconditions:** A valid offer is received in a connected session.
- **Inputs:** Receiver accept/reject action or approval timeout.
- **Validation:** Match decision to the unique active transfer ID and `Requested` state.
- **Expected behavior:** Acceptance advances transfer; rejection or 60-second approval timeout stops it without content delivery. Duplicate decisions are idempotent; terminal state is preserved.
- **Outputs:** Decision and sender-visible status.
- **Business rules:** BR-019–BR-025, BR-032–BR-035.
- **Alternatives/exceptions:** Late, duplicate or prior-transfer decisions are ignored safely; simultaneous offers are serialized by the one-active-transfer rule.
- **Postconditions:** Only an accepted transfer can enter `Transferring`.
- **Acceptance criteria:** Rejected or unanswered offer transfers no content; acceptance applies only to its transfer ID.
- **Related use cases:** UC-005–UC-007.
- **Related NFRs:** NFR-006, NFR-012.

### 2.5 Transfer management

#### FR-009 — Display file transfer progress
- **Description:** Show progress based on actual forward content progress.
- **Priority:** Must.
- **Preconditions:** File transfer is accepted and transferring.
- **Inputs:** Bytes sent/received for the current transfer ID.
- **Validation:** Bound progress to expected size; heartbeat/control messages alone are not progress.
- **Expected behavior:** Display progress and status; completion requires receiver byte-count validation, assembly and explicit confirmation.
- **Outputs:** Progress and final status.
- **Business rules:** BR-019–BR-026, BR-030–BR-034.
- **Alternatives/exceptions:** A zero-byte file advances directly through verification/assembly without division errors. Missing completion confirmation cannot produce sender success.
- **Postconditions:** Sender success is shown only after receiver confirmation.
- **Acceptance criteria:** Queuing chunks locally is not completion; after content validation and assembly, the receiver acknowledges completion and the sender reports success only after that acknowledgement. File download is separate.
- **Related use cases:** UC-005, UC-007–UC-010, UC-014.
- **Related NFRs:** NFR-006, NFR-009.

#### FR-010 — Cancel ongoing transfers
- **Description:** Allow sender or receiver to cancel a nonterminal transfer.
- **Priority:** Must.
- **Preconditions:** Transfer is requested, accepted, transferring or verifying.
- **Inputs:** Cancel action associated with transfer ID.
- **Validation:** Authorize actor and current state; deduplicate cancellation.
- **Expected behavior:** Stop local processing, notify peer where possible, discard incomplete received output and mark `Cancelled`. A completion/cancel race resolves according to the first valid terminal transition observed locally; peers may report differing outcomes if notification is lost.
- **Outputs:** Cancellation status and best-effort peer notification.
- **Business rules:** BR-019, BR-023–BR-026, BR-032–BR-035.
- **Alternatives/exceptions:** Late cancellation cannot overwrite `Completed`, `Failed`, `Rejected` or `Cancelled`.
- **Postconditions:** No partial file is presented as complete; transfer is terminal locally.
- **Acceptance criteria:** Cancel stops further transfer where possible and is not overwritten by unrelated late events.
- **Related use cases:** UC-005, UC-007–UC-009, UC-012, UC-014.
- **Related NFRs:** NFR-006, NFR-009, NFR-012.

### 2.6 Content receiving

#### FR-011 — Download completed files
- **Description:** Make a received file available for user-initiated download only after validation and assembly.
- **Priority:** Must.
- **Preconditions:** Transfer content has been received, validated and assembled; download may occur after transfer acknowledgement.
- **Inputs:** Metadata and received bytes.
- **Validation:** Independently validate metadata, allowed size and exact expected byte count; sanitize filename for safe display/download; reject unexpected/excessive data. Hash validation is outside MVP.
- **Expected behavior:** After content receipt, validate expected byte count and assemble successfully; acknowledge transfer completion independently of user download. Expose the completed file to the browser as a separate user-initiated download action.
- **Outputs:** Validated assembled file and transfer completion acknowledgement; download result is a separate output.
- **Business rules:** BR-020–BR-022, BR-030–BR-031, BR-033–BR-034, BR-036–BR-037.
- **Alternatives/exceptions:** Invalid metadata, byte mismatch or assembly failure produces `Failed`; no partial download is marked successful. Filename handling must prevent path/control-character hazards; exact sanitization policy remains technical design.
- **Postconditions:** Transfer can be acknowledged complete before or regardless of user download; user can separately save the validated-by-length file; server does not store it permanently.
- **Acceptance criteria:** Receiver validates expected byte count and assembly before acknowledging completion; sender success does not depend on whether receiver downloads the file.
- **Related use cases:** UC-005, UC-010.
- **Related NFRs:** NFR-002, NFR-006, NFR-009.

#### FR-012 — Copy received text
- **Description:** Allow explicit copying of accepted and completed received text.
- **Priority:** Must.
- **Preconditions:** Text offer accepted and payload received and validated.
- **Inputs:** Valid text and copy action.
- **Validation:** Apply both length limits and Unicode validation; render as plain text.
- **Expected behavior:** Copy only on user action, independently of transfer completion acknowledgement; do not execute markup or open URLs.
- **Outputs:** Clipboard write result and user feedback.
- **Business rules:** BR-027–BR-029, BR-031.
- **Alternatives/exceptions:** Clipboard permission failure is reported and text remains selectable for manual copy where possible.
- **Postconditions:** Text is copied only after explicit user action.
- **Acceptance criteria:** Valid received text can be copied as the original plain text; HTML/script is not executed.
- **Related use cases:** UC-007, UC-011.
- **Related NFRs:** NFR-008, NFR-012.

### 2.7 Disconnection

#### FR-014 — Disconnect and close sessions
- **Description:** Let either participant disconnect and close the session.
- **Priority:** Must.
- **Preconditions:** User has an active session credential.
- **Inputs:** Disconnect action or detected peer departure.
- **Validation:** Authenticate and authorize operation against session identity; ignore stale session operations.
- **Expected behavior:** Transition session to `Closed`, stop/terminate nonterminal transfers, revoke session credentials and clean up temporary state; notify peer where possible.
- **Outputs:** Local closure status and best-effort peer notification.
- **Business rules:** BR-002, BR-016–BR-019, BR-025–BR-026, BR-033, BR-035.
- **Alternatives/exceptions:** If peer/server is unreachable, close locally and cleanup on next opportunity. Browser closure is treated as an abrupt departure when detectable.
- **Postconditions:** Closed session cannot be rejoined with old credentials/code.
- **Acceptance criteria:** Given an authorized participant disconnects, when processed, then the session closes and old credentials cannot authorize later operations.
- **Related use cases:** UC-004, UC-012–UC-014.
- **Related NFRs:** NFR-002, NFR-006, NFR-012.

### 2.8 Error handling

#### FR-015 — Display meaningful errors
- **Description:** Explain failed actions without exposing session details, pairing secrets or content.
- **Priority:** Must.
- **Preconditions:** An invalid action, timeout or failure is detected.
- **Inputs:** Validation, authorization, signaling, connection or transfer error.
- **Validation:** Correlate to current session/transfer; do not log content or pairing secrets.
- **Expected behavior:** Show actionable, non-sensitive errors and preserve accurate terminal states.
- **Outputs:** User-facing status/error; safe diagnostic information may be logged without content/secrets.
- **Business rules:** BR-010, BR-014–BR-018, BR-023–BR-035.
- **Alternatives/exceptions:** Generic response for invalid/expired codes; late/duplicate messages are ignored idempotently.
- **Postconditions:** User receives truthful outcome; no invalid operation is authorized.
- **Acceptance criteria:** Invalid codes disclose no session details; interrupted or unconfirmed transfers are never reported successful.
- **Related use cases:** UC-001–UC-014.
- **Related NFRs:** NFR-006, NFR-011, NFR-012.

## 3. Business rules catalogue

Status: **PRD decision** means directly present as a decision in the baseline; **PRD draft default** means a value in the PRD's draft settings; **proposed** means approved for this draft but still requires product/technical validation before implementation.

| ID | Rule | Status/source |
|---|---|---|
| BR-001 | Registration is not required; MVP has no accounts. | PRD decision |
| BR-002 | Sessions are temporary; no database is required for initial session management and no permanent server-side content storage is allowed. | Overview/PRD decision |
| BR-003 | Pairing code is exactly six numeric digits; leading zeros are valid. | PRD draft default |
| BR-004 | Generate codes with cryptographically secure randomness; bounded collision retries ensure unique active codes. | Secure randomness in PRD; retry bound proposed, value unresolved |
| BR-005 | An unused pairing code is valid for five minutes from session creation. | PRD draft default |
| BR-006 | Pairing codes are lookup hints, never sole authentication credentials; use separate secure session credentials. | PRD decision |
| BR-007 | At most two devices belong to a session. | PRD draft default |
| BR-008 | A valid join atomically reserves the available second-device slot; no concurrent request can reserve it too. | Approved proposed rule |
| BR-009 | Creator must explicitly approve a pairing request; approval does not bypass later receiver consent. | PRD decision |
| BR-010 | Invalid/expired code and unauthorized operations do not disclose session details; pairing/session operations are rate-limited. | PRD decision/clarification |
| BR-011 | Active sessions/codes are unique; a collision is retried only a bounded number of times. | FR-003; retry bound unresolved |
| BR-012 | Initial temporary session state may be held in memory; no database is required. | Overview/PRD decision |
| BR-013 | Pending pairing approval lasts at most 60 seconds and does not extend original code expiry. | Proposed configurable default |
| BR-014 | If approval is rejected or times out while code remains valid, release reserved capacity; if code has expired, reject request and expire session. | Approved proposed rule |
| BR-015 | Successful creator approval immediately invalidates the pairing code. | PRD decision/approved clarification |
| BR-016 | Connection establishment has a separate 30-second timeout; failure terminates the session and users create a new one. | Proposed configurable default/approved decision |
| BR-017 | An approved connected session is reclaimed after 24 continuous hours with neither approved participant having a current authenticated SignalR registration. A current registration resets the absence clock. Active nonterminal transfers suppress reclamation while their existing bounded deadlines remain valid. | Accepted Stage 2 policy; in-memory presence |
| BR-018 | Session states and valid transitions are those in §4; `Expired`, `Failed` and `Closed` are terminal; no stale event may reopen a terminal session. A pending joiner is not an authorized participant and may withdraw only their pending request, releasing capacity if the code remains valid. | Proposed state model |
| BR-019 | At most one active transfer per session; backend is authoritative for admission and temporary slot reservation. Concurrent competing offers are rejected as busy. Sender and receiver roles may switch between transfers. Slot is released on rejection, cancellation, completion, failure or timeout. | PRD draft default; backend admission direction proposed |
| BR-020 | File size is at most 104,857,600 bytes (100 MiB), inclusive; zero-byte files are valid. | PRD draft default; zero-byte proposed |
| BR-021 | Sender and receiver independently validate file metadata and size. | Approved proposed rule |
| BR-022 | Each transfer has a unique transfer ID; every action/message is scoped to that ID and session. | Approved proposed rule |
| BR-023 | Content does not flow before explicit receiver approval; rejection or 60-second approval timeout ends the request without content transfer. | PRD decision; timeout proposed configurable default |
| BR-024 | Use WebRTC DataChannels for content where connectivity permits; SignalR/backend carries coordination/signaling and admission only, not direct-mode file/text content. Content starts only after receiver consent and DataChannel readiness. | Overview/PRD decision; admission direction proposed |
| BR-025 | Cancellation is available while nonterminal; terminal states cannot be overwritten by late/unrelated events. Operations should be idempotent. | PRD decision/approved clarification |
| BR-026 | Transfer inactivity is 60 seconds from entry to `Accepted`, without actual forward progress; heartbeats alone do not reset it. Reset only on actual forward progress. Stalled transfer fails and partial output is discarded. | Proposed configurable default |
| BR-027 | Text limit is 10,000 UTF-16 code units and 30,000 UTF-8 payload bytes, excluding protocol envelope. | PRD draft default clarified; byte cap proposed |
| BR-028 | Reject malformed Unicode input and apply the same limits on sending and receiving clients. | Approved proposed rule |
| BR-029 | Received text is rendered as plain text; HTML/scripts are not executed and URLs are not opened automatically. | Approved proposed rule |
| BR-030 | Validate expected byte count and successful receiver-side assembly for files; validate complete text payload under both limits. Hash verification is outside MVP. | Approved proposed rule |
| BR-031 | Receiver acknowledges transfer completion only after content validation and assembly, independently of download/copy. Sender reports success only after acknowledgement; missing acknowledgement is not success and peers may differ if it is lost. | Approved proposed rule |
| BR-032 | Duplicate requests/decisions, stale and late messages, and messages for prior transfers must be correlated, ignored or answered idempotently without invalid transitions. | Approved proposed rule |
| BR-033 | Transfer state transitions are those in §5; terminal transfer states cannot be overwritten. Parent session terminal state fails every nonterminal transfer. | Approved proposed rule |
| BR-034 | No automatic transfer resumption and no permanent transfer history in MVP. | PRD Won't/draft scope clarification |
| BR-035 | No paid TURN relay or infrastructure is mandatory; direct peer connection is best effort and failures are reported. | Overview/PRD decision |
| BR-036 | No cryptographic file hash verification in MVP. | Approved scope boundary |
| BR-037 | Unsafe filename handling must prevent path/control-character hazards; precise sanitization policy is a technical design decision. | Proposed |

## 4. Session lifecycle

### 4.1 State definitions and transitions

| From | To | Trigger/guard | Behavior |
|---|---|---|---|
| — | WaitingForPeer | Session creation succeeds | Issue code/credentials; start five-minute code timer. |
| WaitingForPeer | AwaitingApproval | Valid join accepted and slot atomically reserved | Start 60-second approval timer; code timer continues unchanged. |
| AwaitingApproval | WaitingForPeer | Creator rejects or approval timer expires, and code remains valid | Notify as possible; release reserved slot. |
| AwaitingApproval | Expired | Original code expiry occurs before approval | Reject pending request and clean up session. |
| AwaitingApproval | WaitingForPeer | Joiner withdraws before approval and code remains valid | Release reserved slot; joiner is still unapproved and cannot close session. |
| WaitingForPeer | Expired | Unused code expires | Invalidate code and cleanup. |
| AwaitingApproval | Connecting | Creator approves before both approval and code expiry | Immediately invalidate code; begin connection establishment. |
| Connecting | Connected | Authenticated WebRTC peer connection and DataChannel are open within 30 seconds | Permit content offers. |
| Connecting | Failed | 30 seconds elapse or connection irrecoverably fails | Terminate session; require new session. |
| Connected | Expired | Neither approved participant has a current authenticated SignalR registration for 24 continuous hours, and no nonterminal transfer remains active | Close credentials/session and cleanup. |
| WaitingForPeer | Closed | Creator disconnects | Revoke credentials and clean up. |
| AwaitingApproval | Closed | Creator disconnects | Reject pending join, revoke credentials and clean up. |
| Connecting | Closed | Authorized participant disconnects | Stop connection attempt, revoke credentials and clean up. |
| Connected | Closed | Either authorized participant disconnects | Stop/terminate nonterminal transfers, revoke credentials and clean up. |
| Any nonterminal | Failed | Unrecoverable session/signaling failure or server restart invalidation | Terminate session; cleanup when possible. |

### 4.2 State diagram

```mermaid
stateDiagram-v2
    [*] --> WaitingForPeer: create session
    WaitingForPeer --> AwaitingApproval: valid join / reserve slot
    AwaitingApproval --> WaitingForPeer: reject or 60s timeout [code valid] / release slot
    AwaitingApproval --> WaitingForPeer: joiner withdraws [code valid] / release slot
    AwaitingApproval --> Expired: code expires before approval
    WaitingForPeer --> Expired: unused code expires at 5m
    AwaitingApproval --> Connecting: approve [code valid] / invalidate code
    Connecting --> Connected: peer connection and DataChannel open within 30s
    Connecting --> Failed: 30s timeout or irrecoverable connection error
    Connected --> Expired: 15m inactive [no active transfer]
    WaitingForPeer --> Failed: unrecoverable failure
    AwaitingApproval --> Failed: unrecoverable failure
    Connected --> Failed: unrecoverable failure or server restart
    WaitingForPeer --> Closed: creator disconnects
    AwaitingApproval --> Closed: creator disconnects
    Connecting --> Closed: authorized participant disconnects
    Connected --> Closed: authorized participant disconnects
    Expired --> [*]
    Failed --> [*]
    Closed --> [*]
```

`Expired`, `Failed` and `Closed` are terminal; no stale event may reopen a terminal session. A pending joiner is not an authorized participant and may withdraw only their pending request, releasing capacity if the code remains valid. Unused-code expiry is distinct from approval timeout and connection timeout. After connection, only the 24-hour continuous absence policy reclaims an otherwise valid session. SignalR absence is not evidence that WebRTC is disconnected. A nonterminal transfer suppresses abandonment cleanup only while the transfer's own existing bounded deadlines remain active.

## 5. Transfer lifecycle

### 5.1 State definitions and transitions

| From | To | Trigger/guard | Behavior |
|---|---|---|---|
| — | Requested | Valid offer with new transfer ID; session connected; no other active transfer | Receiver gets metadata offer; start 60-second approval timer. |
| Requested | Accepted | Receiver approves matching ID before timeout | Permit content only after DataChannel is open; start transfer-inactivity timer. |
| Requested | Rejected | Receiver rejects or approval timer expires | Release backend-reserved active-transfer slot; no content sent; terminal. |
| Requested | Failed | Parent session closes/expires/fails, connection fails, or offer processing irrecoverably fails | Release slot; no content sent; terminal. |
| Accepted | Transferring | DataChannel is open and first valid content begins for same ID | Timer started at Accepted; reset only on actual forward progress. |
| Accepted | Verifying | DataChannel is open; valid zero-byte transfer has no content bytes and empty assembly is complete | Validate expected byte count and assembly. |
| Transferring | Verifying | Expected transfer bytes received | Assemble and validate exact byte count. |
| Verifying | Completed | Receiver validates and assembles content, then sends explicit completion acknowledgement within bounded wait | Receiver records completion after successful acknowledgement send; sender records completion only after receiving it. Download/copy is a separate user action. |
| Requested/Accepted/Transferring/Verifying | Cancelled | Authorized cancellation wins before local terminal state | Stop, discard incomplete output; release backend-reserved slot; notify peer best-effort. |
| Requested/Accepted/Transferring/Verifying | Failed | Malformed/excessive data, byte mismatch, assembly error, connection/session failure, parent session terminal, or applicable timeout | Discard partial output; release backend-reserved slot; never report sender success without confirmation. |

`Completed`, `Rejected`, `Cancelled` and `Failed` are terminal. Duplicate messages are idempotent; transfer ID and session identity are checked on each event. The backend is authoritative for admission and reserves the single active-transfer slot before an offer becomes `Requested`; concurrent competing offers are rejected as busy. Release the reservation on rejection, cancellation, completion, failure or timeout. Coordination and any reconciliation of differing peer outcomes remain technical design decisions; this control-plane coordination does not store file/text content. Actual content travels through WebRTC DataChannels, only after receiver consent and DataChannel readiness. Start the proposed 60-second transfer inactivity timer on entry to `Accepted`; reset only for actual forward progress. Zero-byte transfers also wait for DataChannel readiness before verification. Verification and completion-acknowledgement waits are bounded, with exact durations unresolved. Parent session closure, expiry or failure moves every nonterminal transfer to `Failed` and releases the slot. The receiver's local outcome becomes complete after successful validation/assembly and sending acknowledgement; sender outcome becomes complete only after receiving acknowledgement. A lost acknowledgement can therefore leave receiver complete while sender remains unconfirmed or fails on its bounded wait. A cancellation/completion race can also yield different peer observations, but no local terminal state is overwritten.

### 5.2 State diagram

```mermaid
stateDiagram-v2
    [*] --> Requested: offer / unique transfer ID
    Requested --> Accepted: receiver approves
    Requested --> Rejected: receiver rejects or 60s timeout / release slot
    Requested --> Failed: parent session terminal or connection/offer failure / release slot
    Accepted --> Transferring: DataChannel open and content starts / inactivity timer already running
    Accepted --> Verifying: DataChannel open and valid zero-byte file
    Transferring --> Verifying: expected bytes received
    Verifying --> Completed: assembly and byte count valid / receiver confirms
    Requested --> Cancelled: authorized cancel
    Accepted --> Cancelled: authorized cancel
    Transferring --> Cancelled: authorized cancel
    Verifying --> Cancelled: authorized cancel before completion
    Accepted --> Failed: invalid data, connection failure, inactivity timeout, or parent session terminal
    Verifying --> Failed: assembly/byte validation failure or bounded verification/acknowledgement wait expires
    Transferring --> Failed: malformed/excessive data, mismatch, interruption, 60s stalled, or parent session terminal

    Completed --> [*]
    Rejected --> [*]
    Cancelled --> [*]
    Failed --> [*]
```

Cryptographic hash validation and automatic resumption are out of MVP. Confirmation timeout's exact handling duration is unresolved; absent confirmation never means sender success.

## 6. Edge cases and unresolved decisions

| Case | Expected behavior | Status/open point |
|---|---|---|
| Invalid or expired pairing code | Generic rejection; disclose no session details; no credentials issued. | Defined |
| Concurrent join requests | Atomically reserve one slot; reject others; no duplicate reservation. | Defined; exact response wording open |
| Pairing code collision | Retry cryptographically random generation a bounded number of times; fail session creation if exhausted. | Retry bound unresolved |
| Pairing rejection | Release reserved slot if original code still valid; return to waiting. | Defined |
| Approval timeout | Release slot if code remains valid; otherwise expire session. | 60-second proposed default |
| Unauthorized signaling/session operation | Reject; do not expose session data; do not mutate state. | Exact rate limits/error taxonomy open |
| Duplicate transfer request/approval | Transfer ID + state checks; idempotent handling; no duplicate transfer. | Defined |
| Concurrent transfer requests | At most one active transfer per session; reject competing offer as busy. | Defined |
| Zero-byte file | Accept if valid metadata; verify empty assembly and byte count zero; require receiver confirmation. | Defined |
| Exact size boundary | Accept 104,857,600 bytes; reject any greater size, on both clients. | Defined |
| Malformed metadata | Reject before content; fail active transfer if discovered later. | Detailed schema unresolved |
| Unexpected/excessive incoming data | Reject and fail transfer; discard partial output. | Defined; exact resource thresholds beyond size remain technical design |
| Unsafe filename | Sanitize/prevent path traversal and control characters; preserve safe user-facing name where possible. | Policy unresolved |
| HTML/script in shared text | Render as plain text; never execute; do not auto-open links. | Defined |
| Receiver rejection | Mark `Rejected`; send no content; notify sender. | Defined |
| Sender/receiver cancellation | Stop where possible, discard partial content; terminal states immutable; notify best-effort. | Defined |
| Connection interruption | Fail transfer; no automatic resume; no successful partial download. | Defined |
| Browser closure | Treat as departure/failure when detected; cleanup when possible; remote notification not guaranteed. | Detection behavior browser-dependent |
| Server restart | In-memory sessions invalidated; users create a new session; no content recovery. | Defined by in-memory model |
| WebRTC establishment failure | Fail and terminate session after 30 seconds; no paid relay dependency. | 30-second proposed default |
| Conflicting events/late messages | Correlate session and transfer IDs; apply only valid transition; ignore stale events; preserve terminal state. | Defined |
| Completion confirmation lost | Receiver may have validated/assembled and acknowledged locally; sender must not report success absent confirmation. | Defined; bounded acknowledgement wait and reconciliation protocol/UX unresolved |
| Inactivity | Transfer fails after 60 seconds without actual forward progress. Connected-session cleanup uses authenticated SignalR absence for 24 continuous hours, with active nonterminal transfers suppressing reclamation. | Transfer timeout is configured; absence policy is fixed |

Unresolved technical/product decisions include: backend transfer-slot coordination and reconciliation protocol; bounded verification and acknowledgement timeout values; collision retry bound; exact credential lifecycle and signaling authorization scheme; metadata schema and filename sanitization; exact rate limits; connection/transfer timeout configurability and user messaging; confirmation timeout/reconciliation UX; definition of session activity outside transfers; browser/network support matrix; performance conditions; and detailed resource limits for malformed or excessive data. These do not alter the approved scope in this draft.

