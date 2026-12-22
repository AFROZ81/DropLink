# DropLink — Non-Functional Requirements

Version: 0.1 | Status: Draft | Release: MVP 1.0

## 1. Purpose and status

This document preserves PRD NFR-001 through NFR-012 and expands them for planning and verification. The PRD remains authoritative. “Baseline” means already stated in the PRD; “approved direction” means accepted for documentation but not implemented; “proposed” means a draft target requiring later validation. No performance, compatibility, accessibility or security verification is claimed as completed.

Priorities retain the PRD's Must/Should/Could/Won't framing. NFR-001, NFR-002, NFR-006, NFR-009, NFR-010, NFR-011 and NFR-012 are Must constraints for MVP; NFR-003 is a proposed Must target subject to defining its conditions; NFR-004, NFR-005, NFR-007 and NFR-008 retain their stated scope and are MVP quality requirements.

## 2. Requirements

### NFR-001 — Secure transport
- **Baseline requirement:** HTTPS in production and encrypted WebRTC transport.
- **Rationale:** Protect browser/API/signaling traffic in transit and protect peer DataChannel transport.
- **Priority/status:** Must; baseline.
- **Targets:** Production website/API and SignalR signaling use secure transport. WebRTC DataChannels use DTLS-protected transport. Local development may use local configuration; no production exception is implied.
- **Acceptance criteria:** A production deployment does not expose HTTP content or insecure signaling; peer content uses encrypted WebRTC transport. No claim is made that encryption protects against compromised endpoints or a compromised signaling backend.
- **Verification:** Future TC-NFR-001-01 (production transport configuration review); TC-NFR-001-02 (browser connection/security inspection).
- **Traceability:** FR-004–FR-007; BR-006, BR-024, BR-035; UC-004–UC-007; NFR-012.

### NFR-002 — No permanent server-side content storage
- **Baseline requirement:** No permanent server-side content storage.
- **Rationale:** Preserve the product privacy decision.
- **Priority/status:** Must; baseline.
- **Targets:** File and text payloads are not persistently stored by the application backend. Temporary session/coordination state is in memory for the MVP; no database is required. Hosting or network provider logs are outside application control and need retention review.
- **Acceptance criteria:** Design and operational review finds no application feature or configured store that retains transferred content or permanent transfer history.
- **Verification:** Future TC-NFR-002-01 (data flow/storage review); TC-NFR-002-02 (configuration and log review).
- **Traceability:** FR-002, FR-006–FR-007, FR-011–FR-016; BR-002, BR-012, BR-034; UC-001, UC-005, UC-007, UC-010, UC-012–UC-014; AC-005, AC-010.

### NFR-003 — Session creation response time
- **Baseline requirement:** PRD proposes a session creation target of 2 seconds under test conditions to be defined.
- **Rationale:** Keep session startup responsive while separating server cost from user-perceived latency.
- **Priority/status:** Proposed Must target; not formally validated. M.5.2 reported isolated session-manager measurements, but those do not measure the HTTP request path or establish this NFR.
- **Targets:** Preserve the existing user-facing end-to-end target of ≤2 seconds under agreed conditions. Proposed separate target: P95 server-side session creation processing ≤500 ms. These are distinct metrics; the server target does not guarantee the end-to-end target.
- **Conditions:** Test hardware, network, concurrency, warm/cold process state, browser, region, percentile sample size, and whether first-use connection setup is included are TBD. Report distributions, not a single favorable sample.
- **Acceptance criteria:** A future benchmark specification defines conditions and instrumentation before results are judged; both metrics are reported independently.
- **Verification:** TC-NFR-003-01 and TC-NFR-003-02 remain pending acceptance of a repeatable application-level benchmark. Historical isolated manager measurements and their limitations are summarized in [Security and Testing](15-Security-and-Testing.md); production HTTP latency remains unmeasured.
- **Traceability:** FR-002; BR-002–BR-005, BR-011–BR-012; UC-001; PRD AC-001.

### NFR-004 — Browser capability and compatibility
- **Baseline requirement:** Modern desktop/mobile browsers with required capabilities; verify compatibility.
- **Rationale:** WebRTC, secure contexts, file APIs and clipboard/download behavior vary by browser and platform.
- **Priority/status:** Must for supported capabilities; baseline scope, matrix TBD.
- **Targets:** Proposed validation matrix includes current supported Chrome, Edge, Firefox and Safari desktop/mobile versions where devices are available. Unsupported required capabilities fail gracefully with a clear message. Exact version policy and browser matrix are TBD.
- **Acceptance criteria:** Agreed matrix is recorded and core pairing, send/receive, cancel, download/copy and failure flows are checked on available supported environments; unsupported environments receive a meaningful explanation.
- **Limitations:** Emulator and desktop testing do not establish behavior on every real mobile device, background state, network or OS version. Real-device availability is TBD.
- **Verification:** Future TC-NFR-004-01 (browser matrix); TC-NFR-004-02 (capability/fallback checks).
- **Traceability:** FR-001, FR-005–FR-012, FR-015; BR-024, BR-035; UC-001–UC-014; PRD AC-001–AC-010.

### NFR-005 — Responsive layout
- **Baseline requirement:** Responsive layout from 320px upward.
- **Rationale:** Support narrow mobile viewports and desktop use.
- **Priority/status:** Must; baseline.
- **Targets:** Layout remains usable at viewport widths beginning at 320 CSS pixels. Other breakpoints are design decisions.
- **Acceptance criteria:** At 320 CSS pixels, core controls, status and consent actions remain available without clipped essential content.
- **Verification:** Future TC-NFR-005-01 (viewport review at 320 CSS pixels and representative sizes); TC-NFR-005-02 (available real-device checks).
- **Traceability:** FR-001, FR-004–FR-015; US-010.

### NFR-006 — Accurate interrupted-transfer status
- **Baseline requirement:** Interrupted transfers must not be reported as successful.
- **Rationale:** Avoid false delivery claims and presenting partial content as complete.
- **Priority/status:** Must; baseline.
- **Targets:** Sender success follows receiver validation/assembly and explicit completion acknowledgement. Local chunk queuing is not delivery. Missing acknowledgement cannot produce sender success; peer outcomes may differ if acknowledgement is lost.
- **Acceptance criteria:** For rejection, cancellation, interruption, mismatch, parent-session termination or missing acknowledgement, no sender success is shown without receiver confirmation. No incomplete file is presented as completed.
- **Verification:** Future TC-NFR-006-01 (failure/interruption scenarios); TC-NFR-006-02 (acknowledgement loss and race cases).
- **Traceability:** FR-005, FR-008–FR-011, FR-014–FR-016; BR-023, BR-025–BR-026, BR-030–BR-033; UC-005–UC-010, UC-012–UC-014; AC-004–AC-007.

### NFR-007 — Modular, documented and testable design
- **Baseline requirement:** Modular, documented, testable code.
- **Rationale:** Support maintainability and the project's structured learning goals.
- **Priority/status:** Must; baseline.
- **Targets:** Technical design identifies responsibilities and test seams for session state, authorization, signaling, transfer coordination, validation and UI. Do not introduce architectural complexity without a requirement.
- **Acceptance criteria:** Design and code review can identify module boundaries, documented behavior and a feasible verification approach for each core flow.
- **Verification:** Future TC-NFR-007-01 (design/code review checklist); TC-NFR-007-02 (traceability review). Not yet performed.
- **Traceability:** FR-001–FR-016; BR-018, BR-022, BR-032–BR-033; UC-001–UC-014.

### NFR-008 — Accessibility
- **Baseline requirement:** Keyboard navigation, accessible labels and sufficient contrast.
- **Rationale:** Core sharing and consent actions must be perceivable and operable.
- **Priority/status:** Must; baseline. **Proposed refinement:** evaluate applicable WCAG 2.2 AA criteria; this is not a compliance claim.
- **Targets:** Keyboard-operable core flows, programmatic names/labels for controls and status, visible focus, and contrast evaluated against applicable WCAG 2.2 AA criteria. Exact audit scope and supported assistive technology matrix are TBD.
- **Acceptance criteria:** Keyboard-only review can complete create/join/approve/offer/accept/reject/cancel/disconnect flows; controls and status have accessible names and are evaluated for contrast and focus.
- **Verification:** Future TC-NFR-008-01 (manual keyboard review); TC-NFR-008-02 (automated accessibility scan plus manual checks); TC-NFR-008-03 (available assistive technology review). No compliance has been established.
- **Traceability:** FR-001, FR-004–FR-005, FR-008–FR-015; UC-001–UC-014.

### NFR-009 — Bounded transfer resources
- **Baseline requirement:** Chunked transfers with bounded memory and size limits.
- **Rationale:** Avoid unbounded allocation and protect sender/receiver browser responsiveness.
- **Priority/status:** Must; baseline.
- **Targets:** Preserve file maximum 104,857,600 bytes inclusive, valid zero-byte files, text limits of 10,000 UTF-16 code units and 30,000 UTF-8 payload bytes, and one active transfer per session. Use chunking and backpressure. Bound metadata, filenames, individual messages/chunks, cumulative received bytes and browser buffers; exact bounds are unresolved. Transfer inactivity is 60 seconds from Accepted and resets only on actual forward progress.
- **Acceptance criteria:** Sender and receiver enforce agreed file/text limits; receiver checks metadata and cumulative bytes independently; no automatic resumption; unexpected/excessive data fails safely; buffer and cleanup behavior is bounded by later technical design.
- **Verification:** Future TC-NFR-009-01 (size boundaries and zero-byte); TC-NFR-009-02 (malformed/excessive input); TC-NFR-009-03 (backpressure/resource behavior).
- **Traceability:** FR-006–FR-011, FR-015–FR-016; BR-019–BR-030, BR-033–BR-034, BR-037; UC-005–UC-010, UC-014; AC-005–AC-009.

### NFR-010 — No mandatory paid services
- **Baseline requirement:** No paid development or deployment services.
- **Rationale:** Keep the learning project at zero additional expenditure.
- **Priority/status:** Must; baseline.
- **Targets:** No mandatory paid API, hosting, database, relay, tool, trial or subscription. Free hosting/relay bandwidth is not guaranteed; local development is the fallback. A single backend instance is the approved initial MVP deployment constraint.
- **Acceptance criteria:** Core documented MVP operation does not depend on a paid service. Any optional cost-bearing service is excluded from required operation and separately identified before use.
- **Verification:** Future TC-NFR-010-01 (dependency/service inventory and deployment review).
- **Traceability:** FR-002, FR-004, FR-016; BR-002, BR-012, BR-035; UC-001, UC-004, UC-013–UC-014.

### NFR-011 — Abuse controls and overload behavior
- **Baseline requirement:** Rate-limit pairing attempts and session creation.
- **Rationale:** Reduce guessing, automated session creation and resource exhaustion.
- **Priority/status:** Must; baseline. Proposed defaults are configurable and unvalidated.
- **Targets:** Proposed HTTP limits: five session creations per minute per source IP and ten pairing attempts per minute per source IP. Additional code-scoped pairing protection is proposed. Separately define SignalR connection-level invocation and message-size limits; HTTP middleware limits alone do not constrain hub invocations. Add participant/session operation limits and configurable global active-session capacity. Allow one pending pairing request per session and backend-authoritative one-transfer admission. Configure trusted proxies before relying on source IP. Overload responses should fail gracefully; avoid permanent code lockouts that let an attacker deny service to a user.
- **Acceptance criteria:** Limits are applied at the relevant HTTP, signaling and resource boundaries; thresholds and proxy assumptions are documented; rejected requests do not leak session details or corrupt state.
- **Verification:** Future TC-NFR-011-01 (HTTP limits); TC-NFR-011-02 (SignalR limits); TC-NFR-011-03 (concurrent capacity/overload and lockout abuse).
- **Traceability:** FR-002–FR-004, FR-015–FR-016; BR-008, BR-010–BR-014, BR-019; UC-001–UC-003, UC-013.

### NFR-012 — Sensitive-data logging exclusions
- **Baseline requirement:** Do not log content or pairing secrets.
- **Rationale:** Reduce exposure through diagnostics and operational log access.
- **Priority/status:** Must; baseline.
- **Targets:** Do not log raw participant credentials, pairing codes, authentication headers, shared text, file contents, private URLs or unnecessary filenames. Sanitized operational diagnostics and non-sensitive aggregate metrics are permitted. Review hosting-provider and infrastructure logs separately; retention is unresolved.
- **Acceptance criteria:** Logging review finds no configured application path that records excluded values; error responses and diagnostics avoid secrets/content.
- **Verification:** Future TC-NFR-012-01 (logging code/config review); TC-NFR-012-02 (synthetic sensitive-data log inspection).
- **Traceability:** FR-002–FR-016; BR-006, BR-010, BR-029, BR-032, BR-034; UC-001–UC-014.

## 3. Additional proposed quality requirements

These refinements do not change existing NFR identifiers.

| Proposed ID | Requirement | Status and traceability |
|---|---|---|
| PNFR-001 | Apply deny-by-default, per-operation authorization using credential, membership, permission, resource and current-state checks. | Approved design direction; verify future. FR-004–FR-005, FR-014–FR-016; BR-006, BR-008–BR-010, BR-022, BR-032. |
| PNFR-002 | Validate untrusted metadata and messages at backend control boundaries and independently at the receiving browser; bound cumulative received bytes and buffer use. | Approved direction; numeric bounds unresolved. FR-006–FR-011; BR-021–BR-023, BR-028, BR-030. |
| PNFR-003 | Keep credential material in browser memory only; do not persist in localStorage/sessionStorage. Release temporary references, buffers and object URLs when no longer needed, without promising forensic erasure. | Approved direction; lifecycle technical design. FR-016; BR-002, BR-006, BR-034. |
| PNFR-004 | Invalidate in-memory sessions after backend restart; initial MVP assumes one backend instance. | Approved direction; deployment constraint. FR-002, FR-016; BR-012, BR-018. |
| PNFR-005 | Render received text as inert plain text; never auto-navigate/fetch URLs or automatically execute/render downloaded files as active content. | Approved product/security direction. FR-007, FR-011–FR-012; BR-029, BR-037. |

## 4. Benchmark and verification conditions

The PRD's two-second session creation target and proposed P95 500 ms server-side processing target require a benchmark protocol before acceptance. M.5.2 reported historical isolated session-manager and bounded-concurrency measurements using a temporary harness; these are summarized in [Security and Testing](15-Security-and-Testing.md), were not independently repeated during M.8.2, and do not establish production HTTP latency or either NFR target. Define test hardware, runtime/build configuration, network latency, browser, geographic placement, concurrency, warm/cold startup, measured boundaries, percentile method and sample size before judging the targets. End-to-end response time includes network and browser effects; server processing time measures only the server-side operation. Report real-device coverage separately from emulated coverage.

Future `TC-NFR-*` IDs are planning placeholders only. They do not indicate implemented tests or passing results. Security release gates and threat verification are specified in [06-Security-and-Threat-Model.md](06-Security-and-Threat-Model.md).

## 5. Open decisions and limitations

- Exact benchmark conditions and P95 sample protocol.
- Browser version matrix, supported mobile devices and real-device access.
- WCAG 2.2 AA audit scope and assistive technology matrix.
- Exact metadata, filename, message, chunk and buffer bounds; global session capacity.
- Rate-limit implementation boundaries, code-scoped policy and trusted proxy configuration.
- Operational and hosting-provider log retention.
- Verification and acknowledgement timeout values, maximum session lifetime and maximum transfer duration.
- Transfer admission/reconciliation protocol, signaling authentication and reconnect design.
- Resource behavior under background tabs and browser memory pressure.

These are planning gaps, not claims of existing implementation or compliance.
