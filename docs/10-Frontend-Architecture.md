# DropLink — Frontend Architecture

Version: 0.1 | Status: Frontend implementation reference; G.8 manual browser acceptance user-confirmed complete

## 1. Purpose and status

This document describes the implemented React pairing and lifecycle interface, its REST and SignalR integration, security boundaries, and the separate future WebRTC/transfer boundary. The frontend includes typed REST contracts, an in-memory credential owner, reducer/context session state, authenticated SignalR lifecycle notifications, create/join, creator approval/rejection, joiner withdrawal, status refresh, explicit recovery, sanitized errors, and an application error boundary. Backend contracts are documented in [08-REST-API.md](08-REST-API.md) and [09-SignalR-and-WebRTC-Signaling.md](09-SignalR-and-WebRTC-Signaling.md). The developer confirmed the G.8 manual browser acceptance checks. Browser peer connections, DataChannels, frontend connectivity confirmation, content sharing, PWA functionality, and production deployment are not implemented.

The frontend uses React, TypeScript, Vite, Tailwind CSS, native Fetch, React Context, and `useReducer`. The only new runtime dependency approved for this architecture baseline is the official `@microsoft/signalr` JavaScript client, pinned exactly in `frontend/package.json`. No state-management, routing, HTTP, or component library is introduced.

## 2. Current structure and feature layout

The abbreviated shell view below preserves backend health as a separate feature. `App.tsx` also mounts the session experience under `ApplicationErrorBoundary`; the session feature layout follows:

```text
frontend/src/
├── App.tsx
├── main.tsx
├── index.css
├── features/
│   └── backendHealth/
│       ├── healthCheck.ts
│       ├── BackendHealthStatus.tsx
│       └── tests
└── test/setup.ts
```

Preserve `backendHealth` as an independent feature. The current session modules have focused responsibilities:

```text
frontend/src/features/session/
├── api/                 # typed Fetch calls for session REST operations
├── model/               # lifecycle types, reducer, render-safe projection
├── credentials/         # private in-memory participant credential owner
├── realtime/            # SignalR ticket acquisition and connection lifecycle
├── state/               # provider and consumer hook
├── pairing/             # create/join entry and creator/joiner waiting views
└── components/          # lifecycle status and recovery presentation
```

The implemented create/join entry, creator code-waiting view, joiner approval-waiting view, lifecycle status/recovery panel, creator approval/rejection, safe post-cleanup outcome notices, and joiner withdrawal experience use the provider for session operations. Approval actions carry the pending participant ID captured by the rendered request; the provider checks it against its current projection before calling the API, and the backend enforces its own stale-ID guard. The UI invokes provider operations only. Creator code visibility uses the absolute server-provided expiry as an informational display bound; local countdown expiry does not mutate authoritative lifecycle state. The status API does not expose an approval deadline, so no approval countdown is shown.

Shared modules belong under `src/shared/` only when actual use across features demonstrates a common responsibility. Session modules may depend on narrow shared primitives; shared code must not import session feature internals. UI components call feature actions or hooks rather than implementing transport behavior.

## 3. Ownership and dependency boundaries

| Concern | Owner | Boundary |
|---|---|---|
| Authoritative session lifecycle, membership, permission, and revision | Backend | Read and mutate only through the documented REST API; notifications are not authoritative state |
| Participant credentials | In-memory session credential owner | Never expose through rendered output, broad component props, logs, URLs, or browser persistence |
| UI state and user intent | Session feature reducer/context | Serializable, render-safe session projection, safe errors, pending operations, and SignalR transport condition; no credential secret or large binary content |
| REST communication | Session API feature | Native Fetch, typed request/response mapping, cancellation, and sanitized errors |
| SignalR communication | Session realtime feature | Ticket acquired from REST, fresh ticket per new connection, typed event registration and teardown |
| Peer connection and ICE state (future) | Dedicated WebRTC feature | Browser-owned; separate from backend session status and SignalR connection state |
| File/text buffers (future) | Transfer engine | Outside React render state; lifecycle and memory cleanup owned by transfer modules |

Dependency direction is presentation → session hooks/actions → session API/realtime contracts. The API and realtime modules do not import React UI components. The backend remains the authorization and lifecycle authority; client state is a scoped projection for rendering and intent handling.

## 4. Session lifecycle state

The frontend will model backend lifecycle values without inventing new terminal or recovery states. The session reducer should hold the current session identifier, participant role and permission needed by the UI, status, latest applied revision, pending participant identifier when creator-scoped, connection-display state, and a sanitized user-facing error. Credential material is held separately by the credential owner and is not reducer state.

Apply an incoming REST status only when its revision is greater than the latest applied revision. Equal/older revisions are ignored; identical revisions are idempotent and conflicting equal-revision snapshots cannot overwrite accepted state. SignalR notifications are validated triggers to fetch caller-scoped REST status; their partial fields are never used to synthesize authoritative snapshots. Coalesce overlapping reads, defer notification-triggered reads while a user operation is active, and process any newer notification queued during a read. SignalR transport state is separate from backend lifecycle and future WebRTC connectivity; an established hub connection is not peer connectivity or consent.

Clear the credential owner and session UI state on 401 authorization loss, explicit session closure, or a terminal/expired state. Do not preserve credentials across reloads. Do not use localStorage, sessionStorage, IndexedDB, cookies, URLs, or browser-managed persistence for participant credentials.

## 5. REST boundary and errors

Use native `fetch` behind feature-local typed functions. The session API module owns endpoint paths, bearer-header creation, JSON parsing, cancellation signals, `Cache-Control` expectations, and mapping Problem Details to a small typed error result. Do not duplicate lifecycle authorization or infer server state from a successful button click; reconcile with the response or a status read.

The primary participant credential is sent only in the `Authorization: Bearer` header to the appropriate REST endpoint. It must never be placed in a SignalR URL. Redact credentials, pairing codes, tickets, SDP, and ICE from application logs and user-visible error detail. Generic errors should not echo request bodies or secret values.

## 6. SignalR boundary

The session realtime feature uses the pinned `@microsoft/signalr` client through a focused client module. It connects to same-origin `/hubs/session` with the documented `sessionId`, WebSockets-only transport, and skipped negotiation. The provider requests a fresh one-use ticket from the authenticated connection-ticket endpoint inside its private credential-owner boundary for each new connection attempt. The primary participant credential is never passed to SignalR or placed in a URL. The UI-facing Context exposes only transport state and an explicit recovery operation; it does not expose tickets.

The browser SignalR client must put its access token in the WebSocket query parameter because browser WebSocket APIs cannot set the required authorization header. The ticket is a short-lived bearer secret. The SignalR library transiently retains/uses it while constructing and opening the WebSocket URL; application code cannot guarantee memory erasure. The backend removes `access_token` from later application request diagnostics and the existing Vite proxy redacts it, but browser, extension, endpoint, reverse-proxy, hosting, and infrastructure retention remain outside the frontend's control. Configure SignalR logging to `LogLevel.None`, never forward library exception messages to Context/UI, and report only safe failure categories.

Register the six documented pairing/lifecycle event names before starting the connection and validate each payload at runtime. Treat notifications as transient hints, reject malformed/cross-session/recipient-inapplicable events, and reconcile through REST. On disconnect, reconcile once; keep credentials if status remains authorized, and clear them on definitive authorization loss, unavailable session, or recipient-scoped revocation/termination. The client has bounded startup/shutdown, one active connection per provider, no automatic reconnect, and explicit recovery with a fresh ticket. Dispose handlers and stop obsolete connections on reset, termination, authorization loss, or provider cleanup. If initial offer/answer signaling is later missed, follow the backend's fail-closed policy; do not implement automatic renegotiation or ICE restart.

The Vite development and preview proxies retain TLS verification and the browser Origin. Do not weaken `secure: true`, add wildcard CORS, or silently add development origins to production configuration.

## 7. Future WebRTC boundary

WebRTC is a later feature. A dedicated peer-connection module will own `RTCPeerConnection`, local ICE gathering, remote candidate application, and connectivity observations. Through a narrow signaling interface it may later invoke the authenticated hub's `SendOffer`, `SendAnswer`, and `SendIceCandidate` methods and consume `OfferReceived`, `AnswerReceived`, and `IceCandidateReceived` events according to [09-SignalR-and-WebRTC-Signaling.md](09-SignalR-and-WebRTC-Signaling.md). G.4 does not invoke those methods or create peer connections. Backend `Connected` means both participants reported completion; it is not proof of a browser peer connection or DataChannel. No WebRTC renegotiation, ICE restart, DataChannel, or transfer code is implemented here.

## 8. Error handling and cleanup

Expected REST outcomes become typed feature results; transport errors and malformed responses become sanitized failures. Safe error categories remain distinct in the UI, valid `Retry-After` values provide rounded wait guidance, and caller cancellation is not presented as a failure. An ambiguous mutation is described as unconfirmed and is never automatically repeated. Authorization loss clears sensitive state and stops real-time activity. A terminal session also clears credentials, listeners, timers, peer resources when introduced, and transient view state. Cleanup operations must be idempotent. Do not retry non-idempotent lifecycle calls blindly. Reconciliation reads backend status and revision before presenting a recovered view. An application error boundary outside the session provider presents a safe reload fallback for rendering failures; asynchronous and event-handler failures remain handled by their respective operation paths.

## 9. Testing strategy

Use the existing Vitest, React Testing Library, and jsdom setup. Automated coverage includes pure reducer transitions and stale-revision rejection; typed Fetch requests, cancellation, status mapping and secret exclusion; credential cleanup; SignalR options, event validation, ticket acquisition, explicit recovery, handler teardown, bounded lifecycle races, REST reconciliation, and fail-closed terminal behavior; backend-health behavior; the application error boundary; and the G.8.2 App-level StrictMode create/reconcile regression. Mock transport boundaries rather than claiming browser WebSocket, WebRTC, or real-network behavior. The developer confirmed the requested G.8 manual pairing, lifecycle, recovery, responsive viewport, keyboard, and browser-storage checks; no browser automation dependency is installed. This confirmation is distinct from automated browser compatibility or assistive-technology certification.

## 10. Phase 6 implementation sequence

The table records the implementation sequence. G.1 through G.7 frontend implementation is present. G.8 automated checks and the user-confirmed manual acceptance are recorded below. Phase 6 frontend integration acceptance is complete; browser WebRTC and content transfer remain outside the implemented scope.

| Milestone | Planned scope |
|---|---|
| G.1 | Architecture and approved SignalR dependency setup; this document |
| G.2 | Typed frontend session and REST contracts, error mapping, and API-focused tests |
| G.3 | In-memory credential ownership and reducer/context session state, with lifecycle and revision tests |
| G.4 | Authenticated SignalR client, typed pairing/lifecycle notifications, REST reconciliation, explicit recovery, and cleanup |
| G.5 | Session creation, pairing-code join, and lifecycle status interface using the REST boundary |
| G.6 | Pending join and creator approval/rejection experience with revision reconciliation |
| G.7 | Pairing-flow integration, authorization-loss/terminal cleanup, and end-to-end UI verification |
| G.8 | Accessibility, responsive behavior, security review, and final frontend verification |

Future WebRTC connection management and content transfer remain separate later work and require their own approved scope. The order can be refined during each Stage 1 review without changing existing requirement meanings.

## 11. Dependency and security verification record

The approved package is `@microsoft/signalr@10.0.11`, pinned without a version range. npm registry metadata reports MIT licensing, no deprecation field, no peer dependencies, and five direct Node-oriented dependencies: `ws`, `node-fetch`, `eventsource`, `fetch-cookie`, and `abort-controller`. The reported unpacked package size is 2,838,457 bytes. The resolved temporary dependency graph contained 17 package entries including the requested client; `npm audit --audit-level=low` reported zero vulnerabilities. A separate package advisory lookup reported no direct vulnerability for this SignalR JavaScript client version. These checks describe dependency metadata and known advisories, not a security certification.

The ASP.NET Core SignalR JavaScript client is versioned with the server components; Microsoft states supported clients can connect to supported servers. The 10.x client aligns with this .NET 10 backend. The npm package page identifies `@microsoft/signalr` as the ASP.NET Core client and documents its official TypeScript/JavaScript usage. Backend and client versions should be rechecked during future upgrades.

## 12. G.8 verification record

The recorded verification run produced these results:

| Check | Result |
|---|---|
| Backend Debug build | Passed; 0 warnings, 0 errors |
| Backend Release build | Passed; 0 warnings, 0 errors |
| Original G.8 Debug solution tests | 122 passed, 1 failed, 0 skipped. `Session_revocation_cancels_in_flight_exact_connection_delivery_and_clears_negotiation` received a socket-close exception while its test helper awaited an invocation completion after termination. The server had already delivered the close; the helper's later receive raised `InvalidOperationException` outside its expected exception filter. G.8.1 corrected this test-helper race; see the follow-up record below. |
| Backend Release solution tests | 123 passed, 0 failed, 0 skipped |
| Backend package vulnerability audit | No vulnerable packages reported for the five solution projects |
| Frontend typecheck and lint | Passed |
| Frontend tests after G.8.2 | 162 passed across 16 files |
| Frontend production build | Passed |
| Frontend dependency audit | 0 vulnerabilities reported |
| Live backend | Startup failed in this environment. Logs reported failure to decrypt an existing DPAPI-protected Data Protection key and access denied while writing a Windows Event Log entry for the hosted-service failure. `dotnet dev-certs https --check` also reported no valid certificate. No keys, certificates, trust settings, or permissions were changed. |
| Live frontend/proxy | Vite started and `/` returned HTTP 200. Proxied `/health` failed with connection refused because the backend was not listening; Vite was then stopped. |
| Manual browser verification | Developer confirmed all required G.8 browser acceptance checks passed. The pairing flow reached authoritative `Connecting` with SignalR live updates connected; requested lifecycle, recovery, viewport, keyboard, and browser-storage checks were also confirmed. |

Automated live-startup limitations above describe the Codex environment. The developer subsequently completed the manual browser checklist in their local environment. This user-confirmed acceptance is not a claim of broad browser compatibility or production deployment verification, and it does not establish WebRTC connectivity.

## 13. G.8.1 test-stability correction

The reported failure was caused by concurrent reads from the same TestServer WebSocket. `SignalSocket.AssertTerminatedAsync` read the physical close frame while the pending invocation completion reader also called `ReceiveAsync`. A subsequent read after the close frame produced `InvalidOperationException: Close already received`.

The test helper now serializes termination and message reads through its existing receive semaphore. It recognizes `CloseReceived`, `Closed`, and `Aborted` before starting another read. The termination assertion still requires one of those terminal states; a `WebSocketException` is accepted only when the socket is observably terminal. Production code and the original revocation, exact-connection delivery, negotiation cleanup, and physical termination assertions were unchanged.

| G.8.1 verification | Result |
|---|---|
| Focused revocation test, Debug | 1 passed, 0 failed |
| Focused revocation test, Release | 1 passed, 0 failed |
| Backend Debug and Release solution builds | Both passed; each had 0 warnings and 0 errors |
| Backend Debug solution tests | 123 passed, 0 failed, 0 skipped |
| Backend Release solution tests | 123 passed, 0 failed, 0 skipped |

The original G.8 failure is retained above as the event that prompted this correction. Manual browser acceptance was later confirmed by the developer; the G.8.1 test correction itself did not complete that review.

## 14. G.8.2 session-creation regression

An App-level regression test was added in `frontend/src/App.test.tsx`. It renders the real application composition under React StrictMode, exercises session creation with HTTP 201 and authoritative status retrieval with HTTP 200 using backend-compatible JSON shapes, verifies the `WaitingForPeer` creator view and pairing-code expiry, confirms SignalR startup is reached, and checks that the healthy backend-health panel state is preserved. The test uses the actual provider, credential owner, runtime response validation, reducer, and rendered UI.

The regression test reproduced a StrictMode provider synchronization defect: cleanup advanced the private generation and reset its state reference; the following effect setup saw that reference already synchronized and did not dispatch the generation reset to React's reducer. Subsequent generation-scoped actions were therefore ignored by React, despite the successful POST and status reconciliation. Provider setup now dispatches the reset for the current generation so the reducer is synchronized after StrictMode cleanup. The regression test passes after this correction.

This reproduction establishes the defect exercised by the regression test. It does not independently establish that every symptom in the original manual report had the same cause. In particular, the reported backend-health reset was not reproduced by the test; the test confirms that health state remains intact across the corrected session creation flow. No conclusion is recorded about whether the original browser also navigated or reloaded.

| G.8.2 verification | Result |
|---|---|
| App-level StrictMode create/reconcile regression | Added; reproduced the provider/reducer generation mismatch before correction; passes after correction |
| Frontend typecheck | Passed |
| Frontend lint | Passed |
| Frontend tests | 162 passed across 16 files |
| Frontend production build | Passed |
| `git diff --check` | Passed |

## 15. Manual browser acceptance and remaining product boundary

The developer confirmed all required G.8 manual browser acceptance checks passed. The reported successful pairing workflow reached authoritative backend state `Connecting` while SignalR live updates were connected. Confirmation covered session creation/joining, incoming pairing, approval, pairing-code invalidation, closure and remote termination, rejection/replacement, withdrawal, invalid/expired codes, interruption and explicit recovery, reload cleanup, the requested viewport sizes, keyboard/focus behavior, and absence of credentials from persistent browser storage.

This verifies the browser session-coordination workflow at the tested setup. It does **not** mean that the browser established an `RTCPeerConnection`, exchanged media connectivity, opened a WebRTC DataChannel, or transferred files, text, or links. WebRTC connectivity and content sharing remain unimplemented.

