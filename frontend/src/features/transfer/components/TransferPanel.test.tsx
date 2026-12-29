import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { SessionContext, type SessionContextValue } from "../../session/state/useSession";
import { createInitialSessionState } from "../../session/model/sessionState";
import { createInitialTransferState } from "../model/transferState";
import type { TransferState } from "../model/transferState";
import type { TransferSnapshot } from "../model/transferContracts";
import { TransferPanel } from "./TransferPanel";
import { CompletedFileOwner } from "../engine/completedFileOwner";
import type { FileQueueSnapshot } from "../model/fileQueueState";

const emptyQueue: FileQueueSnapshot = { status: "Empty", items: [], itemCount: 0, totalDeclaredBytes: 0, completedCount: 0,
  unsuccessfulCount: 0, queuedCount: 0, activeItemId: null, pendingAdmissionItemId: null, uncertainItemId: null, stopAdvancement: false, pauseReason: null };

afterEach(() => vi.unstubAllGlobals());

function renderPanel(overrides: Partial<SessionContextValue> = {}) {
  const state = createInitialSessionState();
  state.session = { sessionId: "11111111-1111-4111-8111-111111111111", participantId: "33333333-3333-4333-8333-333333333333",
    role: "Creator", permission: "Approved", status: "Connected", revision: 3, pendingParticipantId: null, createdAt: "2026-01-01T00:00:00Z",
    pairingCode: null, pairingCodeExpiresAt: null, reconciliationRequired: false, terminalStatus: null,
    transport: { status: "Ready" as const, negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } };
  const sessionId = state.session.sessionId;
  const participantId = state.session.participantId;
  let context: SessionContextValue = { state, transferState: { ...createInitialTransferState(), generation: 0,
    sessionId, participantId, localTransportReady: true,
    admissionSequence: 1, sessionRevision: 3, selectedFile: { name: "photo.png", size: 0, mimeHint: null } },
    completedFileOwner: new CompletedFileOwner(), close: vi.fn(async () => true), reset: vi.fn(), create: vi.fn(async () => true), join: vi.fn(async () => true), refreshStatus: vi.fn(async () => true),
    approvePending: vi.fn(async () => true), rejectPending: vi.fn(async () => true), withdraw: vi.fn(async () => true), reconnectRealtime: vi.fn(async () => true),
    retryConnection: vi.fn(async () => true), outgoingSharingAvailable: true, localPreparationAvailable: true,
    beginFileSelection: () => ({ sessionId, participantId, generation: state.generation }),
    dismissOutcome: vi.fn(), fileQueue: emptyQueue, addFilesToQueue: vi.fn((files: readonly File[]) => ({ kind: "added" as const, itemIds: files.map((_, index) => `item-${index}`), skippedDuplicates: 0 })),
    removeQueuedFile: vi.fn(() => true), startFileQueue: vi.fn(async () => true), continueFileQueue: vi.fn(async () => true),
    cancelRemainingFiles: vi.fn(() => true), discardFileQueue: vi.fn(() => true), clearFileQueue: vi.fn(() => true), reconcileFileQueue: vi.fn(async () => true),
    ...overrides };
  const view = render(<SessionContext.Provider value={context}><TransferPanel /></SessionContext.Provider>);
  return { ...view, rerenderContext: (next: Partial<SessionContextValue>) => {
    context = { ...context, ...next };
    view.rerender(<SessionContext.Provider value={context}><TransferPanel /></SessionContext.Provider>);
  } };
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
    terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false };
  state.localProgress = { generation: 4, sessionId: state.sessionId, transferId: "22222222-2222-4222-8222-222222222222", role, bytes: localBytes, totalBytes, phase };
  return state;
}

describe("TransferPanel", () => {
  it("offers accessible multiple-file selection and does not start sharing on selection", () => {
    const requestTransfer = vi.fn(async () => true);
    const addFilesToQueue = vi.fn((files: readonly File[]) => ({ kind: "added" as const, itemIds: files.map(() => "queue-one"), skippedDuplicates: 0 }));
    renderPanel({ requestTransfer, addFilesToQueue });
    const picker = screen.getByLabelText("Choose files");
    expect(picker).toHaveAttribute("multiple");
    fireEvent.change(picker, { target: { files: [new File(["one"], "one.txt"), new File(["two"], "two.txt")] } });
    expect(addFilesToQueue).toHaveBeenCalledOnce();
    expect(addFilesToQueue.mock.calls[0]?.[0]).toHaveLength(2);
    expect(requestTransfer).not.toHaveBeenCalled();
  });

  it("passes all valid dropped files atomically to the queue action without starting sharing", () => {
    const first = new File(["hello"], "drop.txt", { type: "text/plain" });
    const second = new File(["world"], "drop.txt", { type: "text/plain" });
    const addFilesToQueue = vi.fn((files: readonly File[]) => ({ kind: "added" as const, itemIds: files.map((_, index) => `queue-${index}`), skippedDuplicates: 0 }));
    const requestTransfer = vi.fn(async () => true);
    renderPanel({ addFilesToQueue, requestTransfer });
    const zone = screen.getByTestId("file-dropzone");
    fireEvent.drop(zone, { dataTransfer: { types: ["Files"], items: [first, second].map((file) => ({ kind: "file", getAsFile: () => file })), files: [first, second] } });
    expect(addFilesToQueue).toHaveBeenCalledOnce();
    expect(addFilesToQueue.mock.calls[0]?.[0]).toEqual([first, second]);
    expect(requestTransfer).not.toHaveBeenCalled();
  });

  it("preserves the existing queue when an atomic addition is rejected", () => {
    const first = new File(["one"], "one.txt"); const second = new File(["two"], "two.txt");
    const existing: FileQueueSnapshot = { ...emptyQueue, status: "Ready", items: [{ id: "existing-id", fileName: "already.txt", size: 4, mimeHint: null, status: "Queued" }],
      itemCount: 1, totalDeclaredBytes: 4, queuedCount: 1 };
    const addFilesToQueue = vi.fn((files: readonly File[]) => { void files.length; return { kind: "rejected" as const, reason: "too_many_items" as const }; });
    renderPanel({ fileQueue: existing, addFilesToQueue });
    fireEvent.drop(screen.getByTestId("file-dropzone"), { dataTransfer: { types: ["Files"],
      items: [{ kind: "file", getAsFile: () => first }, { kind: "file", getAsFile: () => second }], files: [first, second] } });
    expect(addFilesToQueue).toHaveBeenCalledOnce();
    expect(screen.getByText("already.txt")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("A batch can contain up to 5 files. Nothing was added.");
  });

  it("keeps the drop target active across nested drag events without visual flicker", () => {
    renderPanel();
    const zone = screen.getByTestId("file-dropzone");
    const dataTransfer = { types: ["Files"], items: [{ kind: "file", getAsFile: () => new File([], "nested.txt") }], files: [] };
    fireEvent.dragEnter(zone, { dataTransfer }); fireEvent.dragEnter(zone, { dataTransfer });
    expect(zone).toHaveAttribute("data-drag-active", "true");
    fireEvent.dragLeave(zone, { dataTransfer });
    expect(zone).toHaveAttribute("data-drag-active", "true");
    fireEvent.dragLeave(zone, { dataTransfer });
    expect(zone).toHaveAttribute("data-drag-active", "false");
  });

  it("allows local file preparation while a transfer mutation is busy without initiating another transfer", () => {
    const file = new File(["hello"], "drop.txt");
    const addFilesToQueue = vi.fn(() => ({ kind: "added" as const, itemIds: ["queued"], skippedDuplicates: 0 }));
    const transferState = { ...createInitialTransferState(), mutation: "admission" as const };
    renderPanel({ transferState, addFilesToQueue });
    const zone = screen.getByTestId("file-dropzone");
    const dataTransfer = { types: ["Files"], items: [{ kind: "file", getAsFile: () => file }], files: [file] };
    fireEvent.dragEnter(zone, { dataTransfer });
    fireEvent.drop(zone, { dataTransfer });
    expect(addFilesToQueue).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Choose files")).toBeEnabled();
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

  it("keeps local preparation available while blocking network transfer requests", () => {
    const selectTransferText = vi.fn(() => true);
    const requestTransfer = vi.fn(async () => true);
    const addFilesToQueue = vi.fn(() => ({ kind: "added" as const, itemIds: ["prepared"], skippedDuplicates: 0 }));
    const view = renderPanel({ selectTransferText, requestTransfer, addFilesToQueue });
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const text = screen.getByLabelText("Text to share");
    fireEvent.change(text, { target: { value: "draft to keep" } });

    view.rerenderContext({ outgoingSharingAvailable: false });

    expect(screen.getByLabelText("Text to share")).toHaveValue("draft to keep");
    expect(screen.getByRole("button", { name: "Text" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Link" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    fireEvent.change(screen.getByLabelText("HTTP or HTTPS link"), { target: { value: "https://example.test/prepared" } });
    view.rerenderContext({ localPreparationAvailable: true, outgoingSharingAvailable: false });
    expect(screen.getByLabelText("HTTP or HTTPS link")).toHaveValue("https://example.test/prepared");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect(screen.getByLabelText("Choose files")).toBeEnabled();
    expect(screen.getByText(/session is still active/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File(["x"], "prepared.txt")] } });
    expect(addFilesToQueue).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    expect(screen.getByRole("button", { name: "Request transfer" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Request transfer" }));
    expect(selectTransferText).not.toHaveBeenCalled();
    expect(requestTransfer).not.toHaveBeenCalled();
    view.unmount();
    const retainedQueue: FileQueueSnapshot = { ...emptyQueue, status: "Ready",
      items: [{ id: "retained-item", fileName: "retained.txt", size: 12, mimeHint: "text/plain", status: "Queued" }],
      itemCount: 1, totalDeclaredBytes: 12, queuedCount: 1 };
    renderPanel({ outgoingSharingAvailable: false, fileQueue: retainedQueue });
    expect(screen.getByLabelText("Choose files")).toBeEnabled();
    expect(screen.getByText("retained.txt")).toBeInTheDocument();
  });

  it("keeps local preparation available while authoritative status reconciliation is required", () => {
    const state = createInitialSessionState();
    state.session = { sessionId: "11111111-1111-4111-8111-111111111111", participantId: "33333333-3333-4333-8333-333333333333",
      role: "Creator", permission: "Approved", status: "Connected", revision: 3, pendingParticipantId: null, createdAt: "2026-01-01T00:00:00Z",
      pairingCode: null, pairingCodeExpiresAt: null, reconciliationRequired: true, terminalStatus: null,
      transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false } };
    renderPanel({ state, localPreparationAvailable: true, outgoingSharingAvailable: false });
    expect(screen.getByLabelText("Choose files")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const draft = screen.getByLabelText("Text to share");
    expect(draft).toBeEnabled();
    fireEvent.change(draft, { target: { value: "keep this draft" } });
    expect(screen.getByRole("button", { name: "Request transfer" })).toBeDisabled();
  });

  it("associates invalid text and link fields with their helper and error messages", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const text = screen.getByLabelText("Text to share");
    fireEvent.change(text, { target: { value: "x".repeat(10_001) } });
    expect(text).toHaveAttribute("aria-invalid", "true");
    const textDescriptions = text.getAttribute("aria-describedby")!.split(" ");
    expect(textDescriptions).toHaveLength(2);
    expect(textDescriptions.map((id) => document.getElementById(id)?.textContent).join(" ")).toMatch(/Text size.*exceeds the allowed size/);

    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    const link = screen.getByLabelText("HTTP or HTTPS link");
    fireEvent.change(link, { target: { value: "javascript:alert(1)" } });
    expect(link).toHaveAttribute("aria-invalid", "true");
    const linkDescriptions = link.getAttribute("aria-describedby")!.split(" ");
    expect(linkDescriptions).toHaveLength(2);
    expect(linkDescriptions.map((id) => document.getElementById(id)?.textContent).join(" ")).toMatch(/Text size.*valid absolute HTTP or HTTPS URL/);
  });

  it("removes stale field errors when the active content mode changes", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    const text = screen.getByLabelText("Text to share");
    fireEvent.change(text, { target: { value: "x".repeat(10_001) } });
    expect(text).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", { name: "File" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(document.getElementById(text.id)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Choose files")).toBeInTheDocument();
  });

  it("keeps text and link sharing available when file selection is unsupported", () => {
    vi.stubGlobal("File", undefined);
    renderPanel();
    expect(screen.getByRole("status")).toHaveTextContent("File selection is unavailable in this browser");
    expect(screen.queryByLabelText("Choose files")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    expect(screen.getByLabelText("Text to share")).toBeInTheDocument();
  });

  it("shows consent actions only for the receiver in the authoritative request snapshot", () => {
    const acceptTransfer = vi.fn(async () => true);
    const rejectTransfer = vi.fn(async () => true);
    const state = createInitialTransferState();
    state.localTransportReady = true;
    state.snapshot = { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222",
      senderParticipantId: "44444444-4444-4444-8444-444444444444", receiverParticipantId: "33333333-3333-4333-8333-333333333333",
      metadata: { kind: "File", declaredBytes: 0, fileName: "empty.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Requested", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: new Date(Date.now() + 60_000).toISOString(),
      acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1,
      sessionRevision: 4, terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false };
    renderPanel({ transferState: state, acceptTransfer, rejectTransfer });
    fireEvent.click(screen.getByRole("button", { name: "Accept request" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject request" }));
    expect(acceptTransfer).toHaveBeenCalledOnce(); expect(rejectTransfer).toHaveBeenCalledOnce();
    expect(screen.getByText(/Respond within/)).toBeInTheDocument();
  });

  it("blocks receiver acceptance until authoritative transport, native peer, and control channel are ready", () => {
    const state = createInitialSessionState();
    state.session = { sessionId: "11111111-1111-4111-8111-111111111111", participantId: "33333333-3333-4333-8333-333333333333",
      role: "Joiner", permission: "Approved", status: "Connected", revision: 3, pendingParticipantId: null, createdAt: "2026-01-01T00:00:00Z",
      pairingCode: null, pairingCodeExpiresAt: null, reconciliationRequired: false, terminalStatus: null,
      transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false } };
    const incoming = { ...createInitialTransferState(), localTransportReady: true, snapshot: { sessionId: state.session.sessionId,
      transferId: "22222222-2222-4222-8222-222222222222", senderParticipantId: "44444444-4444-4444-8444-444444444444",
      receiverParticipantId: state.session.participantId, metadata: { kind: "File" as const, declaredBytes: 0, fileName: "zero.bin", mimeHint: null,
        utf16CodeUnits: null, utf8PayloadBytes: null }, status: "Requested" as const, createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z", consentDeadline: new Date(Date.now() + 60_000).toISOString(), acceptedAt: null,
      verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 4,
      terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false } };
    renderPanel({ state, transferState: incoming, outgoingSharingAvailable: false });
    expect(screen.getByRole("button", { name: "Accept request" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reject request" })).toBeEnabled();
    expect(screen.getByText(/requires the session, peer connection, and live control channel/)).toBeInTheDocument();
  });

  it("does not offer queue continuation while an exact active transfer still needs reconciliation", () => {
    const pausedActiveQueue: FileQueueSnapshot = { ...emptyQueue, status: "Paused", activeItemId: "active-item", queuedCount: 1,
      pauseReason: "transport_interrupted", items: [
        { id: "active-item", fileName: "active.bin", size: 1, mimeHint: null, status: "Active" },
        { id: "queued-item", fileName: "later.bin", size: 1, mimeHint: null, status: "Queued" },
      ], itemCount: 2, totalDeclaredBytes: 2 };
    renderPanel({ fileQueue: pausedActiveQueue });
    expect(screen.queryByRole("button", { name: "Continue sharing" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reconcile active transfer" })).toBeEnabled();
    expect(screen.getAllByText(/active transfer must be reconciled/).length).toBeGreaterThan(0);
  });

  it("keeps incoming consent available while an outgoing file queue exists", () => {
    const incoming = { ...createInitialTransferState(), localTransportReady: true, snapshot: { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222",
      senderParticipantId: "44444444-4444-4444-8444-444444444444", receiverParticipantId: "33333333-3333-4333-8333-333333333333",
      metadata: { kind: "File" as const, declaredBytes: 0, fileName: "incoming-empty.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Requested" as const, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: new Date(Date.now() + 60_000).toISOString(),
      acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 4,
      terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false } };
    const localQueue: FileQueueSnapshot = { ...emptyQueue, status: "Ready", items: [{ id: "local-item-id", fileName: "local.bin", size: 4, mimeHint: null, status: "Queued" }],
      itemCount: 1, queuedCount: 1, totalDeclaredBytes: 4 };
    const acceptTransfer = vi.fn(async () => true);
    renderPanel({ transferState: incoming, fileQueue: localQueue, acceptTransfer });
    expect(screen.getByText("local.bin")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Accept request" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Accept request" }));
    expect(acceptTransfer).toHaveBeenCalledOnce();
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
      expect(screen.getAllByRole("status").some((element) => element.textContent?.includes(message))).toBe(true);
      view.unmount();
    }
  });

  it("restores incoming consent after removing retained content and keeps outgoing admission independent", () => {
    const owner = new CompletedFileOwner();
    for (let index = 0; index < 5; index += 1) retainForTest(owner, `old-${index}`, `old-${index}.bin`);
    const incoming = { ...createInitialTransferState(), localTransportReady: true, snapshot: { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222",
      senderParticipantId: "44444444-4444-4444-8444-444444444444", receiverParticipantId: "33333333-3333-4333-8333-333333333333",
      metadata: { kind: "File" as const, declaredBytes: 1, fileName: "next.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
      status: "Requested" as const, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: new Date(Date.now() + 60_000).toISOString(),
      acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 4,
      terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1", receiverReportedSuccess: false, senderReportedSuccess: false } };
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
    const selectTransferText = vi.fn(() => true);
    renderPanel({ completedFileOwner: fullOwner, requestTransfer, selectTransferText });
    fireEvent.click(screen.getByRole("button", { name: "Text" }));
    fireEvent.change(screen.getByLabelText("Text to share"), { target: { value: "hello" } });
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
    expect(screen.getAllByText("Cancelling transfer...")).toHaveLength(2);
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
