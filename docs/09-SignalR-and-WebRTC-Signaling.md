# DropLink SignalR and WebRTC Signaling

Version: 0.1 | Status: Implemented backend signaling contract; production deployment not approved

This document is the frontend integration reference for the current backend real-time contract. It documents session coordination, transfer lifecycle notifications, and bounded SDP/ICE signaling used by the active browser WebRTC integration. The browser owns one initial `RTCPeerConnection`, one SDP offer/answer exchange, bounded trickle ICE, and the expected reliable ordered DataChannel. Accepted Phase 8 functionality uses that channel for file, text, and link sharing after explicit creator approval and receiver consent, with progress, cancellation, authoritative completion reconciliation, and bounded temporary retention. Downloads and clipboard copies are explicit user actions. The user confirmed same-computer, two-context peer/ICE/DTLS connectivity, DataChannel readiness, and authoritative `Connected` during H.8/H.8.1; I.8 production-build browser acceptance covered content sharing. Physical-device, cross-network, and production-host behavior remain unverified.

The related HTTP session contract is in [08-REST-API.md](08-REST-API.md). The backend source of truth is the typed hub client and request contracts in `backend/src/DropLink.Api/RealTime/`.

The implemented browser peer-connection lifecycle, candidate ordering and bounds, DataChannel shape, and connectivity-report policy are described in [11-WebRTC-Architecture.md](11-WebRTC-Architecture.md). The document distinguishes automated verification from live browser and network results.

## 1. Endpoint, transport, and development configuration

The hub is `/hubs/session`. The server maps WebSockets only. A browser client must use the SignalR JSON protocol and skip the separate negotiate request. The browser must connect over `ws:` only when the origin is itself HTTP in local development; production must use HTTPS and WSS. The API redirects ordinary HTTP to HTTPS, but a WebSocket upgrade is not a substitute for a correctly configured secure production origin.

SignalR server limits currently are:

| Setting | Value |
|---|---:|
| Detailed hub errors | Disabled |
| Maximum inbound SignalR message | 32 KiB |
| Parallel invocations per client | 1 |
| Handshake timeout | 15 seconds |
| Keep-alive interval | 15 seconds |
| Client timeout interval | 30 seconds |

The Vite development and preview proxies route `/hubs/session` to `https://localhost:5001`, enable WebSocket proxying, preserve TLS certificate validation, and preserve the browser's original `Origin`. Only these exact development origins are expected in a local API process:

```powershell
$env:DropLink__SignalR__TrustedOrigins__0 = 'http://127.0.0.1:5173'
$env:DropLink__SignalR__TrustedOrigins__1 = 'http://127.0.0.1:4173'
```

The API rejects WebSocket upgrades whose `Origin` is absent or not in its configured explicit allowlist. These localhost origins must not be copied into production configuration. Production must configure the actual browser origins, TLS termination, trusted proxy and source-IP behavior, WebSocket forwarding/timeouts, and query-string log redaction. Wildcard origins are rejected. Hosting-level request logs remain outside application control and must separately exclude query strings and `access_token` values.

The application suppresses ASP.NET Core hosting request-start diagnostics at Information level, removes `access_token` from the request query before later middleware, and the Vite logger redacts that parameter in its proxy diagnostics. These controls do not prove that external reverse proxies, hosting providers, browsers, extensions, endpoint monitoring, or infrastructure diagnostics do not retain URLs.

## 2. Connection ticket and authentication

Create a short-lived connection ticket through the authenticated REST endpoint:

```http
POST /api/sessions/{sessionId}/connection-ticket
Authorization: Bearer <participant-credential>
```

Successful response fields are exactly:

```json
{
  "ticket": "<43-character-unpadded-base64url-ticket>",
  "expiresAt": "2026-12-15T12:00:30+00:00"
}
```

The ticket is 32 random bytes encoded as unpadded Base64URL, expires 30 seconds after issue, is single-use, and is stored server-side by a SHA-256 verifier. Issuing a replacement ticket for the same participant invalidates the earlier outstanding ticket. Tickets are bounded in memory and removed after consumption, expiry, participant revocation, session termination, or cleanup. A backend restart invalidates all tickets and sessions.

Connect with `skipNegotiation: true`, WebSockets transport, and the ticket provider. SignalR places the ticket in the WebSocket URL as `access_token`; include the non-secret session ID as `sessionId`:

```text
GET /hubs/session?sessionId=<session-guid>&access_token=<temporary-ticket>
Origin: http://127.0.0.1:5173
```

The ticket is accepted only on a WebSocket `GET` to the exact hub path. The primary participant credential is never accepted as the SignalR ticket. Duplicate, malformed, expired, replayed, wrong-session, or revoked tickets fail authentication. The ticket is consumed before SignalR's protocol handshake, so a failed handshake also spends it; obtain a new ticket to retry. Ticket issuance and connection are participant-bound, and the hub checks current session membership, participant identity, role, permission, and lifecycle before registering the connection.

The ticket is a bearer secret even with a short lifetime. It must not be written to application state, analytics, error reports, telemetry, shell history, or application logs. Its query placement has residual URL exposure risk. An authenticated connection remains bound to its exact server connection ID; SignalR connection IDs and groups are not authorization mechanisms.

## 3. Connection lifetime, disconnect, and reconciliation

The backend permits at most one registered live connection for a participant in a session. A ticket is consumed once. After a network disconnect or browser reload, request a new ticket and establish a new WebSocket connection; the current implementation does not transparently restore signaling messages or peer negotiation state. A replacement connection cannot inherit a prior connection binding.

On participant removal or session termination, the server revokes tickets, removes the exact registered connection binding, then attempts a best-effort terminal notification and aborts the physical connection. The abort is idempotent. Connection cancellation is passed to in-flight signaling delivery where the SignalR transport supports it. A message already transmitted before revocation cannot be retracted, and cancellation cannot guarantee that every in-flight byte was withheld from a peer.

Notifications can be missed or arrive out of order. Each state notification includes the authoritative session `revision`. Clients should ignore state updates older than the latest revision they have applied and use the authenticated REST status endpoint as the authoritative reconciliation read. Notification delivery is not acknowledged by the backend. A participant's HTTP connectivity report is a participant-reported state, not proof of browser-to-browser network connectivity.

If the initial offer or answer is missed, or initial negotiation fails, do not replay SDP or ICE; preserve the initial fail-closed behavior. After establishment, the accepted D.5 design uses backend-authoritative, bounded transport recovery: retain the current peer during passive recovery, and create one replacement peer only after a valid backend-authorized epoch and readiness-generation advance. D.5.5 starts one replacement negotiation under that peer owner: Creator sends one fresh offer; Joiner waits for that authorized offer and sends one answer. Both directions use the existing DataChannel contract. The backend accepts Creator ICE after the replacement offer is accepted and before the answer; Joiner ICE remains blocked until answer acceptance. The backend cannot observe ICE connectivity or independently verify peer state, and recovery does not resume or replay transfer content.

The backend allows one active recovery purpose per logical session. Provider integration serializes overlapping workflows: an established WebRTC interruption observed during an active `SignalROnly` cycle is held as a bounded owner-bound observation and rechecked after authoritative cycle settlement; it does not start a competing `Transport` cycle. Replacement negotiation reuses the existing SignalR recovery coordinator when the hub is unavailable, then fetches fresh authenticated status and rechecks cycle, epoch, readiness generation and deadlines before SDP starts. SignalR recovery may use an already-active transport cycle without creating a second cycle. No polling or second SignalR retry loop is introduced. Ownership, deadline, cooldown and current backend eligibility are revalidated before any later command. Ambiguous SDP invocation results are not blindly replayed; a matching inbound answer can establish that an ambiguous Creator offer was delivered. There is no general signaling replay or proof of relay registration from session status alone.

On a genuine browser background-to-visible transition, the frontend performs its normal authoritative reconciliation and may make one backend-gated recovery attempt through the existing provider coordinator. Ordinary focus/pageshow events do not independently create cycles. The backend still bounds recovery by the session cycle deadline, passive/replacement phases, rolling cycle count, cooldown, per-participant ticket budget, and logical session expiry. This foreground path makes recovery eligible to continue after a suspended browser returns; it cannot guarantee that the browser ran timers while suspended or that the peer network is reachable.

## 3.1 Transfer lifecycle notifications

Transfer lifecycle mutations are made through the authenticated REST API in [08-REST-API.md](08-REST-API.md). SignalR events are advisory, best-effort updates; the transfer REST snapshot is authoritative after a missed event, reconnect, timeout, or ambiguous mutation response. The frontend must compare both `sessionRevision` and `transferRevision`, discard obsolete updates, and reconcile via the current or exact transfer GET operation. Reconciliation returns only the authenticated caller's next operation sequence; it does not expose the other participant's cursor or replay record.

| Event | Target | Payload |
|---|---|---|
| `TransferRequested` | Only the designated approved receiver | `sessionId`, `transferId`, `sessionRevision`, `transferRevision`, `kind`, `declaredBytes`, and applicable sanitized metadata (`fileName`, `mimeHint`, or text lengths). |
| `TransferStateChanged` | Current approved sender and receiver | Session/transfer IDs and revisions, `state`, nullable stable `reasonCode`, both participant-reported success flags, `reconciliationRequired`, and `coalescedTransitionCount` (false/zero unless cleanup transitions were coalesced). |
| `TransferProgress` | Current approved sender and receiver | Session/transfer IDs and revisions, receiver-reported cumulative `receivedBytes`, and `declaredBytes`. |

The server derives participants from the committed transfer snapshot, checks current approved membership and exact registered connection bindings immediately before delivery, and never broadcasts to arbitrary groups. Pending participants, unrelated sessions, credentials, tickets, codes, operation cursors, replay records, content bytes, raw text, and URLs are excluded. Idempotent/replayed mutations do not publish duplicates. A notification failure never rolls back the mutation.

Progress reports remain subject to the existing maximum of 30 HTTP reports per participant per minute. For delivery, the publisher sends at most one progress event per transfer per four seconds and keeps one latest-value pending slot per session. A single hosted one-second tick flushes it after the interval. Terminal or replacement transitions clear pending progress. Lifecycle events bypass this throttle. A missed event is not an error signal by itself; reconcile against REST.

Transfer deadline events discovered by transfer operations are drained after the operation and published outside the manager lock. The hosted cleanup service also drains bounded events periodically. At most two individual terminal transition records are retained per session; overflow replaces intermediates with the latest authoritative snapshot and explicit reconciliation metadata. Parent-session termination revokes session authority and closes exact connections first; transfer notifications never restore access. SignalR delivery remains best effort and does not prove that a browser received an event.

## 4. Notification contract

The server invokes these client targets with one JSON object argument. Names are case-sensitive. JSON property names are camelCase. All notification records include session-scoped data only; they contain no credentials, tickets, pairing codes, or SDP/ICE beyond the explicit signaling messages below.

| Target | Exact payload fields | Recipients |
|---|---|---|
| `PairingRequested` | `sessionId`, `pendingParticipantId`, `revision` | Current creator connection |
| `PairingApproved` | `sessionId`, `participantId`, `state`, `revision` | Approved joiner connection |
| `PairingRejected` | `sessionId`, `participantId`, `reason`, `state`, `revision` | Removed pending joiner, best effort |
| `PairingWithdrawn` | `sessionId`, `participantId`, `state`, `revision` | Withdrawing participant, best effort, and creator |
| `SessionStateChanged` | `sessionId`, `state`, `revision` | Current authorized participant connections |
| `SessionTerminated` | `sessionId`, `state`, `revision` | Connections being revoked, best effort before abort |
| `OfferReceived` | `sessionId`, `negotiationId`, `senderParticipantId`, `sdp` | Current joiner connection |
| `AnswerReceived` | `sessionId`, `negotiationId`, `senderParticipantId`, `sdp` | Current creator connection |
| `IceCandidateReceived` | `sessionId`, `negotiationId`, `senderParticipantId`, `candidate`, `sdpMid`, `sdpMLineIndex` | Other current approved participant |

Example state notification:

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "state": "Connecting",
  "revision": 7
}
```

Example signaling notification:

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "negotiationId": "e37f04e4-caa1-4ce1-b21f-327a558a2a7d",
  "senderParticipantId": "dd873812-05d0-4f6b-a706-dc29e8318b4a",
  "candidate": "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host",
  "sdpMid": "0",
  "sdpMLineIndex": 0
}
```

The `PairingRejected.reason` values are `creator_rejected` and `approval_expired` in current server flows. Notification send completion means only that the server-side SignalR send operation completed; it is not a receipt acknowledgement.

## 5. Hub methods and request contracts

Methods return a `SignalingInvocationResult` object. A successful result is `{"succeeded":true,"errorCode":null}`. An expected rejected invocation is returned as `{"succeeded":false,"errorCode":"<stable-code>"}`. Hub protocol, authorization, disconnect, and malformed JSON failures may instead fail the SignalR invocation or connection; detailed server exceptions are disabled and must not be parsed as a stable API contract.

### `SendOffer`

Only the approved creator can send one initial offer while the session is `Connecting`:

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "negotiationId": "e37f04e4-caa1-4ce1-b21f-327a558a2a7d",
  "sdp": "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
}
```

### `SendAnswer`

Only the approved joiner can answer the currently accepted offer, using the same negotiation ID:

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "negotiationId": "e37f04e4-caa1-4ce1-b21f-327a558a2a7d",
  "sdp": "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n"
}
```

### `SendIceCandidate`

Either approved participant may send candidates for the existing accepted negotiation while `Connecting` and after `Connected`, subject to current signaling authorization and recovery deadlines. Candidate traffic does not reset the 24-hour authenticated SignalR-absence clock or extend a recovery deadline.

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "negotiationId": "e37f04e4-caa1-4ce1-b21f-327a558a2a7d",
  "candidate": "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host",
  "sdpMid": "0",
  "sdpMLineIndex": 0
}
```

End-of-candidates is represented by `candidate: ""`; at least one of `sdpMid` or `sdpMLineIndex` must still be supplied. The original negotiation does not continue after `Connected`. The separately authorized D.5 replacement flow introduces a new offer/answer only after backend replacement authorization; it does not perform ICE restart. D.5.5 implements this replacement SDP flow under the current peer owner and authorized epoch.

The client invocation result example:

```json
{ "succeeded": false, "errorCode": "stale_negotiation" }
```

The stable `errorCode` values returned for expected signaling rejections are:

| Code | Meaning |
|---|---|
| `signaling_unauthorized` | Credential-derived participant, role, or exact connection binding is not authorized |
| `signaling_invalid_state` | Session lifecycle or negotiation state does not allow the operation |
| `invalid_signaling_payload` | Required field, identifier, Unicode, or payload syntax is invalid |
| `signaling_payload_too_large` | SDP or candidate exceeds its UTF-8 bound |
| `signaling_rate_limited` | Participant signaling invocation quota is exhausted |
| `negotiation_conflict` | A different negotiation already occupies the session |
| `stale_negotiation` | The negotiation identifier is absent or no longer active |
| `duplicate_offer` | An offer was already reserved for this negotiation |
| `duplicate_answer` | An answer is already accepted or being delivered |
| `signaling_peer_unavailable` | The other exact participant connection is unavailable or delivery was interrupted |
| `signaling_capacity_reached` | Bounded negotiation capacity is exhausted |

## 6. Ordering, validation, and rate limits

The server stores at most one negotiation record per active session and bounds records by configured session capacity. The creator offer must be accepted by the server-side SignalR send before an answer can be accepted. The answerer must be the approved joiner. Duplicate offers and answers, conflicting negotiation IDs, stale IDs, wrong roles, disconnected peers, expired connection deadlines, and invalid lifecycle states are rejected. The client should use a fresh random GUID for the initial negotiation ID and keep it unchanged for the corresponding offer, answer, and candidates.

Current payload validation limits:

| Payload | Limit and validation |
|---|---|
| SDP offer/answer | At most 16 KiB UTF-8; non-empty; begins with `v=0` followed by CRLF or LF; control characters other than CR, LF, and tab are rejected |
| ICE candidate | At most 2 KiB UTF-8; standard candidate token structure, supported UDP/TCP protocol, nonzero component/priority/port, candidate type, and paired extension fields are checked |
| `sdpMid` | Optional; when supplied, non-empty, no control characters, at most 256 UTF-8 bytes |
| `sdpMLineIndex` | Optional non-negative 32-bit integer |
| SignalR frame | At most 32 KiB including JSON framing and protocol overhead |

This is bounded syntax validation, not complete SDP parsing, semantic ICE validation, endpoint trust validation, or WebRTC interoperability verification. SDP and ICE may disclose local/network addressing information and must be treated as sensitive transient signaling data.

The relay permits at most 120 signaling invocations per minute for each session-participant pair. Its in-memory limiter state is bounded by the configured connection capacity and expires as calls leave the one-minute window; participant removal and session termination remove relevant entries. Hub invocations are limited to one concurrent invocation per connection. The HTTP global and per-IP limits also protect negotiation and WebSocket upgrade requests, but do not limit individual WebSocket frames. No claim is made that these controls stop a compromised authenticated endpoint from consuming network capacity.

## 7. Bilateral connectivity confirmation and REST reconciliation

After an application has performed whatever connectivity check it intends, both participants separately call:

```http
POST /api/sessions/{sessionId}/connected
Authorization: Bearer <participant-credential>
```

Both approved participants must report. The first report leaves state `Connecting`; the second distinct participant's report changes authoritative state to `Connected`. Repeating the first participant's authorized report while the session is still `Connecting` succeeds without counting as the other participant, changing revision, updating activity, or extending deadlines. Repeating after `Connected` is also idempotent. Expiration and authorization checks still take precedence. These reports are client claims, not proof that `RTCPeerConnection` is connected or that a DataChannel exists.

`GET /api/sessions/{sessionId}` returns the caller-scoped REST status, including `status` and integer `revision`. Use the REST status for reconciliation after missed notifications or reconnect; compare `revision` to discard stale notifications. REST does not contain or recover SDP, ICE state, local peer-connection objects, or candidate queues.

## 8. End-to-end flow

```mermaid
sequenceDiagram
    participant C as Creator browser
    participant J as Joiner browser
    participant H as ASP.NET Core API and SignalR
    C->>H: Create session; receive credential and pairing code
    C->>H: Request one-use connection ticket
    C->>H: WebSocket upgrade with sessionId, access_token, Origin
    J->>H: Join with pairing code; reserve pending slot
    H-->>C: PairingRequested(sessionId, pendingParticipantId, revision)
    J->>H: Request ticket; connect authenticated WebSocket
    C->>H: Approve pending participant through REST
    H-->>C: SessionStateChanged(Connecting, revision)
    H-->>J: PairingApproved and SessionStateChanged
    C->>H: SendOffer(sessionId, negotiationId, sdp)
    H-->>J: OfferReceived
    J->>H: SendAnswer(sessionId, same negotiationId, sdp)
    H-->>C: AnswerReceived
    C->>H: SendIceCandidate(...)
    H-->>J: IceCandidateReceived
    J->>H: SendIceCandidate(...)
    H-->>C: IceCandidateReceived
    C->>H: POST connected (participant report)
    J->>H: POST connected (participant report)
    H-->>C: SessionStateChanged(Connected, revision)
    H-->>J: SessionStateChanged(Connected, revision)
    Note over C,J: Later Phase 8 adds consent-gated content over the ready DataChannel
    C->>H: Close session through REST
    H-->>C: SessionTerminated (best effort), then connection abort
    H-->>J: SessionTerminated (best effort), then connection abort
```

Session closure revokes connection tickets, removes negotiation and rate-limit state, invalidates participant credentials through the session manager, removes exact connection bindings, and physically aborts the registered sockets. Terminal notification delivery is best effort and may be lost when aborting the socket. A message that was already transmitted before revocation cannot be recalled.

## 9. Recovery and deployment limitations

The backend is a single process with bounded volatile state. Restart, process recycling, host sleep, session expiry, participant removal, or session closure invalidate the session-bound ticket and connection lifecycle. A browser must obtain a fresh ticket only while its participant credential remains valid. If a session is terminal, create a new session and pair again.

Production uses the deployed Render service over its public HTTPS/WSS origin. The developer-reported deployment does not by itself verify every edge forwarding, log-retention, capacity, or security property; those provider-specific items remain tracked in [16-Deployment-and-DevOps.md](16-Deployment-and-DevOps.md). There is no mandatory paid TURN relay or paid infrastructure. Local HTTPS and Vite proxy checks do not establish real-device or real-network WebRTC connectivity.

## 10. Frontend and backend test evidence

Backend WebSocket integration tests exercise ticket authentication, session and transfer notifications, offer/answer/candidate relay, lifecycle authorization, revision reconciliation, revocation, and physical socket termination using ASP.NET Core TestServer. Transfer tests verify receiver-only admission targeting, committed lifecycle notices to both approved participants, duplicate suppression, progress coalescing, operation-triggered expiry publication, and parent-session termination. They simulate peer reports; they do not create browser peer connections or transmit application content. The frontend integration performs initial browser SDP/ICE exchange, observes peer and DataChannel readiness, and reports through the authenticated REST API. The frontend transfer implementation uses the ready DataChannel for consent-gated file, text, and link payloads; see [12-Transfer-Architecture.md](12-Transfer-Architecture.md). These backend tests do not exercise that browser content path. User-confirmed browser acceptance covers the tested same-computer setup only and does not establish physical-device or cross-network behavior.

### D.10.5 foreground return

The provider marks a background interval from visibility loss, `blur`, or `pagehide`. On return to visible, the existing coalesced REST reconciliation and replacement-readiness reannouncement still run. Only that background-to-foreground transition invokes one recovery attempt through the existing provider retry path; current backend eligibility, cooldown, recovery-cycle limits, deadlines, and ownership are revalidated. If the current workflow retires its peer, one peerless follow-up may occur on that same transition. Ordinary focus/pageshow events do not repeatedly start recovery. This is a bounded foreground policy, not a background keepalive or guarantee that a suspended browser can meet the backend deadline. A missed replacement-readiness notification is recovered by authoritative status plus participant reannouncement; targeted notification delivery itself is best effort.

J.2 added shared, side-effect-free `RTCPeerConnection` capability detection to session-entry preflight and the browser peer-connection factory. Its accepted browser checks covered blocked Create/Join requests when the API was unavailable and restored behavior after removal of the temporary override. J.3 frontend verification passed 400 tests across 35 files, typecheck, lint, and production build; npm reported zero vulnerabilities. Backend test results remain the historical 165 passed and were not rerun for J.3.
