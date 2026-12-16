# DropLink REST API

Version: 0.1 | Status: Implemented local-development API; production deployment not approved

## 1. Scope and overview

This document describes the current ASP.NET Core implementation. It covers temporary session creation and joining, participant authentication, status, lifecycle operations, short-lived SignalR connection authentication, best-effort notifications, and bounded SDP/ICE signaling metadata used by the active browser WebRTC integration. The frontend owns the peer connection and DataChannel; the backend does not carry or inspect their content. File, text, and link transfer operations are not implemented.

Local HTTPS base URL: `https://localhost:5001`. The local HTTP endpoint on port 5000 redirects to HTTPS. Vite development and preview servers proxy same-origin `/api` requests and the WebSocket-only `/hubs/session` endpoint to the HTTPS API; the proxy retains certificate verification and the browser's original `Origin` header. See [Getting started](../README.md#getting-started).

The API uses temporary, bounded, single-process in-memory session state. It has no required database, permanent account record, transfer history, or content storage. A backend restart clears sessions and rate-limit quotas. The complete implemented SignalR ticket, notification, hub method, and signaling schemas are documented in [09-SignalR-and-WebRTC-Signaling.md](09-SignalR-and-WebRTC-Signaling.md).

The REST API supports the session management path associated with FR-002, FR-004, FR-005, FR-013, FR-014, and FR-016. Relevant abuse and privacy requirements include NFR-001, NFR-011, and NFR-012; relevant session rules include BR-002–BR-018. This API does not complete the broader product requirements for sharing, consent to content, transfer progress, or cancellation.

## 2. HTTP conventions and authentication

JSON property names use camelCase. The API does not accept a session identifier or participant identifier as proof of identity. Protected operations require the participant's opaque credential in this header:

```http
Authorization: Bearer <participant-credential>
```

The current credential is 32 cryptographically random bytes encoded as canonical unpadded Base64URL (43 characters). It is a bearer secret. Keep it private and do not include it in logs, URLs, screenshots, or support messages. The API checks the credential against the route's session, participant, role, permission, and current session state. Pairing codes are discovery identifiers, not credentials.

Create and join return a raw participant credential once. Store it only as needed by the client. There is no refresh or recovery endpoint. Removing a participant, terminating/expiring a session, or restarting the backend invalidates its credential.

Successful and failed `/api` responses set `Cache-Control: no-store`. The API sends `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `X-Frame-Options: DENY`. Non-Development environments add HSTS and use generic exception responses; HTTP is redirected to HTTPS. No wildcard CORS policy is configured.

Every **401 Unauthorized** response includes `WWW-Authenticate: Bearer`, including authentication challenges and controller-generated authentication failures. The response body remains generic Problem Details with the stable `authentication_required` code.

SignalR does not accept the primary participant credential. The authenticated REST endpoint below issues a one-use, 30-second connection ticket. The future browser SignalR client must use WebSockets with negotiation skipped; the server maps no other SignalR transport. The ticket is passed only as the `access_token` query value on the exact `/hubs/session` WebSocket upgrade, together with its non-secret `sessionId`. It is consumed only on that WebSocket request, is verifier-backed in memory, and is rechecked against current participant membership. A wrong session, replay, expiry or revoked participant is rejected. The query ticket is removed from the application request query before subsequent middleware, and ASP.NET Core hosting request logs at Information level are suppressed to avoid logging request URLs. A short-lived ticket in a URL still has residual exposure risk. Production proxy, hosting and diagnostic log behavior must be separately verified and configured to redact query strings.

## 3. Endpoints

### 3.1 Create a session

`POST /api/sessions`

No request body is required. On success the API returns **201 Created**. The response contains the creator's credential and the six-digit pairing code; protect the entire response.

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "participantId": "dd873812-05d0-4f6b-a706-dc29e8318b4a",
  "credential": "<creator-credential>",
  "pairingCode": "012345",
  "expiresAt": "2026-12-14T12:05:00+00:00",
  "status": "WaitingForPeer"
}
```

`sessionId`, `participantId`, `credential`, `pairingCode`, `expiresAt`, and `status` are required response fields. The pairing code may contain leading zeroes. The code's five-minute deadline begins at creation and is not extended by a pending join.

If capacity is full or bounded code allocation fails, the API returns **503 Service Unavailable** with `session_unavailable`. The response intentionally does not distinguish these internal causes.

### 3.2 Join with a pairing code

`POST /api/sessions/join`

Requires `Content-Type: application/json`. The request must contain one `pairingCode` string with exactly six ASCII digits. Leading zeroes are significant.

```json
{ "pairingCode": "012345" }
```

On success the API atomically reserves the pending participant slot and returns **200 OK**:

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "participantId": "1cb81c78-eab4-41bd-a04d-3e46c0191e3e",
  "credential": "<pending-participant-credential>",
  "status": "AwaitingApproval",
  "permission": "Pending"
}
```

The join response does not contain the creator credential or pairing code. Invalid format returns **400** (`invalid_pairing_code_format`). A missing, unknown, expired, or unavailable code returns generic **404** (`pairing_code_unavailable`) to avoid disclosing session state. A code with a pending reservation cannot admit another participant.

### 3.3 Read participant-scoped session status

`GET /api/sessions/{id}`

Requires the credential of a participant in `{id}`. Returns **200 OK** with only the caller's participant details and the permitted pending participant ID:

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "status": "AwaitingApproval",
  "participantId": "dd873812-05d0-4f6b-a706-dc29e8318b4a",
  "role": "Creator",
  "permission": "Approved",
  "createdAt": "2026-12-14T12:00:00+00:00",
  "revision": 4,
  "pendingParticipantId": "1cb81c78-eab4-41bd-a04d-3e46c0191e3e"
}
```

`pendingParticipantId` is populated only for the creator while approval is pending; otherwise it is `null`. Status reads do not extend the session inactivity deadline. Missing, malformed, expired, revoked, or cross-session credentials receive **401 Unauthorized** with the generic `authentication_required` problem.

### 3.4 Approve or reject the current pending participant

`POST /api/sessions/{id}/approve` and `POST /api/sessions/{id}/reject`

Require the authenticated creator and a JSON request naming the currently pending participant:

```json
{ "pendingParticipantId": "1cb81c78-eab4-41bd-a04d-3e46c0191e3e" }
```

Successful operations return **200 OK** with a creator-scoped session status response. Approval requires `AwaitingApproval`, promotes the joiner, transitions the session to `Connecting`, starts the connection deadline, and immediately invalidates the pairing code. Rejection revokes the pending credential and releases the slot; the session returns to `WaitingForPeer` only while the original pairing-code deadline remains valid. Rejection never extends that deadline. Stale participant IDs and invalid lifecycle transitions cannot mutate a replacement participant or terminal session.

Missing or malformed request data returns **400** (`invalid_request`). Valid credentials with insufficient role/permission return **403** (`unauthorized`). Stale or invalid-state operations return **409** (`invalidstate` or `conflict`).

Approval returns the creator-scoped response shape below with the promoted participant ID and `Connecting` state. Rejection uses the same shape but returns `WaitingForPeer` if the original code remains valid; otherwise the session expires.

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "status": "Connecting",
  "participantId": "dd873812-05d0-4f6b-a706-dc29e8318b4a",
  "role": "Creator",
  "permission": "Approved",
  "createdAt": "2026-12-14T12:00:00+00:00",
  "revision": 5,
  "pendingParticipantId": null
}
```

### 3.5 Withdraw a pending join request

`POST /api/sessions/{id}/withdraw`

Requires the credential of the current pending joiner. On success, the pending credential is revoked, the participant slot is released, and the endpoint returns **204 No Content**. If the original pairing code remains valid, the session returns to `WaitingForPeer`; the deadline is never extended. Other callers receive an authorization or state error.

### 3.6 Report that connection setup completed

`POST /api/sessions/{id}/connected`

Requires an approved participant credential. Each approved participant reports its own connection event. Returns **200 OK** with that participant's scoped status. The session remains `Connecting` until both reports are received, then becomes `Connected`.

```json
{
  "sessionId": "b72e9d3d-650e-4ca0-9795-1a7be5019b7d",
  "status": "Connected",
  "participantId": "1cb81c78-eab4-41bd-a04d-3e46c0191e3e",
  "role": "Joiner",
  "permission": "Approved",
  "createdAt": "2026-12-14T12:00:00+00:00",
  "revision": 6,
  "pendingParticipantId": null
}
```

These reports are participant claims. They are not independent proof that a WebRTC connection exists or that a peer is reachable. The first authorized participant report leaves the session `Connecting`. Repeating that same participant's report while `Connecting` returns **200 OK** with the unchanged scoped status; it does not count as the other participant's report, increment the revision, update activity timestamps, or extend a deadline. Only a distinct authorized participant report completes the bilateral transition to `Connected`. Repeated reports after `Connected` are also idempotent. Deadline and authorization checks precede duplicate handling, so expired, terminal, unauthorized, and invalid-state requests remain rejected.

The frontend therefore makes at most one connectivity-report attempt per participant session generation. If the outcome is ambiguous, it performs at most one authenticated status read and does not retry the mutation. A returned `Connecting` status cannot establish whether that participant's report was recorded; clients retain the no-retry policy and fail closed when the outcome cannot be resolved.

### 3.7 Close a session

`POST /api/sessions/{id}/close`

Requires an approved participant credential. Success returns **200 OK** with the caller-scoped terminal status. The session is closed and its credentials are revoked. Terminal states cannot be reopened.

The response has the same status shape shown above, with `status` set to `Closed`.

### 3.8 Issue a temporary SignalR connection ticket

`POST /api/sessions/{id}/connection-ticket`

Requires the participant's primary credential in the `Authorization` header. The endpoint revalidates the credential, session membership, role, permission and lifecycle state. Both the creator and current pending participant may receive a ticket so the pending participant can receive pairing coordination when those hub operations are added. Ticket issuance does not extend session inactivity.

On success the API returns **200 OK** with `Cache-Control: no-store`:

```json
{
  "ticket": "<temporary-connection-ticket>",
  "expiresAt": "2026-12-15T12:00:30+00:00"
}
```

Tickets contain 256 bits of cryptographically random material encoded as canonical unpadded Base64URL. The server stores only a SHA-256 verifier, bound to the session and participant. There is at most one outstanding ticket per participant; issuing another invalidates its predecessor. Tickets are atomically consumed once and current membership is rechecked. Rejection, withdrawal, and session termination revoke outstanding tickets. Ticket and connection registry capacity is bounded to twice the configured maximum session count. Expired and invalid tickets are cleaned during ticket operations and the existing periodic session cleanup.

### 3.9 Session SignalR hub

The hub endpoint is `/hubs/session`. Connection authentication requires a ticket issued by section 3.8. The `access_token` URL value is accepted only for a WebSocket `GET` at this exact endpoint; the REST participant credential is not accepted by this authentication scheme. Negotiation and unrelated requests do not consume tickets, but a ticket is spent before the SignalR protocol handshake and cannot be reused if that handshake fails. Clients must use WebSockets and skip negotiation. The hub exposes only the `SendOffer`, `SendAnswer` and `SendIceCandidate` application methods. It sends typed `PairingRequested`, `PairingApproved`, `PairingRejected`, `PairingWithdrawn`, `SessionStateChanged`, `SessionTerminated`, `OfferReceived`, `AnswerReceived` and `IceCandidateReceived` events. Lifecycle events follow successful REST operations and applicable background cleanup transitions. Signaling events are sent only to the other currently approved participant through the bounded connection registry; callers cannot select a recipient or connection ID. Event payloads include the session, negotiation and server-derived sender identifiers as applicable, never credentials, tickets, verifiers or pairing codes. A terminal event may be attempted once on the exact previously authenticated connection after its registry binding is removed. Delivery is time-bounded; the server then aborts the physical SignalR connection even if delivery fails. Signaling delivery uses the exact sender and recipient bindings and is cancelled when either binding is revoked where the transport supports cancellation. An already transmitted message cannot be retracted. A client can miss the terminal event because SignalR send completion does not confirm receipt and the connection is aborted without an acknowledgement exchange. The event does not authorize later messages.

Signaling is limited to the initial negotiation. While the session is `Connecting`, the creator may send one SDP offer and the approved joiner may send one answer for that accepted offer. Either approved participant may relay ICE candidates for that negotiation while `Connecting` and after reaching `Connected`, so late candidates from the same initial ICE gathering can be delivered. Once `Connected`, new offers, answers, renegotiation, and ICE restart are rejected. Repeated offers and answers are rejected deterministically; repeated ICE candidates are relayed again and do not advance negotiation state or extend session inactivity. Stale negotiation identifiers are rejected. Signaling never marks a session `Connected`; the existing bilateral connection reports remain authoritative.

The backend keeps at most one small negotiation record per active session, containing participant/negotiation identifiers, transition flags and a deadline, never SDP or candidate text. Before `Connected`, it is bounded by the connection deadline; after a completed offer/answer reaches `Connected`, it is bounded by the session's existing inactivity deadline. It is removed when the session terminates or the applicable deadline expires. The per-participant rolling rate window is bounded by session participant capacity and expires after one minute of inactivity.

Each hub invocation completes with `{ "succeeded": true, "errorCode": null }` or `{ "succeeded": false, "errorCode": "..." }`. Stable error codes include `signaling_unauthorized`, `signaling_invalid_state`, `invalid_signaling_payload`, `signaling_payload_too_large`, `signaling_rate_limited`, `negotiation_conflict`, `stale_negotiation`, `duplicate_offer`, `duplicate_answer`, `signaling_peer_unavailable`, and `signaling_capacity_reached`. They contain no exception details. Field-level request JSON converters are scoped to signaling request DTOs; notification contract serialization remains compatible.

SDP is limited to 16 KiB UTF-8 and must have a basic `v=0` session line. An ICE candidate string is limited to 2 KiB UTF-8 and includes `sdpMid` and/or a nonnegative `sdpMLineIndex`; `sdpMid` is limited to 256 UTF-8 bytes. The end-of-candidates marker is represented by an empty candidate string with its media identifier. Malformed Unicode, control characters, missing fields and oversized payloads are rejected. Each participant is limited to 120 signaling invocations in a rolling one-minute window; reconnecting or obtaining another ticket does not reset that window. The existing SignalR receive-message limit is 32 KiB. Raw SDP and candidates are not retained or logged.

Notifications and signaling are best-effort. They have no durable queue or history, and a disconnected recipient can miss a message. A signaling call fails with a stable unavailable error when the other participant’s authorized SignalR connection is not currently registered. SignalR send completion does not prove browser receipt or successful peer connectivity. State notifications and authenticated REST status responses include the authoritative session revision so clients can ignore stale or duplicate updates and reconcile against REST. Status is authoritative while the session remains in memory. Once terminal lifecycle handling removes a session, no history remains; former participants receive an unavailable or unauthorized response and cannot retrieve a terminal snapshot. A future frontend must treat authentication failure as requiring credential/session invalidation, treat unavailable sessions as terminal for that client, and compare notification revisions with REST status before applying state. Because initial offers and answers have no durable replay, a client that disconnects or misses either message during negotiation must fail closed, close its peer connection, and require a new session. No implicit renegotiation or ICE restart is performed. If cancellation occurs during an offer or answer delivery, the pending negotiation record is removed; if delivery had already reached the peer, the server cannot retract it. Successful session operations are not rolled back when lifecycle notification delivery fails; sanitized delivery failures are logged.

WebSocket origins must exactly match an origin configured under `DropLink:SignalR:TrustedOrigins`. No origins are trusted by default, and wildcard values are invalid. For local development only, configure `http://127.0.0.1:5173` and `http://127.0.0.1:4173`; do not add these origins to production configuration. Production origins should use HTTPS. The in-memory connection registry permits one active connection per participant and is bounded by twice the configured maximum session count. Connection establishment does not change the session lifecycle state. HTTP request limits apply to HTTP requests only and do not rate-limit individual WebSocket messages. Application and Vite proxy diagnostics redact the temporary `access_token`; reverse proxies, hosting providers, and external telemetry may still log the original query string and require separate redaction configuration.

## 4. Participant permissions

| Operation | Creator (approved) | Joiner (pending) | Joiner (approved) |
|---|---:|---:|---:|
| Read own scoped status | Yes | Yes | Yes |
| Approve/reject the current join request | Yes | No | No |
| Withdraw own pending request | No | Yes | No |
| Report connection established | During `Connecting` | No | During `Connecting` |
| Close session | Yes | No | Yes |
| Issue a temporary connection ticket | Yes | Yes | Yes |

Every protected call is checked against the credential, session membership, participant identity, role, permission, resource and current lifecycle state. A connection ID, participant ID, or pairing code alone is never authorization.

## 5. Session lifecycle and deadlines

The implemented states are `WaitingForPeer`, `AwaitingApproval`, `Connecting`, `Connected`, `Closed`, `Expired`, and `Failed`. An unused code expires five minutes after creation. Approval is limited to 60 seconds and does not extend the code deadline. Connection setup is limited to 30 seconds. Ordinary session inactivity is 15 minutes; read-only status calls do not reset it. Closing, expiry, or failure is terminal. Operation-level deadline checks run even when periodic cleanup has not yet executed. There is no transfer implementation, so the documented active-transfer inactivity exemption is not exercised by this API.

These defaults preserve the planning baseline; the configurable safety bounds are listed in §8. There is no API route to report `Failed`; failure/expiry is enforced by the session engine. Session state is held in a single backend process. Restart invalidates all sessions and requires new pairing.

When an HTTP or SignalR operation discovers an expired lifecycle deadline, the session manager invalidates its credentials and pairing code synchronously and retains the transition for bounded background cleanup. The cleanup service revokes tickets, removes signaling state, reconciles and aborts stale participant connections, and attempts a best-effort terminal notification outside the session-manager lock. Pending cleanup transitions are bounded by configured session capacity; a capacity slot can remain occupied until cleanup drains its transition. Notification delivery failure does not restore the session.

## 6. Errors and status codes

Problem responses use `application/problem+json`, include `type`, `title`, `status`, `detail`, and a stable `code`, and do not echo request bodies, credentials, or pairing codes.

| HTTP status | Meaning / codes |
|---:|---|
| 200 | Join, status, approve/reject, connected, or close succeeded. |
| 201 | Session created. |
| 204 | Pending join request withdrawn. |
| 400 | `invalid_request`, `invalid_pairing_code_format`, or a typed operation error such as `invalidinput`. |
| 401 | `authentication_required`; missing, malformed, invalid, expired, revoked, or cross-session credential. Includes `WWW-Authenticate: Bearer`. |
| 403 | `unauthorized`; authenticated participant lacks the required role or permission. |
| 404 | `pairing_code_unavailable` for joins, or `notfound` for lifecycle operations. |
| 409 | `invalidstate` or `conflict` for stale or incompatible lifecycle operations. |
| 413 | `request_too_large`; session API request exceeds 4,096 bytes. |
| 415 | Unsupported media type, including non-JSON join requests. |
| 429 | `rate_limit_exceeded`; see `Retry-After` when the limiter supplies a retry duration. |
| 503 | `session_unavailable`; temporary session capacity or pairing-code allocation exhaustion. |
| 500 | Non-Development generic `internal_error`; no stack trace is returned. |

Lifecycle error codes are generated from the typed session error enum in lowercase (for example, `invalidstate`); pairing failures are deliberately collapsed to one generic code.

Example rate-limit response:

```json
{
  "type": "about:blank",
  "title": "Too many requests",
  "status": 429,
  "detail": "Request rate limit exceeded. Retry later.",
  "code": "rate_limit_exceeded"
}
```

## 7. Rate limiting and request limits

Fixed one-minute windows have no queue. Current provisional defaults and accepted configuration ranges are:

| Configuration key | Default | Supported range |
|---|---:|---:|
| `DropLink:RateLimiting:SessionCreationPerMinute` | 5 per IP | 1–1,000 |
| `DropLink:RateLimiting:PairingAttemptsPerMinute` | 10 per IP | 1–2,000 |
| `DropLink:RateLimiting:AuthenticatedOperationsPerMinute` | 120 per participant | 1–5,000 |
| `DropLink:RateLimiting:RequestsPerIpPerMinute` | 120 per IP | 1–5,000 |
| `DropLink:RateLimiting:GlobalRequestsPerMinute` | 10,000 total | 1–100,000 |

Global and IP limits are enforced before reading session request bodies and before bearer credential verification. Creation and pairing policies are applied to their anonymous endpoints. The authenticated operation policy runs after authentication and partitions using the verified participant ID. Rate-limit memory is bounded to one global bucket, up to 3 × 1,024 hashed IP-policy buckets (global, creation, and pairing), and 4,096 hashed participant buckets. Queue capacity is zero.

The same pre-authentication global and per-IP limits cover hub negotiation and WebSocket upgrade HTTP requests. They apply once per HTTP request and do not limit SignalR invocations or individual WebSocket messages; those controls remain a later design task.

Hashed bucket collisions can cause unrelated clients to share a quota. Limits are in-process and reset after application restart; they are not shared across multiple instances. Forwarded headers, including `X-Forwarded-For`, are intentionally not trusted. Behind a reverse proxy the observed remote address may be the proxy address; production proxy configuration and per-client rate-limit behavior require deployment-specific review.

All session API requests are limited to **4,096 bytes**, including bodies without `Content-Length`. The bounded body reader rejects oversized payloads before model binding. This REST limit does not apply to the browser's WebRTC DataChannel. The channel is used only as a readiness condition; no application content protocol or file, text, or link transfer is implemented.

## 8. Session configuration

No secrets belong in configuration. Values are read from `DropLink:Sessions:*`:

| Key | Default | Supported range |
|---|---:|---:|
| `PairingCodeLifetime` | `00:05:00` | Positive, at most `01:00:00` |
| `ApprovalLifetime` | `00:01:00` | Positive, at most `00:10:00` |
| `ConnectionLifetime` | `00:00:30` | Positive, at most `00:10:00` |
| `InactivityLifetime` | `00:15:00` | Positive, at most `1.00:00:00` |
| `MaximumSessions` | `1000` | 1–10,000 |
| `CodeAttempts` | `10` | 1–20 |
| `CleanupInterval` | `00:00:30` | `00:00:01`–`00:05:00` |

Lifetime and capacity ceilings are provisional operational safeguards, not measured production defaults. The capacity and retry defaults also remain provisional. Startup fails for values outside supported bounds.

`DropLink:SignalR:TrustedOrigins` is a list of explicit origins (for example, `https://app.example`). It has no default trusted origin; WebSocket connections are rejected until an origin is configured. Entries cannot include wildcard hosts, paths, query strings, or fragments. For local development, set `DropLink__SignalR__TrustedOrigins__0=http://127.0.0.1:5173` and `DropLink__SignalR__TrustedOrigins__1=http://127.0.0.1:4173` in the backend process environment only. Do not put these origins in shared or production configuration.

## 9. Local examples

Run the backend from the repository root after trusting the ASP.NET Core development certificate in the normal developer environment:

```powershell
dotnet dev-certs https --trust
dotnet run --project backend/src/DropLink.Api/DropLink.Api.csproj --launch-profile https
```

Create a session (protect the returned credential and pairing code):

```sh
curl --include --request POST https://localhost:5001/api/sessions
```

Join with a placeholder code; replace it with the creator's current six-digit code:

```sh
curl --include --request POST https://localhost:5001/api/sessions/join \
  --header 'Content-Type: application/json' \
  --data '{"pairingCode":"012345"}'
```

Read status using a placeholder credential and session ID:

```sh
curl --include 'https://localhost:5001/api/sessions/00000000-0000-4000-8000-000000000000' \
  --header 'Authorization: Bearer <participant-credential>'
```

Use a trusted local HTTPS certificate. Never place the primary participant credential in a URL or shared shell history. The short-lived SignalR ticket is the only credential permitted in the hub WebSocket query and remains sensitive. For browser development, Vite proxies same-origin `/api` calls to the HTTPS backend and retains certificate verification; the Node process must trust the local development certificate. See the README for the Node system-CA startup commands.

## 10. Known limitations

- Session state and rate-limit state are in memory on one backend instance. Restart invalidates sessions and resets rate limits; there is no multi-instance coordination.
- Hashed IP/participant bucket collisions can couple otherwise unrelated quotas.
- Forwarded headers are not trusted. Reverse-proxy deployment needs a reviewed trusted-proxy and rate-limit strategy.
- Fixed windows can allow boundary bursts. There are no queued requests, adaptive limits, code-specific partitions, or shared quotas across instances.
- The exact limits are provisional and have not been load-tested against production traffic.
- HTTPS/HSTS behavior is configured, but local integration hosts do not establish production TLS or deployment correctness.
- Application request URL logging is suppressed and the hub ticket is removed from the application query before later middleware. Reverse-proxy, hosting-provider and external diagnostic logs have not been verified and must redact query strings.
- Participant connection reports are not independent proof of WebRTC connectivity.
- SignalR connection authentication, best-effort lifecycle notifications, and bounded initial SDP/ICE signaling are implemented. The frontend creates one host-only-ICE peer connection and expected DataChannel after approval, observes local readiness, and reports it through REST. Bilateral reports are idempotent per participant; only distinct participants complete `Connected`. The 10-second local interruption grace is provisional. Receiver consent, application-level DataChannel messaging, file/text/link transfer, progress, and transfer cancellation remain unimplemented. Live browser connectivity is pending H.8 verification.
- No production deployment, penetration test, real-network connectivity test, or browser compatibility certification is claimed.
