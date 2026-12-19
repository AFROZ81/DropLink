import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { SessionContext, type SessionContextValue } from "../../session/state/useSession";
import { createInitialSessionState } from "../../session/model/sessionState";
import { createInitialTransferState } from "../model/transferState";
import type { TransferState } from "../model/transferState";
import type { TransferSnapshot } from "../model/transferContracts";
import { TransferPanel } from "./TransferPanel";
import { CompletedFileOwner } from "../engine/completedFileOwner";

function renderPanel(overrides: Partial<SessionContextValue> = {}) {
  const state = createInitialSessionState();
  state.session = { sessionId: "11111111-1111-4111-8111-111111111111", participantId: "33333333-3333-4333-8333-333333333333",
    role: "Creator", permission: "Approved", status: "Connected", revision: 3, pendingParticipantId: null, createdAt: "2026-01-01T00:00:00Z",
    pairingCode: null, pairingCodeExpiresAt: null, reconciliationRequired: false, terminalStatus: null };
  const context: SessionContextValue = { state, transferState: { ...createInitialTransferState(), generation: 0,
    sessionId: state.session.sessionId, participantId: state.session.participantId, localTransportReady: true,
    admissionSequence: 1, sessionRevision: 3, selectedFile: { name: "photo.png", size: 0, mimeHint: null } },
    completedFileOwner: new CompletedFileOwner(), close: vi.fn(async () => true), reset: vi.fn(), create: vi.fn(async () => true), join: vi.fn(async () => true), refreshStatus: vi.fn(async () => true),
    approvePending: vi.fn(async () => true), rejectPending: vi.fn(async () => true), withdraw: vi.fn(async () => true), reconnectRealtime: vi.fn(async () => true),
    dismissOutcome: vi.fn(), ...overrides };
  return render(<SessionContext.Provider value={context}><TransferPanel /></SessionContext.Provider>);
}
function retainForTest(owner: CompletedFileOwner, transferId: string, fileName: string) {
  const token = owner.reserve("11111111-1111-4111-8111-111111111111", transferId, 1, fileName);
  if (!token || !owner.retainReserved(token, { blob: new Blob(["x"]), fileName, size: 1, chunkCount: 1 })) throw new Error("could not retain synthetic file");
}
function activeTransferState(role: "sender" | "receiver", totalBytes: number, localBytes: number, phase: "waiting" | "transferring" | "finalizing", status: TransferSnapshot["status"] = "Transferring"): TransferState {
  const state = createInitialTransferState(4);
  const senderParticipantId = role === "sender" ? "33333333-3333-4333-8333-333333333333" : "44444444-4444-4444-8444-444444444444";
  const receiverParticipantId = role === "receiver" ? "33333333-3333-4333-8333-333333333333" : "44444444-4444-4444-8444-444444444444";
  state.sessionId = "11111111-1111-4111-8111-111111111111";
  state.participantId = "33333333-3333-4333-8333-333333333333";
  state.snapshot = { sessionId: state.sessionId, transferId: "22222222-2222-4222-8222-222222222222", senderParticipantId, receiverParticipantId,
    metadata: { kind: "File", declaredBytes: totalBytes, fileName: "report.pdf", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
    status, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: "2026-01-01T00:01:00Z", acceptedAt: "2026-01-01T00:00:00Z",
    verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 4, transferRevision: 2, sessionRevision: 3,
    terminalReason: null, receiverReportedSuccess: false, senderReportedSuccess: false };
  state.localProgress = { generation: 4, sessionId: state.sessionId, transferId: state.snapshot.transferId, role, bytes: localBytes, totalBytes, phase };
  return state;
}

describe("TransferPanel", () => {
  it("offers accessible file selection and an explicit request action", () => {
    const requestTransfer = vi.fn(async () => true);
    renderPanel({ requestTransfer });
    expect(screen.getByLabelText("Choose one file")).toBeInTheDocument();
    expect(screen.getByText(/photo\.png/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Request transfer" }));
    expect(requestTransfer).toHaveBeenCalledOnce();
  });

  it("offers explicit text and link sharing with concise size guidance", () => {
    const selectTransferText = vi.fn(() => true); const requestTransfer = vi.fn(async () => true);
    renderPanel({ selectTransferText, requestTransfer });
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const text = screen.getByLabelText("Text to share");
    fireEvent.change(text, { target: { value: "hello\n🌍" } });
    expect(screen.getByText("Text size: 8 / 10,000 units · 10 / 30,000 bytes")).toBeInTheDocument();
    expect(requestTransfer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Request transfer" }));
    expect(selectTransferText).toHaveBeenCalledWith("Text", "hello\n🌍"); expect(requestTransfer).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    fireEvent.change(screen.getByLabelText("HTTP or HTTPS link"), { target: { value: "javascript:alert(1)" } });
    expect(screen.getByRole("button", { name: "Request transfer" })).toBeDisabled();
  });

  it("shows consent actions only for the receiver in the authoritative request snapshot", () => {
    const acceptTransfer = vi.fn(async () => true);
    const rejectTransfer = vi.fn(async () => true);
    const state = createInitialTransferState();
    state.snapshot = { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222",
      senderParticipantId: "44444444-4444-4444-8444-444444444444", receiverParticipantId: "33333333-3333-4333-8333-333333333333",
      metadata: { kind: "File", declaredBytes: 0, fileName: "empty.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Requested", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: new Date(Date.now() + 60_000).toISOString(),
      acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1,
      sessionRevision: 4, terminalReason: null, receiverReportedSuccess: false, senderReportedSuccess: false };
    renderPanel({ transferState: state, acceptTransfer, rejectTransfer });
    fireEvent.click(screen.getByRole("button", { name: "Accept request" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject request" }));
    expect(acceptTransfer).toHaveBeenCalledOnce(); expect(rejectTransfer).toHaveBeenCalledOnce();
    expect(screen.getByText(/Respond within/)).toBeInTheDocument();
  });

  it("shows sanitized rate-limit guidance without technical request diagnostics", () => {
    const transferState = { ...createInitialTransferState(), error: "Too many transfer requests. Try again in about 2 seconds.",
      retryAfterMs: 1_250, diagnostic: { requestCategory: "progress", status: 429, code: "rate_limit_exceeded", retryAfterMs: 1_250 } };
    renderPanel({ transferState });
    expect(screen.getByRole("alert")).toHaveTextContent("Too many transfer requests. Try again in about 2 seconds.");
    expect(screen.queryByText(/Request progress|HTTP 429|rate_limit_exceeded|Retry-After/)).toBeNull();
    expect(screen.queryByText(/credential|pairing|ticket|raw response/i)).toBeNull();
  });

  it("keeps safe busy, stale, outage, network, ambiguous, authorization, and expiry messages distinct", () => {
    const messages = [
      "Another transfer is currently active.",
      "Transfer information changed. Refreshing transfer status.",
      "Transfer service is temporarily unavailable.",
      "Transfer status could not be reached.",
      "The transfer request timed out. Its outcome may need reconciliation.",
      "Transfer authorization is no longer available.",
      "This transfer request has expired.",
    ];
    for (const message of messages) {
      const view = renderPanel({ transferState: { ...createInitialTransferState(), error: message,
        diagnostic: { requestCategory: "transfer-mutation", status: 503, code: "internal_code", retryAfterMs: null } } });
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(screen.queryByText(/transfer-mutation|HTTP 503|internal_code/)).toBeNull();
      view.unmount();
    }
  });

  it("keeps reported completion, rejection, cancellation, and failure outcomes distinct", () => {
    const outcomes: Array<[TransferSnapshot["status"], string]> = [
      ["Completed", "The transfer was reported complete."],
      ["Rejected", "The request was declined."],
      ["Cancelled", "The transfer was cancelled."],
      ["Failed", "The transfer could not be completed."],
    ];
    for (const [status, message] of outcomes) {
      const view = renderPanel({ transferState: activeTransferState("sender", 10, 10, "finalizing", status) });
      expect(screen.getByRole("status")).toHaveTextContent(message);
      view.unmount();
    }
  });

  it("restores incoming consent after removing retained content and keeps outgoing admission independent", () => {
    const owner = new CompletedFileOwner();
    for (let index = 0; index < 5; index += 1) retainForTest(owner, `old-${index}`, `old-${index}.bin`);
    const incoming = { ...createInitialTransferState(), snapshot: { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222",
      senderParticipantId: "44444444-4444-4444-8444-444444444444", receiverParticipantId: "33333333-3333-4333-8333-333333333333",
      metadata: { kind: "File" as const, declaredBytes: 1, fileName: "next.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Requested" as const, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: new Date(Date.now() + 60_000).toISOString(),
      acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 4,
      terminalReason: null, receiverReportedSuccess: false, senderReportedSuccess: false } };
    const acceptTransfer = vi.fn(async () => true);
    const view = renderPanel({ completedFileOwner: owner, transferState: incoming, acceptTransfer });
    expect(screen.getByText("This item exceeds the space currently available. Remove previously received items or ask the sender to try a smaller item. Removing items may not make every item fit.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept request" })).toBeDisabled();
    const first = owner.getSnapshot().items[0]; if (!first) throw new Error("expected retained file");
    act(() => { owner.remove(first.id); });
    expect(owner.canReserve("11111111-1111-4111-8111-111111111111", incoming.snapshot!.transferId, incoming.snapshot!.metadata.declaredBytes)).toBe(true);
    expect(screen.getByRole("button", { name: "Accept request" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Accept request" })); expect(acceptTransfer).toHaveBeenCalledOnce();
    view.unmount(); owner.dispose();

    const fullOwner = new CompletedFileOwner();
    for (let index = 0; index < 5; index += 1) retainForTest(fullOwner, `full-${index}`, `full-${index}.bin`);
    const requestTransfer = vi.fn(async () => true);
    renderPanel({ completedFileOwner: fullOwner, requestTransfer });
    fireEvent.click(screen.getByRole("button", { name: "Request transfer" })); expect(requestTransfer).toHaveBeenCalledOnce();
    fullOwner.dispose();
  });

  it("shows sender-local progress separately from backend receiver-reported progress", () => {
    const cancelTransfer = vi.fn(async () => true);
    const transferState = activeTransferState("sender", 10, 7, "transferring");
    renderPanel({ transferState, cancelTransfer });
    const progress = screen.getByRole("progressbar", { name: "report.pdf transfer progress" });
    expect(progress).toHaveAttribute("aria-valuemin", "0");
    expect(progress).toHaveAttribute("aria-valuemax", "100");
    expect(progress).toHaveAttribute("aria-valuenow", "70");
    expect(screen.getByText("70% · 7 bytes of 10 bytes")).toBeInTheDocument();
    expect(screen.getByText(/Locally sent: 7 bytes. Local send progress does not confirm delivery/)).toBeInTheDocument();
    expect(screen.getByText("The receiver has reported 4 bytes received.")).toBeInTheDocument();
    expect(screen.getByText(/Sending file…/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel transfer" }));
    expect(cancelTransfer).toHaveBeenCalledOnce();
  });

  it("keeps cancellation actionable during another mutation and presents pending cancellation without claiming success", () => {
    const cancelTransfer = vi.fn(async () => true);
    const active = activeTransferState("sender", 10, 4, "transferring");
    active.mutation = "verifying";
    const view = renderPanel({ transferState: active, cancelTransfer });
    const cancel = screen.getByRole("button", { name: "Cancel transfer" });
    expect(cancel).toBeEnabled();
    fireEvent.click(cancel);
    expect(cancelTransfer).toHaveBeenCalledOnce();
    view.unmount();

    const pending = activeTransferState("sender", 10, 4, "transferring");
    pending.mutation = "cancel";
    renderPanel({ transferState: pending, cancelTransfer });
    expect(screen.getByRole("status")).toHaveTextContent("Cancelling transfer...");
    expect(screen.getByRole("button", { name: "Cancelling transfer..." })).toBeDisabled();
    expect(screen.queryByText("The transfer was cancelled.")).toBeNull();
    expect(cancelTransfer).toHaveBeenCalledOnce();
  });

  it("shows receiver finalization at 100 percent without claiming completion", () => {
    const transferState = activeTransferState("receiver", 10, 10, "finalizing", "Verifying");
    renderPanel({ transferState });
    expect(screen.getByRole("progressbar", { name: "report.pdf transfer progress" })).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByText(/Finalizing transfer…/)).toBeInTheDocument();
    expect(screen.getByText("The file is assembled. Waiting for successful transfer completion to be confirmed.")).toBeInTheDocument();
    expect(screen.queryByText(/Transfer completed/)).toBeNull();
    expect(screen.getByText("The receiver has reported 4 bytes received.")).toBeInTheDocument();
  });

  it("handles zero-byte completion and clamps malformed presentation values", () => {
    const zeroByte = activeTransferState("receiver", 0, 0, "finalizing");
    const view = renderPanel({ transferState: zeroByte });
    expect(screen.getByRole("progressbar", { name: "report.pdf transfer progress" })).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByText("100% · 0 bytes of 0 bytes")).toBeInTheDocument();
    const malformed = activeTransferState("sender", 10, 99, "transferring");
    view.unmount();
    renderPanel({ transferState: malformed });
    expect(screen.getByRole("progressbar", { name: "report.pdf transfer progress" })).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByText("100% · 10 bytes of 10 bytes")).toBeInTheDocument();
  });
});
