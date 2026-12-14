# DropLink REST API

Version: 0.1 | Status: Implemented local-development API; production deployment not approved

## 1. Scope and overview

This document describes the current ASP.NET Core implementation. It covers temporary session creation and joining, participant authentication, status, and session lifecycle operations. It does not describe proposed SignalR, WebRTC, or content-transfer endpoints; those features are not implemented.

Local HTTPS base URL: `https://localhost:5001`. The local HTTP endpoint on port 5000 redirects to HTTPS. Vite development and preview servers proxy same-origin `/api` requests to the HTTPS API; see [Getting started](../README.md#getting-started).

The API uses temporary, bounded, single-process in-memory session state. It has no required database, permanent account record, transfer history, or content storage. A backend restart clears sessions and rate-limit quotas.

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
  "pendingParticipantId": null
}
```

These reports are participant claims. They are not independent proof that a WebRTC connection exists or that a peer is reachable. WebRTC and SignalR have not been implemented.

### 3.7 Close a session

`POST /api/sessions/{id}/close`

Requires an approved participant credential. Success returns **200 OK** with the caller-scoped terminal status. The session is closed and its credentials are revoked. Terminal states cannot be reopened.

The response has the same status shape shown above, with `status` set to `Closed`.

## 4. Participant permissions

| Operation | Creator (approved) | Joiner (pending) | Joiner (approved) |
|---|---:|---:|---:|
| Read own scoped status | Yes | Yes | Yes |
| Approve/reject the current join request | Yes | No | No |
| Withdraw own pending request | No | Yes | No |
| Report connection established | During `Connecting` | No | During `Connecting` |
| Close session | Yes | No | Yes |

Every protected call is checked against the credential, session membership, participant identity, role, permission, resource and current lifecycle state. A connection ID, participant ID, or pairing code alone is never authorization.

## 5. Session lifecycle and deadlines

The implemented states are `WaitingForPeer`, `AwaitingApproval`, `Connecting`, `Connected`, `Closed`, `Expired`, and `Failed`. An unused code expires five minutes after creation. Approval is limited to 60 seconds and does not extend the code deadline. Connection setup is limited to 30 seconds. Ordinary session inactivity is 15 minutes; read-only status calls do not reset it. Closing, expiry, or failure is terminal. Operation-level deadline checks run even when periodic cleanup has not yet executed. There is no transfer implementation, so the documented active-transfer inactivity exemption is not exercised by this API.

These defaults preserve the planning baseline; the configurable safety bounds are listed in §8. There is no API route to report `Failed`; failure/expiry is enforced by the session engine. Session state is held in a single backend process. Restart invalidates all sessions and requires new pairing.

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

Hashed bucket collisions can cause unrelated clients to share a quota. Limits are in-process and reset after application restart; they are not shared across multiple instances. Forwarded headers, including `X-Forwarded-For`, are intentionally not trusted. Behind a reverse proxy the observed remote address may be the proxy address; production proxy configuration and per-client rate-limit behavior require deployment-specific review.

All session API requests are limited to **4,096 bytes**, including bodies without `Content-Length`. The bounded body reader rejects oversized payloads before model binding. This REST limit does not apply to a future WebRTC DataChannel; that functionality is not implemented.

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

Use a trusted local HTTPS certificate. Do not place credentials in URLs or shell history in shared environments. For browser development, Vite proxies same-origin `/api` calls to the HTTPS backend and retains certificate verification; the Node process must trust the local development certificate. See the README for the Node system-CA startup commands.

## 10. Known limitations

- Session state and rate-limit state are in memory on one backend instance. Restart invalidates sessions and resets rate limits; there is no multi-instance coordination.
- Hashed IP/participant bucket collisions can couple otherwise unrelated quotas.
- Forwarded headers are not trusted. Reverse-proxy deployment needs a reviewed trusted-proxy and rate-limit strategy.
- Fixed windows can allow boundary bursts. There are no queued requests, adaptive limits, code-specific partitions, or shared quotas across instances.
- The exact limits are provisional and have not been load-tested against production traffic.
- HTTPS/HSTS behavior is configured, but local integration hosts do not establish production TLS or deployment correctness.
- Participant connection reports are not independent proof of WebRTC connectivity.
- SignalR, WebRTC, transfer admission, receiver consent, file/text/link transfer, transfer progress, and transfer cancellation remain unimplemented.
- No production deployment, penetration test, real-network connectivity test, or browser compatibility certification is claimed.
