# DropLink — Product Requirements Document

Version: 0.1 | Status: Draft | Release: MVP 1.0

## 1. Purpose and audience
Enable convenient browser-based sharing of files, text and URLs between two devices. Target students, developers, professionals and everyday users. Personas are unvalidated assumptions.

## 2. Scope and priorities
- Must: anonymous sessions, code pairing, explicit peer approval, encrypted transport, file/text/link sharing, receiver consent, progress, cancellation, expiry and error handling.
- Should: QR pairing, multiple files, drag-and-drop, device naming.
- Could: themes, PWA installation, local history.
- Won't in MVP: accounts, permanent cloud storage, group transfers, resumable transfers.

## 3. Functional requirements
| ID | Requirement |
|---|---|
| FR-001 | Access without registration. |
| FR-002 | Create temporary sessions. |
| FR-003 | Generate unique active pairing codes using secure randomness. |
| FR-004 | Join using a valid code and explicit creator approval. |
| FR-005 | Display connection status. |
| FR-006 | Select and send a file. |
| FR-007 | Send plain text and URLs. |
| FR-008 | Require receiver acceptance or rejection before content transfer. |
| FR-009 | Display file transfer progress. |
| FR-010 | Cancel ongoing transfers. |
| FR-011 | Download completed files. |
| FR-012 | Copy received text. |
| FR-013 | Expire unused pairing codes. |
| FR-014 | Disconnect and close sessions. |
| FR-015 | Display meaningful errors. |
| FR-016 | Clean up expired and disconnected sessions. |

## 4. Non-functional requirements
| ID | Requirement |
|---|---|
| NFR-001 | HTTPS in production and encrypted WebRTC transport. |
| NFR-002 | No permanent server-side content storage. |
| NFR-003 | Proposed session creation target: 2 seconds under test conditions to be defined. |
| NFR-004 | Modern desktop/mobile browsers with required capabilities; verify compatibility. |
| NFR-005 | Responsive layout from 320px upward. |
| NFR-006 | Interrupted transfers must not be reported as successful. |
| NFR-007 | Modular, documented, testable code. |
| NFR-008 | Keyboard navigation, accessible labels and sufficient contrast. |
| NFR-009 | Chunked transfers with bounded memory and size limits. |
| NFR-010 | No paid development or deployment services. |
| NFR-011 | Rate-limit pairing attempts and session creation. |
| NFR-012 | Do not log content or pairing secrets. |

## 5. User stories
- US-001: As a user, I want to share without registration so I can start immediately.
- US-002: As a sender, I want a pairing code so another device can connect.
- US-003: As a receiver, I want to enter a code so I can join the intended session.
- US-004: As a sender, I want to select a file so I can transfer it.
- US-005: As a receiver, I want to accept or reject content so I remain in control.
- US-006: As a user, I want progress information so I know how much remains.
- US-007: As a user, I want to share text and links without another messaging app.
- US-008: As a user, I want to cancel unwanted transfers.
- US-009: As a privacy-conscious user, I want no permanent server-side content storage.
- US-010: As a mobile user, I want a responsive interface.

## 6. Proposed product rules
| Setting | Initial value |
|---|---|
| Pairing code | Six numeric digits, leading zeros allowed |
| Unused code expiry | Five minutes |
| Devices per session | Two |
| Maximum file size | 100 MiB (104857600 bytes) |
| Concurrent transfers | One per session |
| Maximum text length | 10000 characters; counting convention to be defined |
| Connected-session abandonment | 24 continuous hours with neither approved participant having a current authenticated SignalR registration; any such registration resets the clock. Active nonterminal transfers suppress cleanup while their existing deadlines remain valid. |
| Automatic acceptance | Disabled |
| Accounts, database, history | Not required in MVP |

These are draft defaults, not measured limits. Codes are not authentication secrets on their own. Use separate secure session credentials, explicit creator approval and rate limiting. Invalidate codes after successful pairing. Active transfers are not subject to unused-code expiry.

## 7. Primary workflow
Create session → display code → second device enters code → creator approves peer → establish connection → offer content → receiver accepts → transfer → verify completion → save or copy. Rejection, cancellation and failure must be handled explicitly.

## 8. Acceptance criteria
| ID | Given | When | Then |
|---|---|---|---|
| AC-001 | User opens DropLink | Creates a session | Valid temporary code is displayed |
| AC-002 | Join screen | Invalid or expired code entered | Reject without exposing session details |
| AC-003 | Valid pairing request | Creator rejects peer | No peer connection is authorized |
| AC-004 | Connected peers | Receiver rejects content | No content is transferred; sender notified |
| AC-005 | Connected peers and valid file | Receiver accepts and transfer completes | Receiver can save byte-identical file |
| AC-006 | Active transfer | Network fails irrecoverably | Mark interrupted or failed; no successful partial download |
| AC-007 | Active transfer | User cancels | Stop transfer and notify peer where possible |
| AC-008 | Unused code | Five minutes elapse | Code no longer permits joining |
| AC-009 | Active transfer | Original code expires | Transfer is not stopped merely due to code expiry |
| AC-010 | Connected peers | Text transfer accepted and completed | Receiver can copy original text |

## 9. Risks and open decisions
- Direct WebRTC connections may fail due to NAT/firewalls. TURN software is free but hosting and bandwidth may not be. MVP reports unsupported connections clearly; no paid relay dependency.
- Public hosting availability and free quotas must be verified before deployment; local operation is the fallback.
- Browser memory limits and background-tab behavior require testing before finalizing file size limits.
- Threat model, exact rate limits, session credentials, browser matrix and performance test conditions remain to be designed.

## 10. MVP release criteria
Core requirements and acceptance tests pass on the agreed browser/network matrix, no known release-blocking security defects remain, failures are clearly reported, and no paid dependency is required. Document known limitations before release.
