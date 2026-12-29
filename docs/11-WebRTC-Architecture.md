# DropLink — WebRTC Architecture

Version: 0.5 | Status: H.3–H.7 browser connection foundation implemented; H.8/H.8.1 same-computer browser acceptance user-confirmed

## 1. Purpose and implementation boundary

This document describes the browser peer connection first implemented in Phase 7 and the content-transfer integration added in Phase 8. It uses the authenticated SignalR signaling contract and REST session lifecycle. H.3–H.7 provide a native peer-connection factory and generation-owned controller after authoritative approved `Connecting` state and authenticated SignalR readiness. The controller conducts one initial SDP offer/answer exchange, bounded trickle ICE, observes the reliable ordered DataChannel, and reports local readiness through REST. Phase 8 uses that channel for consent-gated file, text, and link transfer with progress, cancellation, completion reconciliation, bounded temporary retention, and explicit download/copy. The user confirmed H.8/H.8.1 same-computer connectivity and I.8 production-build transfer acceptance. Physical-device and cross-network connectivity remain unverified.

Phase 7 established one initial peer connection and DataChannel after creator approval. At that milestone, file, text, and link transfer, admission, receiver consent, progress, and cancellation were not yet implemented; Phase 8 subsequently implemented and accepted those features. Automatic resume, renegotiation, and ICE restart remain unimplemented.

The backend remains authoritative for session membership, permissions, lifecycle and revision. A browser owns its peer connection, candidates, DataChannel and local observations. The backend relays signaling metadata but cannot independently observe peer connectivity or DataChannel readiness.

## 2. Requirements and decisions

The design supports connection status and failure handling in FR-004, FR-005, FR-014–FR-016 and UC-004. It preserves encrypted transport and browser capability requirements in NFR-001 and NFR-004, bounded and testable implementation in NFR-007, zero additional expenditure in NFR-010, and privacy in NFR-012. Security boundaries follow SR-001, SR-003, SR-004 and SR-006 in [06-Security-and-Threat-Model.md](06-Security-and-Threat-Model.md). Existing requirement meanings and server lifecycle states remain unchanged.

| Decision | Status |
|---|---|
| Native browser `RTCPeerConnection`, `RTCSessionDescriptionInit`, `RTCIceCandidateInit`, and `RTCDataChannel` | Approved architecture direction |
| Creator is the only initial offer initiator; joiner is the only answerer | Required by the existing backend contract |
| Creator creates exactly one reliable, ordered `droplink-content-v1` DataChannel with protocol `droplink.v1` before creating the offer | Approved architecture decision |
| Host-only ICE, `iceServers: []`, for initial development | Approved architecture decision |
| Optional configurable STUN list | Future option; provider selection requires separate approval |
| One early offer; 64 controller candidates and 128 KiB canonical candidate payload bytes collectively across inbound and outbound queues | Approved provisional engineering bounds; not measured production limits |
| Provider early ICE handoff: 16 candidates and 32 KiB canonical payload bytes; 16 recent identities | Approved bounded handoff limits |
| Controller recent candidate identities: at most 64 per direction | Approved bounded duplicate-suppression window; duplicates may recur after eviction |
| Local negotiation work cap of 20 seconds after first authoritative observation of `Connecting` | Proposed conservative client cap; not a measured or authoritative server deadline |
| Individual SignalR signaling invocation deadline of at most 10 seconds | Approved provisional engineering limit; same-computer browser acceptance passed, but this is not a measured production limit; a controller may pass a shorter remaining budget |
| Provider handoff for one validated early offer and its matching early ICE candidates, retained for 10 seconds from the first retained payload | Approved bounded handoff policy; later arrivals and duplicates do not extend it |
| JavaScript object overhead | Unquantified; browser-native allocations remain outside the explicit JS payload bounds |

## 3. Feature organization and interfaces

Keep WebRTC code in a focused feature. Do not add empty scaffold directories before the relevant implementation task.

```text
frontend/src/features/webrtc/
  model/webrtcContracts.ts
  connection/peerConnectionFactory.ts
  connection/webrtcSessionController.ts
  connection/webrtcSessionController.test.ts
```

Responsibilities and implementation status:

- `webrtcContracts.ts` defines peer-connection outcomes, local status, session-generation identity, authorization gates, monotonic deadlines, negotiation outcomes, and the existing signaling-boundary type. Validated signaling payloads remain in the H.2 signaling modules.
- `peerConnectionFactory.ts` creates a native `RTCPeerConnection` using host-only ICE (`iceServers: []`) by default and provides a narrow constructor test seam.
- `webrtcSessionController.ts` owns one native peer connection per provider-assigned peer generation. It gates initial creation on approved authoritative `Connecting` state and SignalR readiness, and gates replacement creation on an explicit backend-authorized cycle, epoch, readiness generation and live deadline. It enforces bounded local negotiation work, observes peer and expected DataChannel lifecycle, supports lifecycle cancellation, and performs idempotent cleanup. The initial and replacement entry points each permit one role-specific exchange: Creator creates one fresh negotiation ID and offer; Joiner waits for an authorized offer and answers. Both create/use the existing ordered, reliable DataChannel. ICE candidates remain bounded, deduplicated within a bounded recent window, and sent/applied sequentially under aggregate count and byte limits. A disposed or failed generation cannot be recreated.
- `SessionProvider` owns the logical session and its single recovery coordinator, separately from each native peer owner. It installs a peer-bound signaling subscription before Creator offer initiation, rejects calls from stale peer owners, and binds inbound replacement signaling to the active cycle and exact epoch/generation. After backend-authorized replacement it invalidates old ownership before disposing old resources, creates one new peer, adopts the advanced readiness generation, transfers recovery binding, and starts SDP only after fresh authoritative status; when SignalR is unavailable it joins the existing SignalR recovery coordinator. Recovery failure retires the unusable peer without automatically closing a still-valid logical session. Provider cleanup invalidates owner generations and aborts obsolete operations.
- `SessionRealtimeClient` gains typed subscriptions for `OfferReceived`, `AnswerReceived`, and `IceCandidateReceived`, plus typed `SendOffer`, `SendAnswer`, and `SendIceCandidate` invocations. It continues to own the SignalR connection and does not expose a `HubConnection` to React components.
- The H.6 provider owns the controller in a ref keyed by session and provider generation. React state receives only render-safe summaries; native objects and signaling payloads remain private.

The controller receives session/participant/role/generation identity, an authoritative authorization snapshot, the monotonic observation time, a cancellation signal, and the existing provider's typed signaling boundary. It never receives or stores the primary credential. It accepts local readiness only after SDP succeeds, the native peer `connectionState` is `connected`, and the expected reliable ordered DataChannel is `open`. Channel and peer events may arrive in either order; repeated readiness events do not cause duplicate reports. Local readiness never changes server lifecycle status.

## 4. State and lifecycle ownership

| State | Owner | Authority and cleanup |
|---|---|---|
| Session status, role, permission and revision | Backend, projected through `SessionProvider` | REST status is authoritative; SignalR lifecycle notifications trigger reconciliation. |
| SignalR connection and signaling invocation results | `SessionRealtimeClient` | Exact authenticated connection and existing invocation contracts; built-in client automatic reconnect is disabled. SessionProvider owns the bounded recovery coordinator and reuses it for provider-level reconnect and authorized signaling recovery. |
| Peer connection and native ICE state | Active H.3-H.7 controller for the current approved session generation | Browser-local observations only; generation-scoped ownership and deterministic teardown. |
| One in-band DataChannel | Active H.4-H.7 controller | Created by the creator before its offer; the joiner registers its channel handler before applying the offer. It is never used for application messages. |
| Initial SDP offer/answer, ICE candidates and negotiation ID | H.4–H.6 controller | One session- and generation-scoped exchange through existing provider methods; no renegotiation or replay. Candidate buffers are bounded and cleared on cleanup. |
| Participant credential | Existing `SessionCredentialOwner` | In-memory only; never copied into WebRTC state, signaling payloads, logs or URLs. |
| Content and transfer state | Later transfer feature | Not part of Phase 7; do not put binary buffers in React state. |

Local state such as `RTCPeerConnection.connectionState === "connected"` is not the backend session state. The backend `Connected` state means both participants made their authorized REST reports; it is not independently verified by the server.

## 5. Session activation and internal lifecycle

The backend changes `AwaitingApproval` to `Connecting` only after creator approval and immediately invalidates the pairing code. The browser must not create an offer, answer, or peer connection while the joiner is pending. The SignalR connection may already be open to receive pairing notifications, but signaling invocations remain server-authorized only for approved participants in `Connecting`.

The H.6-H.7 provider and controller expose a render-safe local lifecycle summary separate from backend lifecycle values:

| Local controller state | Meaning |
|---|---|
| `waiting_for_approval` | Pending joiner awaits creator approval. |
| `establishing` / `negotiating` | Approved participant is establishing peer resources and the one initial exchange. |
| `opening_data_channel` | The expected channel is connecting; it is not ready for application content. |
| `local_ready` / `awaiting_peer_confirmation` | Local SDP, peer and channel conditions are satisfied; the backend report is in flight or the other participant has not confirmed. |
| `connected` | Backend reports logical `Connected`, the local peer and channel are ready, and (during recovery) the coordinator confirms matching authoritative bilateral transport `Ready`. |
| `temporarily_interrupted` | Established transport is interrupted; local readiness is withdrawn and the backend-authoritative passive recovery cycle is active. The current peer remains owned during that window. Local/native readiness alone does not restore the `connected` presentation. |
| `failed` / `terminated` | Local resources are closed and no new negotiation will be attempted for this session generation. |

These are frontend implementation states, not additions to the documented server session state machine.

## 6. Negotiation flow and message ordering

Before a SignalR connection starts, register handlers for lifecycle and all three signaling events. In particular, the joiner’s signaling handlers must already be active when its pending participant connection receives approval. SignalR send completion does not prove that a browser callback has processed a message.

The creator creates and configures the expected DataChannel **before** calling `createOffer()`. It registers `onicecandidate` and other peer handlers before `setLocalDescription()`. The joiner registers `ondatachannel`, `onicecandidate`, and peer state handlers before applying the remote offer.

```mermaid
sequenceDiagram
    participant C as Creator browser
    participant API as REST session API
    participant H as SignalR hub
    participant J as Joiner browser
    participant CP as Creator peer controller
    participant JP as Joiner peer controller

    C->>API: Approve current pending participant
    API-->>J: PairingApproved and SessionStateChanged
    API-->>C: Authoritative Connecting snapshot
    Note over J: Reconcile REST status; signaling handlers were registered before approval
    C->>CP: Create RTCPeerConnection
    CP->>CP: Create expected DataChannel before createOffer
    CP->>CP: Register ICE handlers; set local offer
    CP->>H: SendOffer(sessionId, negotiationId, SDP)
    H-->>J: OfferReceived(sessionId, negotiationId, senderId, SDP)
    alt Joiner has not reconciled Connecting yet
        J->>JP: Validate and place one offer in bounded early buffer
        J->>API: Reconcile authoritative status
    end
    JP->>JP: Create peer; register ondatachannel before applying offer
    JP->>JP: Apply offer; flush matching buffered ICE
    JP->>JP: Create answer and set local answer
    JP->>H: SendAnswer(same negotiationId, SDP)
    H-->>C: AnswerReceived(sessionId, negotiationId, senderId, SDP)
    CP->>CP: Apply remote answer; flush matching buffered ICE
```

The `PairingApproved` and state notifications are sent before the creator’s successful approval request completes, but they are not processing acknowledgements. The joiner can receive `OfferReceived` while its notification-triggered REST read or UI update is still running. The one-offer buffer addresses this ordering window without changing the server contract. If the offer cannot be safely applied after an authoritative `Connecting` snapshot, close the session; do not replay it.

The provider handoff is session- and generation-scoped and retains at most one validated offer plus bounded early ICE. Buffering or receiving signaling is not authorization to create a peer connection; the controller also requires authoritative approved `Connecting` state. The joiner receives the offer before matching queued candidates. H.4 installs the joiner `datachannel` handler before applying the handed-off offer. Provider callbacks can deliver synchronously during subscription, so controller state and handlers are established before SDP work. Handoff retention expires 10 seconds after the first retained payload; duplicate messages do not extend it. Conflict, overflow, and expiry are delivered through sanitized typed failure reasons, including when the consumer subscribes after the failure.

The creator generates one fresh negotiation GUID and uses that same value for the offer, answer and all ICE candidates. The server verifies the session and negotiation IDs, roles, permission, lifecycle, payload and exact connection binding for every invocation. The server selects the recipient; the client never selects a peer connection ID or recipient.

The session status contract does not expose the counterpart participant ID after approval. H.4 therefore rejects self-originated signaling and requires a stable sender participant ID throughout the observed negotiation, while relying on the authenticated relay for creator/joiner role authorization and recipient selection. Sender consistency is a defense-in-depth check, not independent peer authentication.

## 7. Outbound and inbound ICE ordering

H.5 implements ICE exchange in the controller. It registers the native `icecandidate` listener before local-description work. A non-null candidate is normalized to the existing typed request and validated with the same session, negotiation, UTF-8, and media-identifier rules used by the SignalR contract. It never invents `sdpMid` or `sdpMLineIndex`. A browser event with `candidate === null` means gathering is complete and sends no request. An empty candidate string is preserved as an end-of-candidates message only when valid media identification is present.

ICE callbacks can occur while the role’s SDP invocation is still pending. Candidate delivery is gated by successful acceptance of the corresponding SDP invocation:

1. After `setLocalDescription(offer)`, the creator may receive ICE events before `SendOffer` completes. Hold those events in the bounded outbound queue.
2. Flush creator candidates in original callback order only when `SendOffer` returns accepted. Candidate invocation results are relay acceptance, not remote receipt.
3. After applying the offer and setting its local answer, the joiner may receive ICE events before `SendAnswer` completes. Hold them in the same bounded queue.
4. Flush joiner candidates in order only when `SendAnswer` returns accepted.
5. If the invocation fails, returns a stable error, disconnects, or has an ambiguous result, do not replay the SDP or its candidates. Clear local resources and follow fail-closed handling.

Incoming ICE can arrive before the browser has installed the matching remote description. Validate it, keep it in the bounded inbound queue, and apply it sequentially in arrival order only after `setRemoteDescription()` succeeds. Validate session, generation ownership, negotiation ID and stable remote sender before buffering. Joiners may retain early candidates until the matching offer arrives; creators bind candidates to their generated negotiation ID. Reject self-originated candidates and fail closed on sender or negotiation conflicts, malformed active-session candidates, and browser API rejection. Candidate application is not proof of peer connectivity.

The browser’s `RTCIceCandidateInit` is mapped to the backend’s exact candidate, `sdpMid`, and `sdpMLineIndex` fields. The backend permits an empty candidate string for an end-of-candidates marker only when a media identifier is supplied. A null browser event that carries no candidate or media identifier is local gathering completion and is not sent as an invented backend payload. The backend accepts authorized candidate traffic for the current negotiation, including after `Connected` while the logical session and applicable recovery authorization remain valid. The frontend uses its 20-second budget only until initial local readiness; subsequent candidate operations are individually capped at 10 seconds. Candidate delivery does not reset session abandonment or recovery deadlines.

The frontend validates UTF-8 byte bounds and malformed Unicode before sending, and validates incoming event shapes before calling browser APIs. The current backend contract allows SDP up to 16 KiB, candidate strings up to 2 KiB, and `sdpMid` up to 256 bytes. Signaling invocations are limited to 120 per participant per rolling minute and the hub allows one parallel invocation per connection. The client bounds each invocation to at most 10 seconds and does not automatically retry or replay. A timeout or cancellation after sending begins is ambiguous: it cannot prove that the relay did not accept the message. Handle `signaling_rate_limited` as a negotiation failure; do not silently discard candidates and then claim success.

## 8. Bounded buffers and deadlines

The approved provisional limits are applied as follows:

| Resource | Proposed cap | Expiry |
|---|---:|---|
| Validated early SDP offer | One offer, no more than 16 KiB UTF-8 | Fixed 10-second provider handoff window or cleanup |
| Controller ICE entries | 64 entries collectively across inbound and outbound queues, including in-flight entries | 20-second establishment deadline until local readiness; each signaling invocation remains capped at 10 seconds |
| Controller candidate payload | 128 KiB collectively, using UTF-8 bytes of canonical JSON containing candidate, `sdpMid`, and `sdpMLineIndex`; in-flight entries count | Same establishment deadline until readiness; post-readiness relay and native candidate application each have a 10-second operation cap and remain subject to aggregate queue bounds |
| Provider early ICE handoff | 16 candidates and 32 KiB canonical candidate payload; one negotiation/sender identity | Fixed 10 seconds from first retained offer or candidate |
| Recent duplicate identities | 64 per direction in controller; 16 in provider handoff | Bounded FIFO eviction; cleared on cleanup |
| Negotiation identities | One session and one negotiation GUID per controller/handoff | Immediate failure on mismatch; state cleared on teardown |

Both queues account payload bytes with UTF-8 encoding of the same canonical JSON fields. The controller count and byte limits are shared across directions, and queued entries remain charged while their send or `addIceCandidate()` operation is in flight. Provider buffers are independently capped; delivery clears provider ownership before synchronously handing events to the controller, which applies its own capacity check. The combined queued payload ceiling is 80 entries and 160 KiB, excluding bounded deduplication metadata and object overhead. These are provisional, unmeasured limits and do not bound browser-internal WebRTC memory.

On overflow, expiry, or invalidation, stop negotiation and close local resources before attempting authorized REST session closure. Never silently drop a required candidate and present the connection as successful. Clear every queued string and associated metadata on timeout, reset, terminal state, authorization loss, controller replacement, unmount, or negotiation failure.

The server’s connection-establishment deadline is 30 seconds from creator approval and is authoritative. The current status and approval notification contracts do not expose its exact timestamp. The local 20-second budget starts at the first local monotonic observation of authoritative `Connecting`; controller creation delay does not restart it. It remains active until local readiness, not merely SDP completion. Each signaling invocation is capped at 10 seconds or the shorter remaining establishment budget. Once ready, the establishment timer stops, while subsequent ICE signaling remains subject to the 10-second per-invocation cap and bounded candidate processing. The provider handoff has its own fixed 10-second retention from the first payload; duplicate messages do not extend it.

After the server reaches `Connected`, it retains only bounded signaling metadata and never SDP or candidate text. Its lifetime is tied to the current authorized negotiation/recovery deadlines and terminal session cleanup; the 24-hour authenticated SignalR-absence policy governs abandoned logical sessions, not WebRTC connectivity.

## 9. DataChannel lifecycle

The active controller observes the in-band channel lifecycle. The creator calls `createDataChannel("droplink-content-v1", { protocol: "droplink.v1", ordered: true })` before creating its offer. It leaves `maxRetransmits` and `maxPacketLifeTime` unset, and validates the resulting channel as ordered, reliable, and not negotiated out of band. The joiner registers `datachannel` before applying the offer and accepts exactly one channel with the expected label, protocol, ordered setting, and no partial-reliability limits. Unexpected and duplicate channels are closed without replacing the accepted channel. Private listeners observe connecting/open/closing/closed/error, including a channel already open when observation begins, and are removed before the owned channel closes.

H.6 uses channel `open` only as one local readiness condition. No application messages, transfer, or receiver-consent protocol is implemented.

Close unexpected, duplicate, negotiated-out-of-band, or partially reliable channels immediately. Treat `open`, `closing`, `closed`, and `error` as local transport events; do not translate them directly into backend lifecycle states. A closing or failed channel stops future content eligibility. At the Phase 7 milestone, the channel carried no content and `open` did not constitute receiver consent. Phase 8 added explicit receiver consent and its bounded transfer protocol; that consent remains required before payload transmission.

## 10. Genuine connectivity reporting

Each participant may call the existing authenticated `POST /api/sessions/{sessionId}/connected` only when both conditions are true locally:

```text
RTCPeerConnection.connectionState === "connected"
expected RTCDataChannel.readyState === "open"
```

Register one in-flight report per session generation. Never report because SignalR connected, an SDP invocation succeeded, candidates were exchanged, or the peer connection alone reports connected. Reconcile status by REST and revisions; only the authoritative REST snapshot may display server status `Connected`.

The first distinct participant report leaves server state `Connecting`; only the other authorized participant's report changes it to `Connected`. A duplicate report from the same participant succeeds unchanged, without incrementing the revision, updating activity, or extending a deadline. Expiration and authorization checks take precedence. If a report outcome is ambiguous, perform one authenticated status read. If the result is `Connected` and local readiness still holds, accept it. If the result remains `Connecting`, the outcome cannot be determined safely; do not retry the mutation. Dispose local resources and attempt the authorized session close. If closure fails, local resources remain closed and the UI reports a safe failure.

The backend’s `Connected` state represents two participant reports. It is not independent server verification of ICE, a peer connection, DataChannel, or future content receipt.

## 11. ICE configuration and connectivity limits

Initial development uses host candidates only:

```ts
const rtcConfiguration: RTCConfiguration = { iceServers: [] };
```

Keep the configuration injectable so a separately approved STUN list can be added later. No public provider is selected or activated in this phase. Public STUN may expose public address information to the provider, may be blocked, and has no availability guarantee. STUN does not relay content. No TURN, paid relay, subscription or external account is introduced.

Host-only candidates may connect two browser contexts on the same device and may work on some local networks. Browser privacy controls, mDNS host candidates, network isolation and firewalls can prevent even local connectivity. Host-only configuration does not provide general cross-network connectivity. Restrictive NATs or firewalls may require relay infrastructure that is outside this zero-cost architecture. Do not promise universal direct connectivity.

WebRTC requires browser support and a secure context, with localhost treated as a development exception by browsers. Production use requires HTTPS and must retain all existing origin and TLS validation.

## 12. Failure behavior and cleanup

| Condition | Planned behavior |
|---|---|
| Initial WebRTC API unsupported or construction fails | Safe capability error; close partial resources and preserve the existing initial failure/authorized-close behavior. An authorized replacement factory failure invalidates the obsolete peer but does not automatically close a valid logical session. |
| Early offer or ICE arrives before authoritative approval state | Provider retains it within the 10-second handoff caps; deliver only after an authoritative `Connecting`, `Approved` snapshot. Handoff never authorizes peer creation. |
| Invalid, stale, duplicate-conflicting, cross-session or wrong-role signaling | Ignore only exact known duplicates; otherwise fail the negotiation safely, clear buffers and close. Never log payloads. |
| Initial offer/answer invocation returns an error or has an ambiguous outcome | Do not replay; close initial peer resources and follow the initial fail-closed behavior. Replacement never blindly replays an ambiguous offer; a matching inbound answer may establish delivery. Failure retires the replacement peer without automatically closing a valid logical session. |
| Peer connection is interrupted after establishment | Invalidate local readiness and enter the backend-authoritative bounded recovery workflow. Retain the current peer during passive recovery. Report fresh readiness only for the current cycle/epoch/readiness generation and replacement peer generation; present recovery only after authoritative bilateral `Ready`. After backend replacement authorization, provider invalidates/disposes the old peer, creates one replacement and performs one role-specific negotiation. Exhaustion alone does not close a valid logical session or resume transfers. |
| H.5 observes malformed active-negotiation ICE, sender/negotiation conflict, queue overflow, or `addIceCandidate()` rejection | Fail the negotiation, clear candidate and deduplication state, and close the local channel and peer connection. Do not silently discard a required candidate. |
| Candidate signaling is rejected, ambiguous, interrupted, or rate limited | Do not retry; fail closed and clear local negotiation resources. An ambiguous send may already have reached the relay. |
| Candidate arrives before a joiner has received its offer | Provider retains it only within its fixed bounded, epoch/cycle-bound handoff; require later offer negotiation identity match, then deliver offer first and candidates in arrival order. Expiry or mismatch is observable through the signaling consumer failure. |
| ICE or peer connection reaches definitive `failed` or `closed` before readiness | Close the DataChannel and peer connection immediately; the active provider then attempts authorized session closure. |
| Unexpected or duplicate DataChannel | Close that channel without replacing the accepted channel. |
| SignalR interruption after negotiation begins | Do not replay messages. Preserve a healthy WebRTC peer and use the bounded SignalR recovery flow. Serialize recovery-cycle use with transport recovery; do not start competing cycles. |
| Session closes, expires, fails, or authorization is lost | Remove signaling handlers, close channel and peer connection, clear buffers/timers, and clear credential state through the existing provider. |
| Browser reload, provider reset, StrictMode cleanup, or stale callback | Close resources idempotently, advance/check generation, and ignore obsolete callbacks. No peer state survives reload. |

Local cleanup runs synchronously before attempting a network close. A failed or cancelled REST close must not keep browser resources alive. Backend credential revocation blocks future authorized operations but cannot forcibly stop a malicious modified peer from retaining its established peer connection. Never claim immediate remote termination.

## 13. Security and privacy

- Use the existing per-invocation SignalR authorization and server-controlled recipient selection. A participant ID, negotiation ID, connection ID, or group name is not authorization.
- Preserve session ID, negotiation ID, role, approved permission, exact connection and lifecycle validation. The browser checks event session, role context, negotiation identity, payload shape and bounds as defense in depth.
- Never place the primary credential in the WebSocket URL or WebRTC configuration. Do not store credentials or tickets in React render state, browser storage, logs, analytics, or peer data.
- Treat SDP and ICE as sensitive transient metadata: candidates may expose local or public network addresses. Do not log, persist, include in UI errors, or retain after teardown.
- Use native browser DTLS protection. Do not implement custom cryptography. DTLS does not protect compromised endpoints or prove the identity of a peer beyond the authenticated signaling path.
- Backend syntax checks are bounded input validation, not complete SDP parsing, ICE semantic verification, endpoint trust validation, or browser interoperability proof. The receiving browser must handle WebRTC API rejection safely.
- Approved peers and compromised endpoints remain a risk. The backend cannot inspect DataChannel content or forcibly close a malicious peer’s local resources.
- Historical Phase 7 boundary: no content was transmitted at that milestone. Phase 8 later implemented receiver-consented content transfer and validation; the consent and validation requirements remain in force.

## 14. Testing and acceptance criteria

Use existing Vitest and React Testing Library infrastructure with narrow fake peer-connection and DataChannel seams. Do not install browser automation packages or claim that mocks prove connectivity.

H.3–H.6 Vitest tests cover the host-only factory, generation-scoped ownership, channel lifecycle and readiness event ordering, already-open channels, establishment deadline, late ICE, authenticated connectivity reporting, ambiguous report reconciliation, stale revision suppression, provider activation/cleanup and render-safe states, in addition to H.2–H.5 signaling and buffering cases. They are deterministic mocks and do not establish browser interoperability or connectivity.

Automated coverage should include:

- Runtime parsing, byte limits, malformed Unicode, session and negotiation identity checks, and safe errors without raw payloads.
- Handler registration before SignalR start and the approval/offer race.
- Creator creates the channel before offer generation; joiner registers `ondatachannel` before applying the offer.
- Exactly one initial creator offer and joiner answer; successful invocation result gates outbound candidate flushing.
- Candidate callbacks that precede offer/answer invocation success, arrival before remote description, preserved ordering, and end-of-candidates mapping.
- Aggregate buffer count/byte limits, in-flight accounting, recent deduplication, fixed expiry, overflow failure, and cleanup.
- Duplicate, stale, cross-session and obsolete-generation events.
- H.4 creator offer and joiner answer ordering, channel-before-offer and handler-before-remote-description ordering, negotiation ID propagation, early-answer buffering, and duplicate/conflicting sender behavior.
- Expected channel acceptance and unexpected/duplicate/partial-reliability channel rejection, including deterministic peer/channel cleanup.
- H.4 candidate-arrival fail-closed guard, unresolved native-operation deadline, cancellation, and ignored late promise completion.
- Reports only after both local connection and channel conditions; one in-flight call; ambiguous result reconciliation; no automatic mutation retry.
- Temporary `disconnected`, definitive `failed`/`closed`, 30-second backend deadline handling, terminal cleanup, StrictMode, and failed REST close after local cleanup.

Acceptance requires successful two-context session pairing, approval, creator offer, joiner answer, bidirectional ICE, expected DataChannel open, both clients reporting, and authoritative REST state `Connected`. Also verify rejection/cleanup cases, buffer limits, and that no secret or signaling payload reaches logs or persistent browser storage. First test two independent browser contexts on localhost; then test separate physical devices on a secure origin when available. Record host-only and any separately approved STUN tests separately. A successful same-device test does not establish cross-network connectivity.

## 15. H.2–H.8 implementation sequence

| Task | Scope |
|---|---|
| H.2 | Typed frontend signaling integration: validated events, method invocations, result handling, registration before connection start, a bounded single-offer handoff, and focused tests. It does not buffer ICE candidates. |
| H.3 | Peer connection ownership, factory/test seam, host-only ICE configuration, generation-aware cleanup, and tests. |
| H.4 | One in-band reliable ordered channel, creator offer/joiner answer, approval gating, early-answer buffering and deadline/cancellation cleanup. |
| H.5 | Bounded trickle ICE, SDP-acceptance gating, remote-description queue, end-of-candidates, provider handoff, deduplication, deadlines and cleanup. |
| H.6 | Implemented: live controller ownership, channel lifecycle, local readiness, one authenticated readiness report, ambiguity handling, render-safe UI and fail-closed cleanup. |
| H.7 | Implemented: failure policy, authorization-loss and terminal cleanup, provisional interruption grace, explicit local recovery/end actions, idempotent connectivity reports, operation-triggered expiration event preservation, and race regression tests. |
| H.8 | Full verification, documentation closeout, two-context manual WebRTC acceptance, and separate-device checks where available. |

This table is the historical Phase 7 implementation sequence. File, text, and link transfer required and received a separate approved Phase 8 scope, which is now implemented and accepted as documented in [12-Transfer-Architecture.md](12-Transfer-Architecture.md).

## 16. Remaining decisions and limitations

- Verify the approved provisional 64-entry/128-KiB controller queue, 16-entry/32-KiB provider handoff, 20-second local work cap, 10-second signaling invocation cap, and 10-second handoff retention with browser-generated signaling. These are not measured production values.
- Bounded FIFO deduplication suppresses recent exact duplicates only; a duplicate can be accepted again after its identity has been evicted.
- D.5.4 integrates the backend-authoritative passive workflow and ownership-safe replacement peer lifecycle. D.5.5 adds creator-only replacement negotiation, joiner answer handling, owner-bound signaling and reuse of the existing SignalR recovery coordinator. D.7 binds transfer operations to transport counters and stops obsolete DataChannel work; it does not resume a transfer on a replacement peer. The old fixed 10-second client grace is not the recovery authority.
- Decide whether an authoritative server connection-deadline timestamp is needed. The current contract does not provide one; the backend deadline remains authoritative.
- A lost first connectivity-report response cannot be distinguished from an unrecorded report while REST still says `Connecting`. The approved frontend response is one reconciliation followed by fail-closed session closure, not a retry.
- Host-only ICE will fail on some networks. Any public STUN provider requires separate review and approval; paid TURN remains excluded.
- User-confirmed H.8 browser verification covers two browser contexts on one computer only. Physical-device connectivity, cross-network connectivity, broader browser compatibility, assistive technology, and production hosting remain unverified.

## 17. H.6 implementation verification

The controller is active in the frontend after the approved authoritative lifecycle and SignalR gates. Automated regression coverage includes both peer/channel readiness event orders, already-open and terminal DataChannel events, establishment deadline and post-readiness late ICE, generation-scoped ownership, one authenticated report, REST/SignalR revision ordering, ambiguous outcome without mutation retry, abort on channel closure during reporting, synchronous signaling-handoff failure cleanup, and render-safe local status.

At the H.6 checkpoint, frontend typecheck, lint, production build, and 241 Vitest tests across 19 files passed; `npm audit --audit-level=low` reported zero vulnerabilities. These checks used deterministic mocks and did not establish live browser, real-device, or real-network connectivity. Content transfer was not implemented at that historical checkpoint; Phase 8 later implemented and accepted it.

## 18. H.7 implementation record

H.7 makes a repeated authorized connectivity report idempotent while the session remains `Connecting`. The first report does not become a second participant's report; an unchanged duplicate does not advance revision or activity, and only the distinct peer report completes the bilateral transition. Operation-triggered expiration is preserved for cleanup after the session manager releases its lock. The bounded pending-event set is constrained by configured session capacity; capacity remains occupied until cleanup drains an event. Core credentials and pairing codes are invalidated at the lifecycle transition, then cleanup revokes tickets and signaling state, terminates stale physical connections, and attempts best-effort notification. Notification failure cannot restore an expired session.

The H.7 record below describes the historical implementation at that checkpoint. Its fixed local post-establishment grace and close-on-expiry policy were superseded by the accepted D.5 backend-authoritative recovery architecture. D.5.4 added provider ownership and authorized peer replacement; replacement SDP was not yet integrated at that checkpoint. D.5.5 now starts one Creator offer or accepts the authorized Joiner offer, with owner-bound signaling and replacement-phase readiness. It does not perform ICE restart or transfer replay. D.7 adds local transfer interruption settlement and queue pause behavior, but does not resume or replay interrupted transfer content. Physical-device acceptance remains outstanding. Initial negotiation failure, authorization loss, expiry and terminal session state retain fail-closed cleanup.

At the H.7 checkpoint, the local 10-second grace was an unvalidated engineering default. D.5 later replaced it as established-transport recovery authority with backend deadlines. User-confirmed H.8 browser checks verified two contexts on the same computer; physical-device and cross-network recovery remain unverified. Content transfer was added later in Phase 8; D.7 now prevents automatic replay and permits only explicit continuation of remaining queued files after exact active-transfer settlement.

H.7 verification: backend Debug and Release builds succeeded with 0 warnings and 0 errors; Debug and Release solution tests each passed 126 tests with 0 failures and 0 skips. Frontend typecheck, lint, all 248 Vitest tests across 19 files, and production build passed. Frontend and backend dependency audits reported no vulnerabilities. These results do not include real-browser WebRTC connectivity verification.

## 19. H.8 automated verification status

The H.8 automated run reproduced the H.7 baseline: Debug and Release backend builds passed with 0 warnings and 0 errors; each backend solution test run passed 126 tests with no failures or skips; frontend typecheck, lint, 248 Vitest tests across 19 files, and production build passed; NuGet and npm audits reported no vulnerable packages. The user subsequently confirmed the same-computer, two-context browser acceptance recorded in Section 20. No physical-device or cross-network connectivity is claimed.

## 20. H.8/H.8.1 manual browser acceptance

The user confirmed the following results from two browser contexts on the same computer:

- Both native peer connections and ICE connections reached `connected`; signaling was `stable`; host candidate pairs succeeded; both DTLS transports reached `connected`; and the expected `droplink-content-v1` DataChannels opened.
- The backend reached authoritative `Connected`.
- Reload returned to Create/Join without restoring the previous session.
- End session was visible to both participants. The creator terminated an established session and the joiner observed termination. A fresh session connected, after which the joiner terminated an established session and the creator observed termination.
- No participant credentials appeared in localStorage or sessionStorage.

The H.8.1 implementation exposes End session to both creator and approved joiner in the healthy Connected state, uses the existing close operation, disposes local WebRTC resources before attempting backend closure, and disables repeated interaction while closure is pending. Focused regression tests cover both roles, closure invocation, duplicate-click prevention, pending-participant restriction, refresh, and existing recovery controls.

These are user-supplied real-browser results, not automated browser-test results. They verify the tested same-computer setup only. Physical-device and cross-network connectivity remain unverified. Host-only ICE remains configured and may fail on other network paths. At the H.8/H.8.1 checkpoint, the post-establishment interruption grace was provisional at 10 seconds; D.5 later superseded it with backend-authoritative recovery deadlines. At the H.8/H.8.1 checkpoint, the DataChannel was used for readiness observation and had no application transfer protocol; Phase 8 subsequently added and accepted file, text, and link transfer.

## 21. H.8.1 final verification

The final closure run passed backend Debug and Release builds with 0 warnings and 0 errors. Debug and Release solution tests each passed 126 tests, with 0 failures and 0 skips. The NuGet vulnerability audit reported no vulnerable packages. Frontend typecheck, lint, 252 Vitest tests across 19 files, and production build passed; the npm audit reported 0 vulnerabilities. The H.8.1 focused status-panel suite passed 11 tests covering both approved roles, closure invocation, pending-operation duplicate suppression, pending-participant restriction, refresh, and existing recovery controls. These automated results supplement but do not replace the user-supplied browser results in Section 20.

## 22. J.2 browser capability preflight

The frontend now shares one side-effect-free `RTCPeerConnection` capability check between session-entry preflight and the native peer-connection factory. Entry preflight does not construct a peer connection; Create and Join are disabled before REST calls when that required API is unavailable. Runtime construction errors continue through the existing safe failure path. The developer confirmed all 8 J.2 browser acceptance checks, including blocked requests while capability was unavailable and restored operation after removing the temporary override. The accepted prior J.2 automated result was 397 frontend tests across 35 files; typecheck, lint, production build, and npm audit passed with zero reported vulnerabilities. The historical backend test result was 165 passing tests. This preflight verifies API presence only and does not guarantee peer connectivity; physical-device, cross-network, broad browser compatibility, and production-host behavior remain unverified.

J.3 updated user-facing transfer feedback while preserving the Phase 8 consent, progress, cancellation, reconciliation, and retention behavior described in [12-Transfer-Architecture.md](12-Transfer-Architecture.md). The focused presentation tests passed 20 tests across two files; full frontend verification passed 400 tests across 35 files, typecheck, lint, and production build, and npm audit reported zero vulnerabilities. The historical 165 backend tests were not rerun. No additional browser acceptance is claimed for J.3.

## D.6 peerless recovery integration

When the logical session remains valid after peer retirement, the recovery coordinator accepts a typed peerless logical-owner identity with the last authoritative epoch and readiness generation plus the next generation floor. It can join a counterpart-started Transport cycle or, after explicit Retry or one eligible foreground-resume attempt and fresh backend eligibility, start an eligible cycle. It waits through backend-authoritative passive, replacement, and overall deadlines, reconciles status, and returns replacement authorization only from the active authoritative cycle. SessionProvider reserves and adopts a strictly newer peer generation only after backend authorization, then constructs and binds exactly one controller. Factory failure clears that reservation and leaves no current peer identity. Creator-only offer initiation and Joiner answer handling use the D.5.5 negotiation rules. Peerless workflow never reports native readiness. Foreground retry is tied to a real background/blur/pagehide-to-visible transition, runs through the existing retry/single-flight and backend rate-limit path, and is not repeated by ordinary focus/pageshow events. If an in-flight recovery retires a peer, at most one peerless follow-up is attempted for that transition. D.7 separately stops and reconciles interrupted transfer work, preserves drafts and queue-owned files, and requires explicit queue continuation; it never automatically resumes or replays an active transfer.

### D.10.5 foreground return and replacement rendezvous

The current uncommitted D.10.5 correction addresses a concrete lifecycle gap: after a peer-bound recovery workflow exhausted and retired its peer during browser suspension, foreground handlers only reconciled status and replacement readiness. They did not request a new eligible Transport attempt, so a valid logical session could remain without a usable peer. The provider now distinguishes ordinary visible reconciliation from a genuine background-to-foreground return. The latter invokes the existing retry path once; backend retry eligibility, cooldown, rolling cycle limits, deadlines, current ownership, and coordinator single-flight remain authoritative. If the workflow already in flight retires its peer, one fresh peerless follow-up may run on the same transition. It does not loop or restore obsolete peer ownership. Backend defaults bound a cycle to at most 120 seconds and session deadlines, use a 30-second passive phase and at most 30-second replacement phase, allow one replacement per cycle, limit starts to three per rolling five minutes with a 30-second cooldown, and allow six recovery-ticket issuances per participant per cycle. SignalR-only recovery continues to preserve a healthy DataChannel. This source-level correction does not establish the Android file-picker failure's exact physical trigger or prove recovery on a physical device.

Replacement rendezvous is bound to the currently authenticated connection registrations. Both approved participants announce readiness for the active cycle, epoch, and generation; the Creator binds its negotiation identity and the Joiner waits for the authorized offer. The backend relays Creator replacement SDP only after both current registered peers are prepared. A best-effort targeted notification prompts the counterpart to reannounce; foreground reconciliation can recover a missed notification. The notification is not readiness proof, signaling is not blindly replayed, and transport recovery is not complete until the existing authoritative bilateral Ready settlement. No ICE restart or transfer replay is added.

Physical Android acceptance is still required. On the deployed HTTPS origin, connect Android and PC, repeat with Android in each participant role, and wait in the native picker for 5, 15, 45, and about 150 seconds before returning. Include one run after the peer has visibly exhausted recovery. Record only elapsed time, role, visible lifecycle/peer/live-update states, and whether sharing becomes enabled; do not capture credentials, pairing codes, SDP, candidate addresses, filenames, or transferred content. Verify that the selected file remains selected, the UI reaches Ready only after both participants' authoritative readiness, no transfer starts automatically, and a new explicitly initiated consented transfer completes with matching file size/content. Repeat with repeated picker openings and a temporarily unavailable network. A failed attempt should include sanitized timestamps/state transitions and the browser/version, with raw `chrome://webrtc-internals` candidate data kept private. Same-computer browser tests and synthetic suspension do not substitute for this physical check.
