# DropLink — Transfer Architecture and Communication Protocol

Version: 0.8 | Status: Phase 8 — Content Transfer accepted; I.1–I.8 implementation, automated verification, and developer-confirmed browser acceptance recorded.

## 1. Purpose and scope

This document defines the approved architecture direction and implementation record for Phase 8 transfer work. It extends the existing temporary session, authenticated control plane, and browser WebRTC connection with one bounded transfer at a time. I.5 implemented sequential file sending, validated receiver assembly, and explicit downloads. I.6 added text and link sharing over the same binary protocol and bounded tab-memory retention. The developer confirmed same-computer browser acceptance for I.5 file transfers, all 21 I.6 text/link checks, all 15 I.7 cancellation and resilience checks, and all 13 I.8 production-build browser checks. Phase 8 — Content Transfer is accepted. Physical-device connectivity, cross-network behavior, and production-host behavior remain unverified. The I.8 automated verification record is separate from these developer-confirmed browser results.

The backend coordinates admission, consent, lifecycle, timeout, and participant-reported outcomes. Content travels directly between the browsers over the existing reliable, ordered, DTLS-protected DataChannel. The backend does not receive content bytes or store permanent transfer history. Session and transfer coordination remain single-instance and in memory.

## 2. Requirements and decision status

This design preserves FR-006–FR-012, FR-014 and FR-016; BR-019–BR-037; NFR-006, NFR-009, NFR-011 and NFR-012; UC-005–UC-012 and UC-014; AC-004–AC-010; and security boundaries SR-001 and SR-003–SR-006. Threat coverage includes TH-004–TH-012, TH-015, TH-020–TH-023. See [03-Functional-Requirements.md](03-Functional-Requirements.md), [04-Non-Functional-Requirements.md](04-Non-Functional-Requirements.md), [05-Use-Cases.md](05-Use-Cases.md), [06-Security-and-Threat-Model.md](06-Security-and-Threat-Model.md), and [07-System-Architecture.md](07-System-Architecture.md).

| Classification | Decisions and values |
|---|---|
| Preserved requirements | One admitted transfer per session; either approved participant can initiate; the other participant must explicitly consent; file maximum 104,857,600 bytes inclusive; zero-byte files supported; text maximum 10,000 UTF-16 code units and 30,000 UTF-8 payload bytes; malformed Unicode rejected; no content before consent; no automatic resume, content hash, or custom encryption. |
| Approved I.1 architecture | ASP.NET Core HTTP/SignalR is the control plane; the WebRTC DataChannel is the content plane. Backend transfer admission and session termination are atomic. Native channel objects and binary buffers stay outside React render state. |
| Approved protocol decisions | Existing DataChannel label `droplink-content-v1`, protocol `droplink.v1`, reliable ordered delivery; version 1 JSON control types and the 56-byte binary frame in §7. |
| Approved provisional values | 16 KiB chunk payload, 1 MiB outgoing high-water, 256 KiB low-water, 4 KiB maximum UTF-8 control frame, and the deadlines in §9. These are unmeasured values, not production performance guarantees. |
| I.2 implementation details | REST DTO schemas, HTTP statuses, stable errors, rate limits, typed transfer notifications, bounded progress coalescing, and transfer cleanup publication are implemented as summarized in [08-REST-API.md](08-REST-API.md) and [09-SignalR-and-WebRTC-Signaling.md](09-SignalR-and-WebRTC-Signaling.md). |

## 3. Architecture and trust boundaries

```mermaid
flowchart LR
    subgraph Control[Control plane — HTTPS and WSS]
        API[ASP.NET Core API and in-memory session/transfer coordination]
        HUB[Authenticated SignalR lifecycle notifications]
    end
    subgraph Peer[Peer data plane — WebRTC DTLS]
        S[Sender transfer engine]
        D[ droplink-content-v1 DataChannel ]
        R[Receiver transfer engine and bounded assembly]
    end
    S -->|Authorized REST operations| API
    R -->|Authorized REST operations| API
    API -->|Transfer notifications and revisions| HUB
    HUB --> S
    HUB --> R
    S -->|Versioned controls and binary chunks| D
    D -->|Peer content and completion acknowledgement| R
```

| Owner | Responsibility | Trust limit |
|---|---|---|
| Backend | Authenticate each request; validate session membership, approved permission, transfer identity, role and state; atomically reserve/release the one-transfer slot; enforce server deadlines; publish scoped, revisioned notifications; retain bounded coordination metadata. | It cannot inspect DataChannel chunks, independently verify participant progress, confirm browser assembly, or prove delivery. Reports are claims by authenticated participants. |
| Sender | Validate metadata and local file/text bounds; request admission; wait for authoritative acceptance and an open DataChannel; read incrementally; enforce backpressure; report only its observed completion after receiving a matching receiver acknowledgement. | A successful local `send()` or exhausted send loop is not delivery or completion. |
| Receiver | Independently validate offer metadata and all frames; enforce sequence, offsets, cumulative bounds and chunk count; assemble and verify the exact payload; send a completion acknowledgement only after successful validation and assembly. | Sender identity and DTLS do not remove the need to treat all peer bytes as hostile. A compromised sender can transmit before consent; the receiver must reject and discard such data. |
| Transfer engine | Own channel message handlers, frame codecs, sender reads, backpressure, receiver staging buffers, deadlines, progress and cleanup. Publish only sanitized, render-safe state to React. | A DataChannel cancel/failure frame is not backend authorization. Native browser allocations and endpoint compromise remain outside backend control. |

Session membership and transfer state are validated on every REST operation. SignalR connection IDs/groups and DataChannel messages are not authorization mechanisms. Transfer notifications are advisory; a missed notification is recovered with an authenticated status read, not by treating peer data as authority.

## 4. Transfer lifecycle and authorization

Sender and receiver are transfer-specific roles. Either approved session participant can be sender on a new transfer. The backend derives identities and roles from authentication; request bodies cannot select an actor.

| From | To | Authorized trigger and required checks |
|---|---|---|
| None | `Requested` | Either approved participant submits a valid offer while the session is authoritatively `Connected` and the slot is free. Backend binds a new transfer ID, atomically reserves the slot, increments revisions and starts the consent deadline. |
| `Requested` | `Accepted` | Only the current receiver explicitly accepts the matching transfer before its deadline. |
| `Requested` | `Rejected` | Only the current receiver rejects, or the consent deadline expires. No content is sent; release only the matching reservation. |
| `Requested` | `Cancelled` | Either approved participant cancels the exact current transfer. |
| `Requested` | `Failed` | Parent session becomes terminal or offer processing fails irrecoverably. |
| `Accepted` | `Transferring` | Sender reports start for the exact accepted transfer after it observes the DataChannel open. A sender `start` control frame alone does not authorize the transition. |
| `Transferring` | `Verifying` | Receiver has received and validated the matching end marker, sequence, offsets, and exact expected cumulative byte count, then reports that assembly/verification has begun. This includes the zero-byte case (zero chunks and zero bytes); it does not require a positive-byte progress report. An open channel alone is insufficient. |
| `Verifying` | `Completed` | Receiver reports successful validation/assembly and that it sent the acknowledgement; sender reports receiving and validating that same acknowledgement. Backend completes only after both authorized reports match. |
| Any nonterminal state | `Cancelled` | Either approved participant issues an authorized cancellation. First valid terminal transition wins; a later completion cannot overwrite it. |
| Any nonterminal state | `Failed` | Applicable timeout, malformed/excessive data report, assembly/byte failure, channel/session failure, or parent session termination. |

`Completed`, `Rejected`, `Cancelled`, and `Failed` are terminal and immutable. Operations bind the exact session and transfer IDs. A stale operation cannot mutate or release a newer reservation. The backend serializes admission, transition, revision and parent-session termination at a shared atomic boundary. It evaluates applicable deadlines before accepting a state-changing operation; `now >= deadline` means the deadline has expired.

A zero-byte transfer still requires admission, explicit consent, backend start, a valid `end` marker, receiver verification, and matching completion acknowledgement/outcome reports. It proceeds without sending a binary chunk or waiting for a positive-byte progress update; the accepted-time inactivity deadline remains a stall guard if those zero-byte steps do not complete promptly.

### 4.1 Start and verification race

The conforming sender waits for the successful backend start response before sending the DataChannel `start` control or content. The receiver does not treat that control as authority. Before processing it, the receiver must have an accepted/active transfer from an authorized REST result or reconcile with the transfer-status endpoint. The receiver can issue `Verifying` only after an authoritative `Transferring` state and a validated end marker.

If a receiver report races the sender’s REST start, the backend lock orders the operations. A verification request that reaches the backend while still `Accepted` is rejected without consuming the operation ID, advancing a revision, or extending a deadline. The receiver reconciles the authoritative snapshot and submits the operation once the state is valid. Duplicate start/report operations do not change timestamps, deadlines or revisions.

## 5. REST coordination contract

All operations use the existing bearer credential in the Authorization header and derive participant identity from the authenticated principal. No content bytes, raw text or URL are accepted in these request bodies. Implemented REST DTOs, success statuses, stable errors and rate limits are summarized in [08-REST-API.md](08-REST-API.md); SignalR transfer event schemas are implemented and documented in [09-SignalR-and-WebRTC-Signaling.md](09-SignalR-and-WebRTC-Signaling.md).

| Proposed operation | Actor and purpose | Expected coordination effect |
|---|---|---|
| `POST /api/sessions/{sessionId}/transfers` | Either approved participant creates an offer from bounded metadata. Request includes a request ID, that participant’s next admission sequence and expected session revision. | Atomically check Connected, authorization, capacity and metadata; assign a backend transfer UUID; return the caller-scoped Requested snapshot. Competing admission is busy. |
| `GET /api/sessions/{sessionId}/transfers/current` | Either approved participant reconciles the single current transfer. | Returns current/most recent retained snapshot, or an empty result, plus only the authenticated caller’s next admission sequence and next transfer-operation sequence when a transfer record is retained. Snapshot and cursor are read atomically. |
| `GET /api/sessions/{sessionId}/transfers/{transferId}` | Either approved participant reads an exact transfer. | Returns only a session-bound caller-scoped snapshot; old/unknown IDs do not disclose another session’s state. |
| `POST .../{transferId}/decision` | Current receiver accepts or rejects. | Includes operation ID and expected transfer revision. Applies only once to Requested before deadline. |
| `POST .../{transferId}/start` | Current sender reports start. | Includes operation ID and expected revision; requires Accepted and unexpired deadlines. The backend records a report, not observed DataChannel readiness. |
| `POST .../{transferId}/progress` | Current receiver reports cumulative bytes actually accepted into its validated assembly. | Includes operation ID, expected revision and byte count. Only a strictly increasing, safe integer not exceeding the declared payload may reset inactivity. |
| `POST .../{transferId}/verifying` | Current receiver reports validated end marker and begins bounded assembly/verification. | Current REST request includes operation ID, expected revision and final received-byte count. The backend does not accept or validate `chunkCount`; the receiver-side DataChannel protocol engine owns actual chunk count, sequence, offset and framing checks. |
| `POST .../{transferId}/outcome` | Either transfer participant submits its own terminal observation. | Includes operation ID, expected revision and a stable outcome/code. `Completed` needs the receiver’s ack-sent report and sender’s ack-received report. |
| `POST .../{transferId}/cancel` | Either approved participant cancels. | Includes operation ID and expected revision. Atomically terminalizes the matching transfer as Cancelled and releases only its reservation. |

### 5.1 Revisions, idempotency and bounded records

Snapshots contain session revision and transfer revision. Every accepted observable state transition increments them once. Duplicate, stale, rejected, and read-only operations do not advance revisions or extend deadlines. Mutations include a unique operation ID and expected transfer revision; the backend recognizes an exact duplicate of the most recent operation while its transfer record is retained and returns an unchanged result. Stale revisions are rejected without mutation.

Admission replay protection must survive eviction of terminal transfer data without a history table. Keep one monotonically increasing admission sequence and the last request ID plus a small result code per participant in the live session (at most two bounded entries); do not retain a transfer snapshot or metadata in these entries. A create request must use that participant's next sequence and a request ID. After authenticating the participant for this session and validating the request envelope, consume that sequence before transfer business checks, including stale-revision and busy outcomes; malformed envelopes and unauthorized requests do not consume it. This prevents replaying an old request after the slot becomes free. A duplicate sequence/request ID may return the same unchanged result while its transfer record or small result code is retained; after that record is evicted, the consumed sequence is rejected as stale. A new intentional offer requires the next sequence. Reconciliation returns only the authenticated participant operation cursor, next admission sequence, and current or most-recent snapshot. The snapshot and cursor are read atomically under the session manager lock. An absent or expired transfer has a null operation cursor; sequence exhaustion is also represented as null while a retained transfer remains visible. Counters disappear with the in-memory session.

Retain at most one active/current transfer and one most-recent resolved terminal snapshot per session. Keep a resolved terminal snapshot for at most the provisional 30-second terminal-record interval, then remove its metadata. Unresolved completion reconciliation remains the current transfer for at most its 30-second deadline. A new terminal may replace the previous resolved terminal snapshot. Old transfer IDs are rejected; per-participant admission sequence counters prevent replayed admission from creating an unintended transfer after eviction. No permanent transfer history is kept.

## 6. SignalR notifications

SignalR publishes bounded coordination only. Every event includes session ID, transfer ID, session revision, transfer revision and current transfer state as applicable. Do not include credentials, content, raw text/URLs, or unnecessary participant details.

| Event | Target | Payload boundary |
|---|---|---|
| `TransferRequested` | Other approved participant, the receiver | Transfer ID, revisions, kind and minimal offer metadata needed for explicit consent. The receiver may use `GET .../transfers/current` if this message is missed. |
| `TransferStateChanged` | Both approved participants | Transfer ID, revisions, state and a stable sanitized outcome/reason code. |
| `TransferProgress` | Both approved participants | Coalesced reported received bytes and declared total, IDs/revisions only. It is a participant report and not an independent delivery claim. |

Notifications are best-effort and non-durable. Clients discard older revisions and reconcile through authenticated REST. Notification delivery occurs outside synchronization locks. I.2B implements REST DTOs and stable errors; progress is limited to 30 requests/minute per participant and is class-limited before shared global/per-IP request quotas. I.2C implements SignalR transfer publication with a four-second progress interval and one latest-value pending slot per session.

## 7. Content metadata and receiver validation

Offer metadata is deliberately small and contains no content:

| Kind | Minimal offer fields | Content treatment |
|---|---|---|
| File | Kind, declared byte length, display filename and optional MIME hint. | Receiver treats filename and MIME as untrusted hints. It validates size independently and uses inert download behavior. |
| Text | Kind, declared UTF-16 code-unit count and UTF-8 payload-byte count. | Text is sent only over DataChannel after consent, decoded as strict UTF-8, validated against both limits and rendered as plain text. |
| Link | Kind and the same declared text lengths. | URL string is sent only over DataChannel after consent, treated as inert text, never fetched or automatically opened. |

The file size is at most 104,857,600 bytes inclusive; zero is valid. Text/link payloads are at most 10,000 UTF-16 code units and 30,000 UTF-8 bytes, excluding protocol envelopes. Reject malformed Unicode on sender and receiver. Validate all external fields before narrowing/conversion. I.2 implemented normalized filename validation with a 255 UTF-8 byte maximum and optional MIME hints limited to 127 printable ASCII characters. The enclosing offer/control JSON is bounded to 4,096 UTF-8 bytes. See the I.2A implementation decisions for the filename restrictions.

Never execute or actively render received files. Use a safe download name, strip path and control-character hazards, and treat MIME as untrusted; a generic download type is safer than active rendering. No malware scanning or malware-free guarantee is claimed. Text and links remain inert; copying is a separate explicit user action.

## 8. Version 1 DataChannel protocol

The existing DataChannel remains `droplink-content-v1`, subprotocol `droplink.v1`, reliable and ordered. I.3 implemented protocol constants, strict JSON control validation, binary frame encode/decode, negotiated message-size planning, and a safe channel transport owned by the active WebRTC controller. It sets `binaryType` to `arraybuffer`, validates session identity, supports a generation-scoped synchronous subscription, and bounds sends with cancellation-aware event-driven backpressure. I.4 introduced authoritative REST coordination and a controller-owned transfer capability. I.5 and I.6 integrated application sends and receiver assembly for files, text and links. Constructing an open channel, receiving a peer message, clicking Accept, or receiving a SignalR event does not independently authorize transfer activity. The transport checks the current state-specific capability at the actual send boundary. I.7 permits only the matching cancellation control in `Requested`; content still requires authoritative acceptance, start and matching receiver readiness. Session and transfer REST contracts are described in [08-REST-API.md](08-REST-API.md), and implemented SignalR transfer notification contracts are in [09-SignalR-and-WebRTC-Signaling.md](09-SignalR-and-WebRTC-Signaling.md).

The implementation is in `frontend/src/features/transfer/protocol/` (`transferProtocolConstants.ts`, `transferControlMessages.ts`, `binaryFrameCodec.ts`, and `protocolValidation.ts`), the transport module, the transfer coordinator and the sender and receiver engines. Codec validation remains stateless. The coordinator and engines implement sequence progression, cumulative byte accounting, transfer lifecycle, receiver authorization and assembly. A decoded frame's payload is a view into the incoming `ArrayBuffer`; it must not be retained beyond an authorized receiver's bounded ownership. Encoding creates a new frame buffer and copies the supplied payload into it. Unsubscribed messages are dropped immediately; the transport maintains no incoming replay queue.

### 8.1 JSON control frame envelope

Control frames are UTF-8 JSON text no larger than **4,096 bytes including JSON encoding**. Version 1 is strict: exact supported version and type; required fields and types; canonical session/transfer UUIDs; no unknown fields; bounded safe integers; no arbitrary error text. Reject malformed JSON, invalid Unicode, oversized controls and invalid field combinations before state mutation. Unknown type/version fails the active transfer safely; stale session/transfer IDs are ignored without affecting current state.

Common fields: `v` (integer `1`), `type`, `sessionId`, `transferId`. IDs are canonical UUID strings. Numeric fields must be `Number.isSafeInteger` in TypeScript and within the per-field bound before arithmetic or conversion.

| Type | Direction | Required type-specific fields | Ordering and effect |
|---|---|---|---|
| `start` | Sender → receiver | `kind`, `expectedBytes`, `chunkPayloadSize` | Sent only after backend reports Accepted/Transferring and sender observes the channel open. It is not consent or authorization. Receiver checks backend state before accepting content. |
| `end` | Sender → receiver | `chunkCount`, `totalBytes` | After all chunks. Receiver checks count, exact final offset/bytes and declared size; only then reports Verifying. Zero-byte transfer uses zero count and zero bytes. |
| `completion-ack` | Receiver → sender | `chunkCount`, `totalBytes` | Only after receiver validates metadata, all frames and exact size, and completes assembly. Sender accepts only matching current IDs/count/bytes and then reports its outcome. |
| `cancel` | Either → peer | `reason: "user"` | Best-effort prompt to stop local work and discard incomplete output. Backend cancellation still requires the authorized REST operation. |
| `failure` | Either → peer | A code from the stable allowlist | Best-effort sanitized failure coordination; never carries exception text. It cannot itself mutate backend authorization/state. |

Failure codes are limited to: `invalid_metadata`, `invalid_frame`, `invalid_sequence`, `size_limit`, `assembly_failed`, `channel_closed`, `operation_failed`, and `unsupported_message_size`. I.2 may refine this list before implementation but must keep it closed and non-sensitive. Duplicate identical controls are idempotent; conflicting duplicates fail the matching transfer. Controls in the wrong direction or lifecycle phase fail the active transfer. A stale transfer control is ignored, never applied to a replacement transfer.

### 8.2 Binary chunk frame

The version 1 binary frame has a fixed 56-byte header, followed by payload. Multi-byte integers use network byte order (big-endian); UUID bytes use canonical RFC network order, not a platform-specific mixed-endian GUID representation.

| Offset | Size | Field | Validation |
|---:|---:|---|---|
| 0 | 4 | ASCII magic `DLNK` | Exact match. |
| 4 | 1 | Protocol version | Exactly `1`. |
| 5 | 1 | Message type | `1` means binary content chunk; all other v1 values are rejected. |
| 6 | 2 | Reserved flags | Must be zero. |
| 8 | 16 | Session UUID | Must match current session, canonical network-order bytes. |
| 24 | 16 | Transfer UUID | Must match current active transfer. |
| 40 | 4 | Sequence number, unsigned 32-bit | Starts at zero and increments exactly; no gaps or duplicates. |
| 44 | 8 | Byte offset, unsigned 64-bit | Must equal bytes already accepted; reject overflow or value above declared size/JavaScript safe integer range. |
| 52 | 4 | Payload length, unsigned 32-bit | Must exactly equal `frame.byteLength - 56`; chunk payload is 1–16,384 bytes. |
| 56 | variable | Content payload | Binary file bytes or UTF-8 text/link bytes; no JSON/base64 wrapping. |

Validate the received frame length before reading fields; require exact `56 + payloadLength`, reject integer overflow, unsupported flags/type/version, malformed/truncated frames, oversize payload, wrong IDs, offsets and sequences. Use `DataView` big-endian accessors. Convert 64-bit offsets through `BigInt`, then verify the value is within the declared limit and `Number.MAX_SAFE_INTEGER` before converting to JavaScript `number`. Do not use unsafe numeric assertions or silently truncate.

With the approved maximum payload, the maximum complete frame is **16,440 bytes**. After SCTP negotiation, choose `chunkPayloadSize = min(16,384, negotiatedMaxMessageSize - 56)`. If the negotiated limit is missing, invalid, or at most 56 bytes, fail before sending content; if it is lower than the proposed complete frame, reduce chunks only when the transfer still satisfies the chunk-count bound. Otherwise fail explicitly with `unsupported_message_size`; never truncate. Control frames must also fit the negotiated limit.

For a transfer, all non-final chunks use the agreed `chunkPayloadSize`; the final chunk may be shorter. The `end` count must equal `ceil(expectedBytes / chunkPayloadSize)` and the received chunk count, with zero for a zero-byte transfer. This fixed-chunk rule prevents an attacker from causing an unbounded number of tiny retained chunk objects.

## 9. Buffering, memory and completed-content retention

| Limit | Approved I.1 value | Enforcement direction |
|---|---:|---|
| File payload | 104,857,600 bytes inclusive | Validate sender offer and independently count/limit receiver bytes. |
| Text/link | 10,000 UTF-16 code units and 30,000 UTF-8 bytes | Validate exact lengths and fatal UTF-8 decoding. |
| Chunk payload | 16 KiB | Reduce only to fit the negotiated message limit; fail explicitly if resource/chunk constraints cannot be met. |
| Complete binary frame | 16,440 bytes maximum | 56-byte header plus at most 16,384-byte payload; always obey negotiated maximum. |
| Outgoing DataChannel high-water | 1 MiB | Before each send, wait until `bufferedAmount + nextFrameBytes <= 1 MiB`; the single sender loop must not enqueue frames concurrently. |
| `bufferedAmountLowThreshold` | 256 KiB | Wake bounded sender backpressure waiting; cancellation and channel closure interrupt the wait. |
| JSON control | 4,096 UTF-8 bytes | Check byte length before parse and before send. |
| Receiver chunk count | 8,192 chunks per transfer | Candidate hard cap. Non-final chunks must use negotiated fixed size; expected count must fit the cap before content begins. At default 16 KiB, a 100 MiB file needs 6,400 chunks. |
| Offer metadata | 4,096 UTF-8 bytes total | Strict field allowlist; filename/MIME sub-limits finalized in I.2. |

The sender reads a selected `Blob` incrementally with `slice(offset, offset + chunkSize)` and retains at most one payload slice at a time, in addition to the bounded DataChannel queue and browser-internal copies. It does not load the whole file into a sender-side `ArrayBuffer`. Pause on `bufferedAmount`; resume at/below the low threshold. Check cancellation, current generation and deadlines between reads and sends.

The receiver validates each event’s message size and header before retaining payload. It stores no more than the declared cumulative bytes, 8,192 chunk references, and one current transfer’s assembly. A complete file can therefore retain up to 100 MiB of content in browser memory, plus bounded per-chunk/object overhead and possible assembly copies. Blob assembly may copy or retain data differently by browser; this is not constant-memory receiving or an exact process-memory cap.

Completed content is not React state. The tab-scoped owner retains a bounded collection of up to five file Blobs, with at most 150 MiB aggregate declared payload and one 100 MiB file. Before accepting, the receiver synchronously reserves a file-count slot, declared payload bytes, and an estimated four-times-declared-byte assembly budget. The provisional estimated limit is 512 MiB for retained payload plus outstanding assembly reservations; this is an application estimate, not a guarantee of browser process memory. Reservation tokens bind the exact session and transfer and are converted to entries only after assembly size and admitted metadata are verified. Capacity rejection leaves the offer available for user rejection/expiry and permits removal of retained files. Clear all removes retained entries but preserves unrelated active reservations. Session closure and generation replacement discard incomplete assembly/reservations while preserving already retained verified files. Browser memory erasure is not guaranteed.

## 10. Deadlines and precedence

All values below are provisional and unmeasured. Backend deadlines use the backend’s authoritative time source; browser operations use monotonic local deadlines. A client-side timeout does not roll back an HTTP mutation. I.2 implemented injected `TimeProvider`, operation-level deadline checks, and hosted cleanup, with deterministic boundary tests.

| Deadline | Start | Stop/reset | Expiry result |
|---|---|---|---|
| Receiver consent: 60 seconds | Backend admission transition to `Requested`. | Accepted/rejected/cancelled/failed terminal transition. Duplicate offer/decision does not extend it. | `Requested` → `Rejected`; release matching reservation; no content. |
| Transfer inactivity: 60 seconds | Backend transition to `Accepted`, not offer creation. | Reset only when authenticated receiver reports a strictly larger cumulative received byte count within expected bounds. Stop at terminal state. Sender queueing, heartbeats, duplicate reports and control frames do not reset it. | Matching nonterminal transfer → `Failed`; release reservation and incomplete client resources. |
| Receiver verification: 30 seconds | Backend accepts `Verifying` after receiver has validated the end marker, sequence and exact byte count and reports assembly/validation underway. | Receiver reports its outcome after assembly/validation, or transfer terminates. | `Failed`; receiver discards incomplete/invalid result. |
| Completion acknowledgement: 15 seconds | Backend records receiver’s successful verification and acknowledgement-sent outcome. | Backend receives matching sender acknowledgement-received outcome or transfer terminates. | `Failed`; receiver may preserve its locally verified content, sender must not report success. |
| Terminal reconciliation: 30 seconds | First participant-reported `Completed` outcome is recorded while awaiting the other participant’s report. | Both authorized reports agree, conflicting reports resolve to `Failed`, or transfer terminates. | `Failed`; never add an `Unconfirmed` state. |
| Maximum transfer duration: 30 minutes | Backend enters `Accepted`. | Terminal state. Progress cannot extend it. | Transfer → `Failed`, even if progress continues; release matching reservation. |
| Connected-session abandonment: 24 continuous hours | Both approved participants have no current authenticated SignalR registration. | Either participant establishes a current authenticated registration. A nonterminal transfer suppresses abandonment cleanup under its own deadline. | Session becomes terminal; atomically fail any remaining nonterminal transfer, revoke session authority and clean up. |

At every backend operation and cleanup pass, evaluate due deadlines with `now >= deadline` before processing a new mutation or duplicate. Precedence is: (1) terminal state; (2) unused pairing, approval or initial connection deadline; (3) consent deadline while Requested; (4) maximum transfer duration; (5) the earliest due applicable transfer inactivity, verification, acknowledgement, reconciliation, or 24-hour session-abandonment deadline. Abandonment is evaluated only after transfer deadlines and only when no nonterminal transfer remains active. At a shared boundary, expiry wins over a concurrent state-changing request. No deadline is extended by duplicate operations. Applicable deadlines run concurrently; the earliest due one wins. Zero-byte transfers do not need positive progress: they still enter Transferring, send a valid zero-count `end`, enter Verifying, and must meet verification/acknowledgement deadlines. Their inactivity clock remains governed by the accepted-time 60-second bound.

When a deadline wins, mutate only the matching transfer/session, release only its reservation, abort local read/send work, discard incomplete receiver output and release channel handlers/timers. A stale timeout callback must compare the exact transfer/session generation and cannot release a replacement reservation.

## 11. Completion, cancellation and parent termination

The receiver validates metadata, frame order, declared/cumulative bytes, complete assembly and text decoding before sending `completion-ack`. The acknowledgement contains only the matching session/transfer IDs and verified counts, not payload or hash. The receiver’s local result may be considered verified after it successfully sends that acknowledgement; the sender’s local result is successful only after it receives and validates it. The backend’s `Completed` state requires both authenticated reports and remains a record of those reports, not independent proof of receipt.

Download or copy is a separate explicit user action and is not required before completion acknowledgement. If confirmation is lost, the sender cannot show success; bounded reconciliation ends in existing `Failed` semantics. The receiver may retain verified content despite a missing sender report. Do not add `Unconfirmed`, content hashing, custom cryptography, automatic retry, or resume.

REST cancel is the authorized lifecycle operation. The sender/receiver may also send a best-effort `cancel` control frame to stop local work promptly. The first valid backend terminal transition wins. Cancellation during a completion race can leave different local observations; preserve each local terminal state and reconcile without overwriting it. A DataChannel `failure` frame is not authorization and cannot force backend state without a validated REST report.

### I.7 cancellation handling

On a local cancel action, the coordinator binds one cancellation intent to the current session generation, session, participant and transfer. It immediately stops local transfer work, aborts supported pending operations, clears pending progress and incomplete receiver reservations/assembly, and releases transfer-scoped private file/text references. Previously retained verified content is preserved. A delayed `Blob.arrayBuffer()` read cannot be force-aborted; the sender checks cancellation again when that read settles, before any subsequent send.

The coordinator attempts the existing matching DataChannel `cancel` control as best effort. This send is not awaited before REST cancellation, and its failure or backpressure cannot prevent the authorized REST operation. A peer receiving a valid matching control stops its own local work, but treats the control only as a prompt: it reconciles through REST and does not infer that the server committed `Cancelled`. The DataChannel notification may be lost, delayed or arrive after bytes have been sent or buffered; sent bytes cannot be recalled and remote termination is not guaranteed.

Cancellation remains actionable during nonterminal phases, including while a REST start, verification, outcome or progress operation is active. The coordinator records intent and stops local work immediately, but serializes REST mutations: it aborts and settles supported in-flight work, reconciles ambiguous outcomes, reads the exact current transfer and operation cursor, then submits at most one cancellation mutation using the authoritative sequence and revision. Duplicate clicks share the same pending intent. No mutation is automatically retried. Cancellation is not shown as successful until the authoritative snapshot confirms it. If `Completed`, `Failed`, `Rejected` or another terminal transition already won, that backend result is preserved.

Session termination or generation replacement invalidates the old intent and its callbacks. Exact session/transfer/generation checks prevent stale responses from changing replacement state. Existing bounded operation and reconciliation deadlines remain unchanged. This behavior improves local cancellation responsiveness but cannot guarantee immediate peer notification, abort native work the browser does not expose for cancellation, or roll back a mutation already committed by the server.

Session termination and transfer mutation share one atomic backend boundary. Parent close/expiry/failure revokes credentials and immediately fails every nonterminal transfer and releases its slot. Network notification happens after the state transition and outside locks. Clients stop file reads, close local transport as appropriate, remove handlers/timers and discard incomplete data. Previously verified completed receiver content may remain in the tab-scoped owner until user clear or tab disposal.

### Local preparation and logical-session ownership

Preparing content is a local operation and remains available for an approved, nonterminal logical session while its peer transport is interrupted or authoritative status is being reconciled. The UI may retain file selections and queue membership, text/link drafts, and already received content across peer replacement. A native file-picker result is accepted only when the logical session ID, participant ID, and owner generation captured before opening the picker still match; peer generation and transport counters do not define content ownership. Reset, explicit closure, expiry, authorization loss, or replacement of the logical session invalidates the captured result. Preparation never starts a transfer. Transfer submission, receiver consent, channel work, and continuation remain subject to their existing authoritative admission and transfer lifecycle checks. No interrupted transfer is resumed, replayed, or automatically re-admitted.

## 12. Security and resource failure policy

| Risk | Required control and residual limitation |
|---|---|
| Unauthorized request or consent bypass | Revalidate credential, session, approved permission, role, transfer ID, state and revision on every REST operation. DataChannel controls cannot accept an offer. Correct clients send no content before backend acceptance and open channel. A malicious peer can still transmit; receiver must discard pre-consent bytes. |
| Admission or cancellation race | Atomic reservation and state transition; compare exact session/transfer IDs. Timeout/session termination precedence and revision checks prevent late mutation or release of a newer slot. |
| Malformed/oversized frame, wrong sequence/offset, replayed ID | Enforce 4 KiB controls, 56-byte header, exact frame length, IDs, fixed chunk size, sequential offsets, declared bytes and 8,192-chunk bound before retaining. Ignore obsolete IDs; fail the active transfer on malformed current-transfer data. |
| Memory exhaustion or tiny chunks | One transfer, strict file/text byte caps, fixed non-final chunk size, chunk-count cap, bounded sender queue, bounded completed-content owner, explicit clear and cleanup. Browser-internal copies and a malicious endpoint’s network pressure cannot be precisely controlled. |
| False progress/completion | Only receiver may report received-byte progress; it must be strictly increasing and bounded. Completion needs receiver verification/ack-sent and sender ack-received reports. Backend cannot independently prove either claim. |
| Conflicting or late outcomes | Exact ID/revision/operation checks, bounded reconciliation, immutable terminal states. Preserve differing local outcomes; backend uses existing Failed semantics. |
| Session/credential revocation | Backend rejects all later REST operations and fails nonterminal transfers atomically. Local clients discard incomplete content. A malicious peer can ignore closure and may retain an already-established peer connection. |
| Sensitive logging and metadata | Never log credentials, authorization headers, pairing codes, content, raw text/URLs, complete frames, or unnecessary filenames. Use fixed error codes. Metadata is temporary and minimally scoped; hosting/proxy logging needs independent review. |
| Unsafe file/text presentation | Filename is sanitized; MIME is a hint only; file is never automatically rendered/executed. Text/link is inert plain text; no automatic URL navigation or fetch. No malware scan or safety guarantee. |

HTTPS/WSS remain required for production control traffic; WebRTC uses the existing DTLS-protected peer channel. This does not protect a compromised endpoint, prove peer identity beyond the existing session design, provide application-level integrity, or guarantee connectivity. Host-only ICE can fail on physical devices or across networks; no external STUN/TURN or paid relay is introduced by this design.

## 13. I.1–I.8 implementation roadmap

| Task | Scope and dependency |
|---|---|
| I.1 | This approved architecture and protocol baseline. |
| I.2 | Backend in-memory transfer lifecycle and admission: contracts, atomic slot, consent, progress/outcome reporting, revisions, deadlines, parent-session integration, bounded records, notifications, authorization and deterministic unit/integration tests. Depends on this document. |
| I.3 | Implemented version 1 control/binary codecs, strict parser, controller-owned channel transport, negotiated sizing, bounded backpressure, and deterministic tests. The user-facing flow was added in later milestones. |
| I.4 | Implemented frontend transfer state, REST contracts, request/consent UI, SignalR reconciliation and authorization handoff. I.5 and I.6 subsequently integrated content sending and assembly. |
| I.5 | Implemented frontend file slicing, backpressure, bounded receiver assembly, zero-byte handling, verification, acknowledgement, completion ownership and explicit download. Same-computer browser acceptance was developer-confirmed in I.5.4. |
| I.6 | Implemented text and link content through the same validated engine; malformed Unicode rejection, inert rendering and explicit copy behavior. All 21 same-computer browser acceptance checks were developer-confirmed. |
| I.7 | Implemented cancellation resilience, including best-effort peer control, immediate local stop, serialized authoritative cancellation, in-flight mutation reconciliation, terminal-race preservation, cleanup and regression coverage. Frontend automated verification passed and the developer confirmed 15/15 browser checks. |
| I.8 | Completed final automated verification and production-build browser acceptance (13/13 developer-confirmed checks). Phase 8 — Content Transfer accepted. |

### I.7 implementation and verification record

The coordinator binds one pending cancellation intent to the current generation, session, participant and transfer. Local work stops promptly; the existing matching DataChannel cancel control is attempted without awaiting its bounded transport send; and one authorized REST cancellation follows serialized mutation completion and exact-transfer reconciliation. The coordinator preserves the authoritative terminal result when cancellation races with completion or another terminal transition. Peer control prompts local cleanup but does not itself establish backend cancellation. Generation replacement resolves pending waiters and prevents obsolete callbacks from clearing replacement mutation or cancellation state.

The historical I.7 focused coordinator and panel regression run passed 41 tests. Full frontend verification then passed typecheck, lint, 390 tests across 34 files, and the production build. `npm audit --audit-level=low` reported zero vulnerabilities after a network-enabled retry. Backend tests were not rerun for I.7. The previously verified I.6 backend count was 165 tests, giving a historical combined baseline of 555 unique tests. Whitespace checks passed.

The developer subsequently confirmed all 15 I.7 browser acceptance checks in same-computer browser contexts:

1. Sender cancellation before receiver acceptance.
2. Sender cancellation during active transmission.
3. Receiver cancellation during active transmission.
4. Cancellation near finalization.
5. Duplicate cancellation prevention.
6. Automatic bilateral cancellation reconciliation.
7. Incomplete content remaining inaccessible.
8. Preservation of previously received content.
9. Successful subsequent transfer after cancellation.
10. Text and link cancellation.
11. Peer tab closure handling.
12. Peer reload and obsolete ownership cleanup.
13. Backend unavailability handling.
14. Simulated browser connectivity loss.
15. Successful fresh session after service restoration.

### I.8 final automated verification

The final Phase 8 automated verification ran against the pending I.1–I.7 implementation based on Phase 7 commit `31df303b557f2026d0f45e613f8575a92f36338e`. Both Debug and Release backend solution builds succeeded with zero warnings and errors. Both unit and integration test projects passed in each configuration. Each solution test run reported 165 passed, zero failed and zero skipped. Frontend typecheck and lint passed without reported warnings, all 390 tests passed across 34 files, and the production build succeeded. The combined unique count is 555 tests, counting the backend suite once. NuGet reported no vulnerable direct or transitive packages across all five projects and npm reported zero vulnerabilities. Both registry queries initially failed under sandbox restrictions and succeeded on authorized network-enabled retries.

Repository verification passed `git diff --check` and a trailing-whitespace review of all 157 tracked and untracked text files at that verification checkpoint. The pending paths corresponded to authorized Phase 8 work. The limited review found no obvious credential or private-key patterns and no tracked or untracked build/dependency artifacts or temporary files in the pending paths. Git reported existing CRLF conversion and user-level ignore-file permission warnings.

### I.8 developer-confirmed production-build browser acceptance

The developer confirmed all 13 production-build browser acceptance checks passed:

1. Fresh anonymous session creation and pairing.
2. Explicit creator approval.
3. Actual WebRTC and DataChannel readiness.
4. Bidirectional file sharing and downloading.
5. Bidirectional text and link sharing with exact content preservation.
6. Explicit clipboard copying and inert link rendering.
7. Receiver rejection without content delivery.
8. Cancellation followed by a successful subsequent transfer.
9. Multiple retained items preserved after session closure.
10. Fresh session establishment.
11. Keyboard navigation and visible focus.
12. Responsive layouts at 320px, 375px, 768px and 1440px.
13. No participant credentials persisted in `localStorage` or `sessionStorage`.

These results are developer-confirmed browser acceptance, distinct from the automated test/build/audit results above. They do not establish production-host, physical-device, or cross-network behavior. Phase 8 — Content Transfer is accepted.

Host-only ICE, physical-device and cross-network connectivity, broad browser compatibility, production hosting and independently measured browser memory consumption remain limitations. The interruption grace period remains provisional. Cancellation notifications are best effort. The backend coordinates and records authorized participant reports without independently inspecting peer-transmitted content. Automatic transfer resumption, mutation or transfer retries, reconnect, renegotiation, ICE restart, application-level file hashes and malware scanning remain outside the implemented scope. These checks do not constitute production security certification.

Each implementation task remains subject to the AGENTS.md Stage 1/Stage 2 workflow. The Phase 8 transfer features and documented acceptance are complete; future work must preserve the consent, receiver validation, acknowledgement and cleanup boundaries described here.

## 14. I.2 implementation decisions and verification

### I.2A backend domain decisions

- `Session` owns one active transfer and one most-recent terminal transfer snapshot. A new admission can begin while an earlier terminal snapshot is retained; a newer terminal transfer replaces the previous terminal snapshot. Terminal metadata is removed at its retention deadline, which is no longer than 30 seconds.
- Transfer coordination, admission, operations, session deadlines and parent-session termination share `InMemorySessionManager`'s existing lock. The Core contracts are `TransferKind`, `TransferStatus`, `TransferMetadata`, `TransferSnapshot`, `TransferOperationResult`, typed operation requests, `TransferOptions` and `TransferCleanupEvent`. No credential or content bytes are stored in transfer state.
- Admission sequence is per authenticated participant and session, starts at 1, and uses a bounded latest replay result containing operation ID, a payload fingerprint, result code and optional transfer ID. A replay does not recreate a transfer. Earlier consumed sequences remain stale after the latest replay result is replaced; sequence overflow is rejected without wrapping. When the slot is free, admission requires the exact current session revision; busy is reported before stale-revision so a competing reservation has a stable busy outcome. Both outcomes consume a structurally valid authenticated sequence. The current-transfer read also returns the authoritative session revision and caller's next sequence, including when no transfer snapshot is retained.
- Transfer operations use a per-participant monotonic sequence beginning at 1 for each transfer, plus operation ID, typed-payload fingerprint and expected transfer revision. A repeated latest sequence/operation ID with the same fingerprint returns unchanged; the same identity with changed payload conflicts. Older or skipped sequences cannot execute. Expected revisions in the past are accepted only when the exact transfer, authorized actor, current lifecycle state and deadline checks still permit that operation; a future revision is rejected. This allows independent participant reports, cancellation and monotonic progress to race under the lock without making revision equality the sole authorization check.
- A successful distinct transfer mutation increments transfer and session revisions once. Accepted strictly increasing receiver byte reports update progress and the transfer inactivity deadline; a same-byte report is an unchanged operation, and a lower or over-declared value is rejected. Duplicate operations do not update session activity, deadlines, revisions or notifications. Presence registration is tracked separately from transfer/session mutation and does not claim WebRTC readiness.
- Transfer metadata validation accepts files from zero through 104,857,600 bytes, normalizes filenames to Unicode NFC, rejects malformed Unicode, path separators, colon, control characters, dot components, Windows reserved device names, trailing spaces/dots, and names over 255 UTF-8 bytes. MIME hints are optional and limited to 127 printable ASCII characters. Text/link byte and UTF-16 declarations are bounded and must be mutually feasible; content itself is not received or verified by the backend.
- `TransferOptions.Default` uses the existing 60-second consent and inactivity, 30-second verification and reconciliation, 15-second acknowledgement, 30-minute transfer maximum, and 30-second terminal retention values. The API composition root binds optional transfer overrides from `DropLink:Transfers:{ConsentLifetime,InactivityLifetime,VerificationLifetime,AcknowledgementLifetime,ReconciliationLifetime,MaximumTransferLifetime,TerminalRetention}`. Operation-level checks and cleanup sweeps evaluate deadlines at `now >= deadline`. Only strictly increasing valid receiver progress resets transfer inactivity.
- Timeout and parent-termination transitions place typed transfer events in a bounded per-session queue. It holds at most two individual events; overflow is explicitly marked `ReconciliationRequired` with a coalesced-transition count and latest snapshot, rather than being silently represented as an unrelated session event. I.2C drains these events after transfer REST operations and from the hosted cleanup service. Publication is best effort and no network I/O occurs while holding the manager lock. A shared one-second timer flushes one latest pending progress value per session after the four-second minimum notification interval; lifecycle notifications do not wait for this timer.

The I.2A unit tests use injected fake time and controlled concurrency. They cover admission by either participant, simultaneous admission, authorization, metadata boundaries, operation and admission replay, sequence overflow, zero-byte flow, progress monotonicity, lifecycle roles, deadlines, absolute expiry, parent termination, bounded terminal retention and cancellation/completion ordering. I.2B adds WebApplicationFactory integration tests for all nine REST routes, authenticated caller-scoped cursors, success and ambiguous-mutation reconciliation, duplicate/stale operation handling, terminal retention/absence, metadata rejection, authorization, no-store responses and layered progress rate limiting. These API tests do not establish browser/network behavior or implement content transfer.

### I.3 implementation behavior and remaining frontend decisions

I.3 resolves the negotiated message-size policy and transport backpressure behavior as follows:

- `RTCPeerConnection.sctp === null` or an unavailable value is not treated as unlimited. Positive infinity follows the WebRTC API's unlimited semantics. A finite positive value is conservatively rounded down to whole bytes; zero, negative, non-finite (except positive infinity), or sub-byte values fail closed.
- The maximum binary payload is `min(16,384, negotiatedMaxMessageSize - 56)`. The sizing helper handles zero-byte transfers with zero chunks, rejects positive content when no payload byte fits, and rejects any plan requiring more than 8,192 chunks. The caller supplies the largest actual required control-frame size; each send independently validates its complete encoded size against both 4,096 bytes and the negotiated limit.
- Before send, the transport checks the entire encoded message against the negotiated limit. When `bufferedAmount + nextMessageBytes` would exceed 1 MiB, it waits for `bufferedamountlow` at 256 KiB, rechecks immediately after listener installation, and also checks channel state, cancellation and generation ownership. Only one send operation may wait or send at a time. The wait deadline is configurable and defaults to a provisional 10 seconds; it is not a measured production value. Native send success means only that the local browser accepted the bytes into its queue.
- `dispose()` aborts any pending wait, drops the subscriber, and removes message, low-water, close and error listeners. Closing the session controller disposes the transport before closing the channel. Native browser buffering and copies remain outside exact JavaScript memory accounting.
- Incoming messages are accepted only as JSON strings or `ArrayBuffer`s. The transport rejects Blob and other representations, validates protocol shape and session identity, and delivers synchronously only when a current subscriber exists. The I.3 transport has no standalone consent policy; I.5's coordinator subscriber checks the current transfer, receiver role and authoritative state before an engine retains bytes. No unsolicited data is queued by the transport.

The I.3 frontend verification completed with typecheck, lint, production build, and all 266 frontend tests passing across 23 test files. The focused protocol, transport, and WebRTC controller run passed 70 tests across five files. The npm audit initially could not reach its registry endpoint in the sandbox; a permitted network-enabled retry completed and reported zero vulnerabilities. These checks validate the implementation and deterministic test doubles, not real-browser content transfer or cross-network connectivity.

The subsequent I.5–I.7 milestones implemented and tested monotonic local scheduling, backend deadline checks, early-start reconciliation and cancellation cleanup. I.8 automated and developer-confirmed production-build browser acceptance are complete. Remaining unverified behavior includes browser memory characteristics when assembling a 100 MiB Blob, object URL download/revocation across a broader browser set, physical-device and cross-network transfer behavior, wider browser compatibility, assistive-technology behavior, and production hosting. Same-computer maximum-size file transfers were developer-confirmed in I.5.4.

Use existing verification identifiers where applicable: TC-FR-006 through TC-FR-012, TC-NFR-006, TC-NFR-009, TC-NFR-011, TC-NFR-012, TC-TH-004 through TC-TH-012, TC-TH-015, TC-TH-020, TC-TH-021, TC-SEC-003 through TC-SEC-006. Add proposed future test placeholders only when required, marked as proposed. Tests must cover concurrent admission and outcomes, replay after terminal-record eviction, duplicate reports, boundary deadlines and precedence, zero-byte completion, stale transfer IDs, parent termination, receiver limits/chunk count, backpressure/cancellation, missing acknowledgement, safe rendering/logging and two-browser transfer. Mocked tests do not establish browser/network behavior.
### I.2C verification contract clarification

The REST verification DTO accepts final received-byte count only; it does not accept `chunkCount`. This is intentional. The frontend receiver-side DataChannel engine validates actual chunk count (maximum 8,192), sequence, offsets, and framing from received frames. The backend cannot inspect those peer frames and must not represent participant-reported byte totals as independent validation. No additional backend field or domain state is needed for the approved I.2C contract. Neither byte counts nor participant reports prove content integrity.

### I.4 implementation record

The frontend transfer client implements all nine I.2 REST routes using same-origin relative Fetch requests, bearer authorization headers, `no-store`, redirect rejection, a 10-second deadline covering response-body reads, caller cancellation, and safe typed errors with parsed `Retry-After`. Mutations are never retried automatically. A cancellation or timeout can leave a mutation outcome ambiguous; the client reconciles from the caller-authenticated current-transfer endpoint and never guesses a sequence. For exact-transfer reads, a 404 falls back to current-transfer discovery.

REST `metadata.kind` is an integer in the current ASP.NET response contract (`0` File, `1` Text, `2` Link); runtime parsing rejects other values and normalizes valid values to the single frontend `TransferKind` union. SignalR uses the documented string enum representation and has separate validators. REST snapshots and the participant's own next admission/operation cursors are authoritative. Cursors that cannot be represented safely as JavaScript integers are treated as exhausted. Reconciliation does not write transfer state; it updates the existing session projection when the transfer response reports a newer session revision.

`TransferCoordinator` owns the generation/session/participant binding, one private selected `File` reference, caller-scoped cursors, mutation exclusion, safe errors, and bounded reconciliation. React state contains only safe metadata and status, never `File` objects or content. `TransferRequested`, `TransferStateChanged`, and `TransferProgress` are validated but trigger REST reads only; they cannot grant consent or authorize a transfer. Built-in automatic reconnect remains disabled in the SignalR client; SessionProvider owns bounded provider-level recovery and explicit realtime reconciliation. Initial eligibility and explicit realtime recovery both discover the current transfer; there is no polling loop. Full-page reload does not restore a session, and interrupted transfer content is not automatically resumed or replayed.

For an approved, connected participant, the UI permits selecting one file or entering text/link content and explicitly requesting a transfer. File rules include the inclusive 100 MiB limit and zero-byte support; text/link rules are specified in §I.6 below. The receiver sees only approved metadata before explicit acceptance. The countdown is presentation-only; at expiry the client disables controls and reconciles rather than changing backend state. Both participants can cancel an active transfer. I.5 implements file reading, transmission, receiver assembly, verification, acknowledgement, and explicit download. I.6 adds text and link entry and transfer over the same protocol.

An opaque, generation/session/transfer/participant-bound capability is issued after a validated authoritative `Accepted` snapshot while the local DataChannel is healthy, and retained across that same transfer's `Transferring` and `Verifying` states. The controller owns it and the transport checks both lifecycle and message-specific permissions before a send, after backpressure waiting, and immediately before native `RTCDataChannel.send`. It is revoked on transfer replacement/terminal state, session/credential cleanup, controller disposal, or local readiness loss. This handoff is not evidence of peer receipt or content integrity.

Transfer HTTP operations are aborted and callbacks become obsolete on session reset, termination, credential loss, or generation change. SignalR transfer events are coalesced to a bounded latest reconciliation; stale snapshots are discarded, with at most one follow-up read for a notification revision. A missing notification is handled by current-state discovery after explicit realtime recovery. Recoverable local transport interruption does not disable cancellation or status reconciliation, but it does disable new admission and capability validity.

I.4 verification used deterministic frontend tests and did not prove browser-to-browser file transfer. Developer-confirmed I.5.4 same-computer browser results are recorded in the I.5.4 acceptance section below.

### I.5 implementation record

The frontend now includes a sequential file sender, bounded receiver assembler, tab-scoped bounded received-file collection, and explicit per-file download/removal controls. Automated browser mocks do not establish real-browser transfer compatibility.

The sender retains one `File` reference bound to the admitted transfer ID and generation. It confirms the actual size matches admitted metadata, plans against the negotiated DataChannel message limit, performs the authenticated backend start mutation, and reconciles `Transferring` before sending application controls or bytes. It reads one `File.slice(...).arrayBuffer()` at a time and awaits each send. Cancellation, generation ownership, capability validity and channel readiness are checked around asynchronous reads and at the transport's native-send boundary. There is no read-ahead, retransmission or automatic resume.

For nonempty files, payload size is `min(16,384, negotiated complete-message limit - 56)`. Chunk count is `ceil(fileSize / payloadSize)` and must not exceed 8,192. Sequence and byte offset begin at zero and advance exactly by chunk. The receiver validates identity, sequence, offset, exact payload length including the last partial chunk, cumulative bytes, negotiated payload fit and end counts. It retains only validated payloads. Zero-byte files declare a valid positive payload size but send no binary frames; start, end, verification, acknowledgement and outcomes still apply. Required control messages must fit the negotiated limit. The 100 MiB limit is inclusive.

The controller-held transfer capability is bound to session, transfer, participant, role and generation. It covers the same transfer's `Requested`, `Accepted`, `Transferring` and `Verifying` states while local transport is ready. Terminal, stale, replaced or unbound states invalidate it. I.7 restricts a locally stopped transfer to a matching best-effort cancel control under the remaining valid capability. The current transport enforces this message-specific matrix:

| Authoritative state | Sender may send | Receiver may send |
|---|---|---|
| `Requested` | Cancel control only | Cancel control only |
| `Accepted` | Cancel/failure controls. Sender may perform the backend start mutation. | Cancel/failure controls |
| `Transferring` | Start/end and cancel/failure controls, binary frames after matching readiness | Matching `receiver-ready` and cancel/failure controls. Role-authorized REST progress and verification apply. |
| `Verifying` | Cancel/failure controls | Completion acknowledgement and cancel/failure controls |
| Terminal | Nothing | Nothing |

The version 1 control protocol adds exactly one message:

```json
{"v":1,"type":"receiver-ready","sessionId":"<canonical session UUID>","transferId":"<canonical transfer UUID>"}
```

The receiver subscribes while its approved connected session is bound and retains no content before authorization. If the metadata-only `start` arrives while the receiver has only `Requested` or `Accepted` state, it retains at most that one validated start for the exact session and transfer and begins bounded authoritative reconciliation. An identical duplicate is ignored without extending the deadline; a conflicting start fails closed. The receiver installs its bounded assembler only after an authoritative `Transferring` snapshot, then sends `receiver-ready`. No binary data is retained before that point. Retained metadata is discarded on terminal state, expiry, transfer replacement, authorization loss, cancellation, or disposal.

The sender starts a provisional monotonic 15-second readiness deadline before attempting the `start` send. The deadline also bounds a stalled start-control send; existing shorter transport deadlines remain effective. The sender sends no file slice, binary chunk, or zero-byte `end` marker until it receives the matching readiness control while its exact transfer capability remains valid. Timeout, cancellation, session/generation loss, or channel failure stops the send and follows existing failure mapping. There is no automatic retransmission or resume. Older clients that do not recognize `receiver-ready` fail closed; mixed-version transfer interoperability is not promised. This is a frontend protocol extension only; no backend contract changed.

Progress consists only of strictly increasing, receiver-validated cumulative bytes. The frontend keeps one in-flight progress mutation and at most one pending latest cumulative value; it does not enqueue work per received chunk. Dispatch attempts are separated by at least five seconds using a monotonic clock, including across consecutive transfers for the same participant and session generation. The bounded scheduling budget is shared by replacement coordinators in the same JavaScript runtime and expires no later than two hours after its last use. Separate browser tabs do not share this in-memory budget; backend rate limits remain authoritative.

Final progress uses the same scheduler and waits for confirmation of the final required byte count before verification. A successful HTTP mutation response and a locally accepted snapshot are tracked separately. If a mutation response is stale, the coordinator first checks whether the current authoritative transfer already satisfies that exact operation, then performs one bounded authoritative reconciliation when needed; it never overwrites a newer snapshot or retries the mutation. The final-progress waiter is resolved only by an applied authoritative snapshot for the current session generation, exact transfer, and receiver participant, with sufficient backend `receivedBytes` and a lifecycle state that permits continuation. Local assembly, sender reports, and notification payloads cannot satisfy it. Waiters settle on completion, failure, cancellation, expiry, terminal state, replacement, authorization loss, disposal, or bounded reconciliation failure. A final zero-byte transfer does not invent a positive progress report. Sender-local queued bytes are never represented as receiver progress. Cancellation clears scheduled and pending reports immediately, aborts an in-flight request, and then uses the existing authoritative cancellation operation; abort does not guarantee that the server rolled back a mutation already received.

A confirmed `429 rate_limit_exceeded` is a definitive pre-controller rejection. The rejected mutation is not replayed, does not advance the operation cursor, and does not trigger a reconciliation for each coalesced byte update. The client honors `Retry-After` (using a 60-second fallback if the header is absent), retains only genuinely newer validated progress during cooldown, and will not dispatch while the cooldown is active. It discards pending work and stops local transfer processing when its remaining inactivity estimate cannot accommodate another request. The REST API does not expose an exact inactivity deadline; the client derives an estimate from the authoritative accepted timestamp and tracks subsequent successful progress with a monotonic clock. Client/server wall-clock skew and response latency mean that this is not an exact deadline or a guarantee that a later request can succeed; backend deadline checks remain authoritative. If final progress cannot be confirmed, verification and acknowledgement do not proceed; an assembled file may remain labeled Unconfirmed, while incomplete content is discarded and backend expiry remains authoritative. Ambiguous network failures still use the existing bounded reconciliation path and are never automatically replayed.

The backend currently limits progress to 30 requests per minute per participant, 60 per minute per source IP, and 5,000 per minute globally, in addition to general HTTP limits of 120 per IP and 10,000 globally. Two local browser contexts share the source-IP budget. Frontend scheduling provides headroom under ordinary conditions but cannot guarantee immunity from shared IP/global limits, hashed limiter bucket collisions, other application requests, or independent browser runtimes. The exact server limiter responsible for the reported browser `429` remains unconfirmed; no backend rate limit was changed.

Transfer notification revisions are deduplicated against the current transfer snapshot, session generation, and already-satisfied session revision. A newer notification arriving during a read permits one bounded follow-up; duplicates and stale notifications do not trigger another read. Transfer operation responses update transfer state and caller-scoped cursors but are not treated as complete session lifecycle snapshots and do not independently trigger session-status reads. Session lifecycle/termination observation remains owned by the session provider and authoritative session-status channel. Automatic reads do not toggle the user-facing refresh spinner, and equivalent snapshots retain reducer identity to avoid unnecessary React updates. Successful mutations do not initiate a redundant follow-up read unless a newer notification arrived during the mutation.

The lifecycle is: receiver consent; sender backend start and authoritative reconciliation; start control; ordered binary chunks; end control; receiver byte/chunk validation and Blob assembly; local retention as backend-confirmation `Pending`; final receiver progress; backend `Verifying`; receiver completion acknowledgement; receiver success outcome; sender success outcome only after the matching acknowledgement and authoritative `Verifying`; backend `Completed` only after both participant outcomes. If reconciliation already shows `Verifying` or `Completed`, the receiver does not repeat the verifying mutation or acknowledgement. Native send acceptance is not proof of delivery. Missing acknowledgement cannot produce sender success. Locally verified content may remain available when backend completion is unconfirmed or fails, and the UI labels that separately.

Local failures map to the backend's fixed allowlist: invalid metadata/frame/sequence to `receiver_validation_failed`; byte/end-count mismatch to `byte_count_mismatch`; assembly errors to `assembly_failed`; channel/backpressure loss to `channel_interrupted`; other local errors to `local_transfer_failed`. Peer-provided free-form reasons and native exception details are not forwarded. Missing acknowledgement follows existing deadlines and backend `Failed` semantics; the frontend introduces no `Unconfirmed` backend state.

The sender owns at most one bound `File`, one active slice read and one current encoded frame. Receiver assembly retains no more than 100 MiB in at most 8,192 chunks. Blob construction may allocate additional browser-managed copies; no exact native memory ceiling or constant-memory reception is claimed. A tab-scoped owner retains a collection of up to five verified file Blobs, at most 150 MiB aggregate retained payload, and at most 512 MiB of estimated retained payload plus reserved assembly memory. An incoming reservation estimates four times the admitted file size to account for temporary copies; none of these values guarantees actual browser memory use. The React-facing snapshot is immutable metadata only and contains no Blob, reservation token, or object URL. Individual Download and Remove actions and Clear all are explicit. Receiving capacity does not block legitimate outgoing admission. Download uses generic `application/octet-stream`, creates/reuses one URL per retained item only after a user action, and does not determine whether the browser finished saving the file. Download-button busy state covers initiation only; the owner's bounded 60-second URL retention timer is independent of button state and restarts on explicit reuse. Removal, clear all, timer expiry, and owner disposal revoke URLs. Clear all does not release a separate active incoming reservation. Session closure and generation replacement preserve retained files while releasing incomplete reservations; reload naturally drops in-memory content. This is not forensic erasure.

The active transfer panel reports local verification separately from backend outcome. The received-files collection hides `Pending` items until they are authoritatively completed or their bounded completion attempt settles as `Unconfirmed` or backend `Failed`. A backend failure is shown separately and does not erase verified local content. Neither assembly nor byte-count agreement proves bilateral receipt or content integrity.

The engines, coordinator, authorization boundary, readiness extension, final-progress reconciliation and received-content owner have deterministic tests, including stale mutation responses, authoritative reconciliation, capacity boundaries, reservation conversion/cleanup, per-entry URL cleanup, early-start reconciliation and stalled start-send deadline handling. Same-computer file transfer was subsequently confirmed by the developer as recorded below. Physical-device and cross-network connectivity, browser memory behavior, and mixed-version interoperability remain unverified. Hashing, resume, retransmission, malware scanning, and persistent transfer history remain unimplemented.

### I.5.3 completion and received-file collection

The final-progress correction distinguishes an HTTP-successful mutation from an applied response. Revision-stale responses are reconciled against authoritative caller-scoped REST state once; a newer state is never replaced with an older snapshot, and the original mutation is never replayed. The receiver waits for a matching, generation-bound authoritative byte count before requesting verification. This also handles final progress deferred by the five-second scheduler or queued behind another mutation. A failed or bounded-out reconciliation settles the waiter and leaves local content unconfirmed; it cannot hang indefinitely.

After validated byte/chunk assembly, a file is locally retained with status `Pending` while backend verification, acknowledgement, and outcome reporting proceed. The active transfer panel remains visible at 100% local reception with “Finalizing transfer…” while confirmation is pending. Pending content is not listed in Received files and has no Download or Remove action there. Once authoritative `Completed` arrives, it becomes visible; a verified file can instead become visible with `Unconfirmed` or `Failed` after its bounded completion attempt settles. A local Blob is not proof of bilateral success. Existing receiver readiness, five-second progress pacing, 429 `Retry-After`, and no-automatic-mutation-retry behavior are unchanged.

The owner is private to the browser tab and exposes immutable metadata only. It uses these provisional MVP application limits: five retained files, 157,286,400 aggregate retained payload bytes (150 MiB), 104,857,600 bytes per file (100 MiB), and 536,870,912 estimated bytes (512 MiB) for retained payload plus incoming assembly reservations. Each incoming file reserves four times its declared size as an application estimate. These bounds do not guarantee actual JavaScript, native, Blob, browser-process, or operating-system memory consumption. Zero-byte files consume a count slot. Reservation is synchronous and unique per session/transfer; it is established before receiver `Accept`, held while that outcome is ambiguous, and converted to an entry only when the assembled Blob and filename match admitted metadata. Known terminal/rejected/expired outcomes, session/generation cleanup, credential loss, and disposal release incomplete reservations. A stale token cannot remove a different reservation or entry.

Each collection entry has its own identity, session/transfer binding, completion status, and at most one explicitly created `application/octet-stream` object URL. Download action state returns immediately after initiation, which does not prove browser-save completion. The URL owner expires/revokes it after 60 seconds, on reuse timer reset, individual removal, Clear all, or owner disposal. The visible Clear all action removes settled entries and their URLs but preserves a hidden Pending entry while it finalizes; a separate active incoming reservation is also unaffected. Removing a visible file recalculates incoming consent capacity. A full received-file collection does not block outgoing admission, while the backend still allows only one active transfer per session. Session closure and generation replacement discard incomplete resources but preserve retained files. Reload drops tab-memory content; this is not forensic erasure.

I.5.3 tests use synthetic/small content and deterministic state to cover stale final progress, REST reconciliation before verification, no mutation replay, waiters and reservation cleanup, exact count/payload/estimated-memory limits, duplicate and ambiguous acceptance, Blob metadata mismatch, identical filenames with distinct identities, per-entry downloads/removal/Clear all, and outgoing-admission independence. Browser memory characteristics remain unverified.

### I.5.4 transfer progress and completion presentation

The transfer coordinator publishes immutable local progress metadata scoped to the exact session generation, session ID, transfer ID, and participant role. Binary buffers, `File`/`Blob` objects, native DataChannel objects, and transport internals remain outside React state. The reducer rejects stale-generation, wrong-transfer, wrong-role, invalid-range, and regressing local updates. A replacement, terminal state, cancellation, failure, reset, or disposal clears pending visual work; current local values never authorize or advance a transfer.

Sender-local bytes count file, text, or link payload bytes whose DataChannel send operation succeeded locally. They do not prove peer receipt. Receiver-local bytes count payload bytes accepted by frame, sequence, offset, length, and cumulative-bound validation; text/link content also undergoes strict decoding and length validation. These remain distinct from the backend snapshot's receiver-reported byte count, which is a participant report, and from the backend's authoritative transfer status. The interface labels these sources separately and never treats 100% local sending as completion.

Visual updates coalesce to the latest value and are limited to approximately one scheduled update per 100 ms (at most ten ordinary updates per second). One timer is used at a time. Initial progress, phase changes, and finalizing progress are published promptly. This scheduler is independent of the existing five-second backend progress scheduler; visual callbacks do not issue REST or SignalR requests. The backend rate limit and final-progress reconciliation behavior remain unchanged.

The active file view shows its validated display name, size, phase, a bounded 0–100 accessible progress bar, and exact byte counts, while retaining the existing cancellation action. Sender phases distinguish waiting for the receiver, sending, and all payload bytes sent while awaiting receiver confirmation. Receiver phases distinguish waiting for data, receiving validated bytes, and finalizing. On receiver assembly, the active view reaches 100% and explains that successful completion is still being confirmed. A zero-byte file displays 100% only after its local end/assembly milestone; before that it displays 0%. Reduced-motion preferences disable the bar's width transition. Frequent byte changes are not placed in a live announcement region.

The received-content owner retains an assembled Pending item so its kind-specific capacity remains reserved during finalization. Received content displays settled entries only and reports visible items separately from retained payload and reservations. Clear all removes settled entries but preserves hidden Pending content and active reservations. Authoritative `Completed` reveals the matching retained item once. After the bounded completion path ends without completion, validated local content settles as `Unconfirmed`, unless authoritative `Failed` or another terminal outcome is known. Incomplete or rejected assembly is never retained as a received item.

These UI states do not extend deadlines, create mutation retries, poll, alter wire framing, change backend progress pacing, or claim content integrity. Browser timing, tab suspension, peer delivery, and whether a user has saved a downloaded file remain outside the visual progress indicator's guarantees.

I.5.4 regression coverage exercises sender/receiver progress publication, source separation, generation and role guards, zero-byte and boundary presentation, finalizing without optimistic completion, bounded outcome failure, authoritative file reveal, Pending filtering, capacity accounting, and Clear all preservation. Progress scheduling remains in the coordinator and does not add a request path.

### I.5.4 developer-confirmed browser acceptance

The developer confirmed the I.5.4 browser acceptance checks in two browser contexts on the same computer. Reported results were smooth visual progress in both contexts, accurate percentages and byte counts, a finalizing phase after local receiver assembly, hidden Pending content until authoritative completion, preservation of earlier received files, successful zero-byte transfer, and successful consecutive 10 MiB and 100 MiB transfers. A 2–3 second finalization period was accepted. These are developer-reported browser results, distinct from automated test results. They do not establish physical-device, cross-network, general browser compatibility, memory usage, or transfer performance beyond the tested scenario.

### I.6 text and link sharing

I.6 reuses backend transfer admission, receiver consent, revision and operation-sequence reconciliation, the existing reliable ordered DataChannel, protocol version 1, the existing receiver-ready handshake, binary chunk frames, progress scheduling, verification, acknowledgement, and bilateral terminal outcomes. Admission carries only existing metadata: kind, declared UTF-16 code-unit length, UTF-8 byte length, and session/transfer identifiers. Raw text and URLs are absent from REST requests/responses, SignalR notices, start controls, shared React transfer state, and diagnostics. Content is sent only after authoritative receiver acceptance and a matching `receiver-ready` control.

Text and link input is explicit; editing or pasting does not initiate a transfer. Text is multiline and may be empty, whitespace-only, or contain Unicode, emojis, special characters, and leading/trailing whitespace. The original admitted string is preserved exactly: it is not trimmed, normalized, or altered. Validation rejects unpaired UTF-16 surrogates before `TextEncoder`, then enforces at most 10,000 UTF-16 code units and 30,000 UTF-8 bytes. UTF-8 byte counts come from actual encoding. Zero-byte text follows the normal start/readiness/end/validation/completion protocol and has no fabricated positive progress.

Links use the same length limits and must be syntactically valid absolute HTTP or HTTPS URLs. Focused original-string checks reject empty or relative input, missing/unsupported schemes, embedded user information, raw whitespace/control characters, malformed percent escapes, and backslash-based representations. The native URL parser is combined with explicit authority and DNS/IP checks; valid DNS names, IDNs, trailing-dot names, IPv4/IPv6 literals, localhost/private addresses, ports, paths, queries, and fragments are allowed. The validated original string is retained and sent without parser normalization. Syntax does not imply trust: received links are never fetched, resolved, previewed, made clickable, navigated to, or opened automatically. No external validation or reputation service is used.

The sender privately binds the exact admitted content bytes and original string to the current session generation, transfer ID, and sender. Subsequent input drafts cannot replace the admitted object. Text and link bytes use the same bounded `Blob.slice`/binary frame sender as files; no raw-text DataChannel message or new wire control was added. The receiver checks the admitted kind, session and transfer IDs, sequence, offset, frame size, cumulative bytes, exact declared byte count, strict UTF-8 decoding, and exact UTF-16 length. Decoding uses fatal error handling and preserves a leading BOM as content. Link content is independently revalidated at the receiver. Incomplete or invalid content is not retained, displayed, copied, or acknowledged as validated.

The existing five-file, 157,286,400-byte aggregate, 104,857,600-byte per-file, 536,870,912-byte estimated file-memory limits, and four-times file assembly estimate remain unchanged. Text and links have separate provisional application quotas of 50 retained/reserved entries combined, 1,048,576 aggregate UTF-8 payload bytes, 30,000 bytes per entry, and 10,000 UTF-16 code units per entry. They do not consume file slots or block outgoing admission. Synchronous reservation includes pending consent/assembly and ambiguous acceptance; zero-byte content consumes an item slot. Reservations become retained entries only after complete validation and are released on authoritative failure or ownership cleanup. No content is silently overwritten or evicted.

Text/link memory estimates are bounded by these entry and payload quotas. The current owner uses an application estimate of `4 × declared UTF-8 bytes + 2 × declared UTF-16 units + 512 bytes` while reserving and `2 × retained UTF-8 bytes + 2 × retained UTF-16 units + 512 bytes` after validation. This accounts conservatively for temporary copies, the decoded string, and bounded per-item metadata; it is not a measurement or guarantee of JavaScript, Blob, native, browser-process, or operating-system memory. File memory limits remain separate.

The existing private received-content owner holds raw strings and Blobs under random entry identities; its immutable React-facing snapshots contain metadata only. Previously retained items survive later transfers, session closure, and generation replacement. Pending entries remain hidden until authoritative `Completed`, or until the existing bounded outcome process settles them as `Unconfirmed` or `Failed`; validated content may remain available with those honest statuses. Individual removal and Clear all remove settled entries only; Clear all preserves Pending content and active reservations. Owner disposal and reload clear tab-memory content. This is not forensic erasure or persistence.

Received files retain their filename, size, status, Download, and Remove actions. Received text is rendered as plain text with whitespace and line breaks preserved; received links are displayed as inert text and are not anchors. Both provide Remove and an explicit user-initiated Copy action. Clipboard success is reported only after `navigator.clipboard.writeText` resolves. Rejection or unavailable clipboard access produces a manual-copy instruction while the selectable text remains visible; there are no automatic clipboard reads, writes, or polling. Empty text remains copyable as the exact empty string.

I.6 automated tests cover text/URL validation boundaries, malformed Unicode and UTF-8, metadata-only admission, binary text payloads, receiver validation, independent retention quotas/reservations, inert rendering, clipboard success/failure, and file regression behavior. The developer confirmed all 21 I.6 manual browser checks. They included two-context text and link consent, exact Unicode/whitespace round trips, rejected input cases, no pre-consent content exposure, inert URL rendering, clipboard fallback, progress/finalization, capacity/removal, reload cleanup, and repeated I.5 file scenarios. Physical-device and cross-network behavior remain unverified.

## D.7 transport interruption and queue safety

The existing backend transfer contract remains authoritative and unchanged. Transfer snapshots expose the backend's positive `long` negotiation epoch and readiness generation as JSON numbers. The frontend accepts only positive safe-integer numbers, immediately represents them internally as canonical decimal strings, and rejects missing, non-integer, non-positive, or unsafe values. Bound transfer mutations serialize those canonical strings back to safe JSON numbers matching the existing DTO. Start, progress, verification, successful outcome, and receiver acceptance include the transport binding required by the existing operation contract. Rejection, cancellation, and failed outcome keep their existing unbound forms. A transport-bound operation is not retried after an ambiguous response.

Every active sender/receiver authorization is scoped to the logical session generation, current local peer generation, participant, exact transfer, and snapshot epoch/readiness generation. Channel work is allowed only while that identity matches the current authoritative Ready transport and the current local peer remains ready. Peer generation changes invalidate the prior capability and abort local engine work. Established interruption immediately revokes DataChannel authorization, stops sender reads and receiver assembly, aborts pending completion acknowledgement, and pauses the sequential queue without releasing its active transfer identity or queued `File` references. SignalR-only recovery does not interrupt a healthy transport; it blocks new admissions and consent acceptance until the control plane is ready while leaving already-authorized healthy DataChannel work intact. A background-to-foreground recovery attempt does not itself restart, resume, or replay transfer work. The current peer/transport binding and exact active-transfer outcome must be reconciled before explicit queue continuation.

The frontend reconciles the exact active transfer before queue continuation. It does not infer success from local byte progress or native readiness. Under the existing backend behavior, accepted/transferring work interrupted by transport loss becomes terminal `Failed`; requests not yet accepted remain subject to their consent lifecycle. If the exact active outcome is terminal and unsuccessful, remaining files stay paused until the user explicitly chooses Continue. A pending or uncertain admission remains bound to its operation/transfer identity and is not resubmitted. Terminal received content, reservations, and cleanup remain governed by the existing owner and transfer lifecycle. For a failed transfer with the backend's `transport_interrupted` reason, local selected file/text/link remains a draft; a new transfer requires a new explicit request. No active transfer is resumed, replayed, or automatically recreated on a replacement peer.

Regression coverage verifies safe wire-counter parsing/serialization, transfer admission and acceptance guards, authorization invalidation across interruption and peer/transport changes, queue pause and exact reconciliation, no automatic queue advancement, explicit continuation of remaining files, and draft preservation without request replay. These tests exercise frontend mocks and do not establish physical-device or cross-network behavior. No backend contract, transfer engine protocol, deadline, resource limit, or success semantics changed in D.7.

### D.10.5 current-peer DataChannel rebinding

`TransferCoordinator` owns one message-subscription token bound to the exact port, logical session generation and identity, and local peer generation. A bind to the same owner and port is idempotent; a temporarily absent port detaches the previous listener, and a later port is subscribed when it becomes available. The provider performs subscription-only binds at peer retirement and replacement ownership changes, so a ref-only peer-generation change does not depend on a React state effect to move the listener or trigger an unrelated REST reconciliation. The WebRTC controller returns a stable transfer-port wrapper for its current transport. Retired callbacks are rejected by subscription-token and ownership checks even if already queued, and disposal/reset removes the current listener. SignalR-only recovery with the same healthy peer and port retains its subscription.

Deterministic regressions cover repeated binds, temporary port absence, successive peer generations, provider handoff, Creator and Joiner senders, and File/Text/Link payloads sent through the replacement port only after the accepted-transfer/start/receiver-ready gate. A further same-session scenario settles an accepted transfer as transport-interrupted, preserves its text draft without replay, admits a second explicit request on the replacement generation, and verifies its bytes, end control and backend-confirmed completion acknowledgement. These are in-process simulated transport tests; physical Android picker interruption and cross-network replacement behavior still require browser acceptance.

### D.11 recovery ownership and transfer boundary

Recovery may retire and replace the native peer while the approved logical session and unsent file queue/drafts remain owned. Peer replacement does not resume or replay an active transfer. TransferCoordinator retires the prior DataChannel subscription and accepts callbacks only from the current peer subscription token and generation. New content still requires an explicit admission request, current authoritative bilateral Ready, current local peer readiness, SignalR control availability, and receiver consent. A replacement readiness rendezvous only permits authorized SDP signaling; it does not admit content or claim transport readiness. Physical Android/PC acceptance remains separate from deterministic coordinator and backend signaling tests.
