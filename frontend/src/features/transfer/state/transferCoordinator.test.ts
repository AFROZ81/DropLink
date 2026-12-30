import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionCredentialOwner } from "../../session/credentials/sessionCredentialOwner";
import type { SessionStatusResponse } from "../../session/model/sessionContracts";
import { parseSessionTransferNotification } from "../../session/realtime/sessionRealtimeContracts";
import { TransferCoordinator, type TransferAuthorizationCapability } from "./transferCoordinator";
import type { DataChannelTransportMessage } from "../transport/dataChannelTransport";
import { CompletedFileOwner } from "../engine/completedFileOwner";
import { decodeDataChannelMessage } from "../protocol/protocolValidation";
import type { TransferControlMessage } from "../protocol/transferControlMessages";
import type { FileQueueBinding } from "../model/fileQueueState";
import { configureRuntimeDiagnostics, exportDiagnosticReport, getDiagnosticView } from "../../diagnostics/runtimeDiagnostics";

const sessionId = "11111111-1111-4111-8111-111111111111";
const transferId = "22222222-2222-4222-8222-222222222222";
const participantId = "33333333-3333-4333-8333-333333333333";
const otherId = "44444444-4444-4444-8444-444444444444";
const status = { sessionId, participantId, role: "Creator" as const, permission: "Approved" as const, status: "Connected" as const,
  createdAt: "2026-01-01T00:00:00Z", revision: 8, pendingParticipantId: null, transport: { status: "Ready" as const, negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } };
const snapshot = { sessionId, transferId, senderParticipantId: participantId, receiverParticipantId: otherId,
  metadata: { kind: 0, declaredBytes: 0, fileName: "empty.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null }, status: "Requested",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: "2099-01-01T00:00:00Z", acceptedAt: null,
  verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 9,
  terminalReason: null, negotiationEpoch: 1, readinessGeneration: 1, receiverReportedSuccess: false, senderReportedSuccess: false };
const reconciliation = (transfer: unknown = null) => ({ transfer, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 8 });
const response = (value: unknown, statusCode = 200) => new Response(JSON.stringify(value), { status: statusCode, headers: { "Content-Type": "application/json" } });
function retainSynthetic(owner: CompletedFileOwner, transferId: string, fileName: string) {
  const token = owner.reserve(sessionId, transferId, 1, fileName);
  if (!token || !owner.retainReserved(token, { blob: new Blob(["x"]), fileName, size: 1, chunkCount: 1 })) throw new Error("could not retain synthetic file");
}
afterEach(() => { vi.unstubAllGlobals(); configureRuntimeDiagnostics(false); });

describe("TransferCoordinator", () => {
  it("moves its sole message subscription to the current DataChannel when peer ownership changes", async () => {
    configureRuntimeDiagnostics(true);
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    let peerGeneration = 1;
    const makePort = () => {
      const listeners = new Set<(message: DataChannelTransportMessage) => void>();
      let subscribeCount = 0;
      return { listeners, get subscribeCount() { return subscribeCount; }, limit: 16_440,
      subscribe: (listener: (message: DataChannelTransportMessage) => void) => {
        subscribeCount += 1;
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      sendControl: async () => ({ sent: true as const }), sendFrame: async () => ({ sent: true as const }) };
    };
    const oldPort = makePort();
    let currentPort: ReturnType<typeof makePort> | null = oldPort;
    let controlPlaneReady = true;
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(reconciliation()));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration, controlPlaneReady, localTransportReady: true }),
      onSessionRevision: vi.fn(), getDataChannel: () => currentPort });

    coordinator.bind();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(oldPort.listeners.size).toBe(1);

    peerGeneration = 2;
    currentPort = null;
    coordinator.bind();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(oldPort.listeners.size).toBe(0);

    const secondPort = makePort();
    currentPort = secondPort;
    coordinator.bind();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    coordinator.bind();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(secondPort.subscribeCount).toBe(1);
    expect(secondPort.listeners.size).toBe(1);
    controlPlaneReady = false;
    coordinator.bind({ reconcile: false });
    expect(secondPort.subscribeCount).toBe(1);
    expect(secondPort.listeners.size).toBe(1);
    controlPlaneReady = true;

    peerGeneration = 3;
    currentPort = makePort();
    coordinator.bind();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(secondPort.listeners.size).toBe(0);
    expect(currentPort.listeners.size).toBe(1);
    coordinator.dispose();
    expect(currentPort.listeners.size).toBe(0);
    expect(getDiagnosticView().events.filter((event) => event.name === "transfer_subscription_attached")).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it.each([
    { role: "Creator" as const, kind: "File" as const }, { role: "Creator" as const, kind: "Text" as const }, { role: "Creator" as const, kind: "Link" as const },
    { role: "Joiner" as const, kind: "File" as const }, { role: "Joiner" as const, kind: "Text" as const }, { role: "Joiner" as const, kind: "Link" as const },
  ])("uses the replacement DataChannel for a freshly consented $kind transfer from the $role", async ({ role, kind }) => {
    configureRuntimeDiagnostics(true);
    const actorId = role === "Creator" ? participantId : otherId;
    const receiverId = role === "Creator" ? otherId : participantId;
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: actorId, credential: "private" });
    let peerGeneration = 1;
    let currentSession: SessionStatusResponse = { ...status, participantId: actorId, role,
      transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } };
    const makePort = () => {
      const listeners = new Set<(message: DataChannelTransportMessage) => void>();
      const controls: TransferControlMessage[] = [];
      const frames: Uint8Array[] = [];
      return { listeners, controls, frames, limit: 16_440,
        subscribe: (listener: (message: DataChannelTransportMessage) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        emit: (message: DataChannelTransportMessage) => { for (const listener of [...listeners]) listener(message); },
        sendControl: async (message: TransferControlMessage) => { controls.push(message); return { sent: true as const }; },
        sendFrame: async (frame: { payload: Uint8Array }) => { frames.push(frame.payload); return { sent: true as const }; } };
    };
    const retiredPort = makePort();
    let currentPort = retiredPort;
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const file = new File([new Uint8Array([7, 8, 9])], "replacement.bin", { type: "application/octet-stream" });
    const text = "replacement text 🌍";
    const link = "https://example.test/replacement?source=peer";
    const value = kind === "File" ? file : kind === "Text" ? text : link;
    const bytes = kind === "File" ? file.size : new TextEncoder().encode(value as string).byteLength;
    const metadata = kind === "File" ? { kind: 0, declaredBytes: bytes, fileName: file.name, mimeHint: file.type, utf16CodeUnits: null, utf8PayloadBytes: null } :
      { kind: kind === "Text" ? 1 : 2, declaredBytes: bytes, fileName: null, mimeHint: null,
        utf16CodeUnits: (value as string).length, utf8PayloadBytes: bytes };
    type MutableTransfer = Omit<typeof snapshot, "status" | "metadata" | "acceptedAt" | "transferId"> & {
      status: string; metadata: typeof metadata; acceptedAt: string | null; transferId: string;
    };
    let live: MutableTransfer | null = null;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: live ? 2 : 1,
        nextOperationSequence: 1, sessionRevision: live?.sessionRevision ?? currentSession.revision });
      if (path.endsWith("/transfers") && init?.method === "POST") {
        live = { ...snapshot, transferId: queuedTransferId, senderParticipantId: actorId, receiverParticipantId: receiverId,
          metadata, status: "Requested", sessionRevision: currentSession.revision + 1, negotiationEpoch: 2, readinessGeneration: 2 };
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: 1,
          sessionRevision: live.sessionRevision, replayed: false }, 201);
      }
      if (path.endsWith("/start") && init?.method === "POST") {
        live = { ...live!, status: "Transferring", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 3,
          sessionRevision: live!.sessionRevision + 2 };
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: 2,
          sessionRevision: live.sessionRevision, replayed: false });
      }
      throw new Error(`unexpected endpoint: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: currentSession, peerGeneration, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), getDataChannel: () => currentPort });

    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.isQuiescent).toBe(true));
    const obsoleteListener = [...retiredPort.listeners][0];
    peerGeneration = 2;
    currentSession = { ...currentSession, revision: currentSession.revision + 1,
      transport: { status: "Ready", negotiationEpoch: "2", readinessGeneration: "2", participantReady: true } };
    const replacementPort = makePort();
    currentPort = replacementPort;
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.isQuiescent).toBe(true));
    expect(retiredPort.listeners.size).toBe(0);
    expect(replacementPort.listeners.size).toBe(1);

    if (kind === "File") expect(coordinator.selectFile(file)).toBe(true);
    else expect(coordinator.selectText(kind, value as string)).toBe(true);
    expect(await coordinator.requestTransfer()).toBe(true);
    const report = exportDiagnosticReport();
    expect(report).toContain("transfer_requested");
    expect(report).toContain("transfer_http_response");
    expect(report).not.toContain(sessionId);
    expect(report).not.toContain(actorId);
    expect(report).not.toContain(queuedTransferId);
    expect(report).not.toContain("replacement.bin");
    expect(report).not.toContain("replacement text");
    expect(report).not.toContain("https://example.test/replacement");
    expect(live).toMatchObject({ status: "Requested", negotiationEpoch: 2, readinessGeneration: 2 });
    live = { ...live!, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2,
      sessionRevision: live!.sessionRevision + 1 };
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(replacementPort.controls.some((message) => message.type === "start")).toBe(true));
    obsoleteListener?.({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId: queuedTransferId } });
    expect(replacementPort.frames).toHaveLength(0);
    replacementPort.emit({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId: queuedTransferId } });
    await vi.waitFor(() => expect(replacementPort.frames.length).toBeGreaterThan(0));
    expect(replacementPort.controls.map((message) => message.type)).toEqual(["start", "end"]);
    expect(replacementPort.frames.flatMap((frame) => [...frame])).toEqual(kind === "File" ? [7, 8, 9] : [...new TextEncoder().encode(value as string)]);
    expect(retiredPort.controls).toEqual([]);
    expect(retiredPort.frames).toEqual([]);
    coordinator.dispose();
    expect(replacementPort.listeners.size).toBe(0);
  });

  it("returns the exact identity from the queue admission POST and binds operation metadata", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const queued = { ...snapshot, transferId: queuedTransferId, metadata: { ...snapshot.metadata, declaredBytes: 3, fileName: "queued.bin" }, sessionRevision: 9 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ transfer: queued, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().sessionRevision).toBe(8));
    const binding: FileQueueBinding = { sessionId, participantId, generation: 1 };
    const selected = new File(["abc"], "queued.bin");
    const result = await coordinator.requestFileTransferWithIdentity(selected, binding);
    expect(result).toMatchObject({ kind: "admitted", sessionId, participantId, generation: 1, admissionSequence: 1,
      expectedSessionRevision: 8, transferId: queuedTransferId, transferRevision: 1 });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(post?.[1]?.body))).toMatchObject({ kind: "File", fileName: "queued.bin", declaredBytes: 3,
      admissionSequence: 1, expectedSessionRevision: 8 });
    expect(JSON.stringify(result)).not.toContain("private");
    coordinator.dispose();
  });

  it("keeps the queued File bound through admission and sends its bytes only after receiver acceptance", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const selected = new File([new Uint8Array([7, 8, 9])], "queued.bin", { type: "application/octet-stream" });
    const requested = { ...snapshot, transferId: queuedTransferId,
      metadata: { ...snapshot.metadata, declaredBytes: selected.size, fileName: selected.name, mimeHint: selected.type }, sessionRevision: 9 };
    const accepted = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    const transferring = { ...accepted, status: "Transferring", transferRevision: 3, sessionRevision: 11 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201))
      .mockResolvedValueOnce(response({ transfer: accepted, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 10 }))
      .mockResolvedValueOnce(response({ transfer: transferring, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 11, replayed: false }));
    vi.stubGlobal("fetch", fetchMock);
    let capability: TransferAuthorizationCapability | null = null;
    let receiveMessage: ((message: DataChannelTransportMessage) => void) | null = null;
    const controls: string[] = [];
    const frames: Uint8Array[] = [];
    const controlPermission = (message: TransferControlMessage): Parameters<TransferAuthorizationCapability["allows"]>[0] => {
      switch (message.type) {
        case "start": return "control:start";
        case "end": return "control:end";
        case "completion-ack": return "control:completion-ack";
        case "receiver-ready": return "control:receiver-ready";
        case "cancel": return "control:cancel";
        case "failure": return "control:failure";
      }
    };
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      onAuthorization: (value) => { capability = value; },
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (listener) => { receiveMessage = listener; return () => { receiveMessage = null; }; },
        sendControl: async (message) => {
          controls.push(message.type);
          const permitted = capability?.allows(controlPermission(message)) ?? false;
          if (permitted && message.type === "start") setTimeout(() => receiveMessage?.({ kind: "control",
            message: { v: 1, type: "receiver-ready", sessionId, transferId: queuedTransferId } }), 0);
          return permitted ? { sent: true as const } : { sent: false as const, failure: "unauthorized" as const };
        },
        sendFrame: async (frame) => {
          if (!(capability?.allows("binary") ?? false)) return { sent: false as const, failure: "unauthorized" as const };
          frames.push(frame.payload);
          return { sent: true as const };
        } }) });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));

    const binding: FileQueueBinding = { sessionId, participantId, generation: 1 };
    const admission = await coordinator.requestFileTransferWithIdentity(selected, binding);
    expect(admission).toMatchObject({ kind: "admitted", transferId: queuedTransferId });
    expect(coordinator.getSnapshot().selectedFile).toMatchObject({ name: selected.name, size: selected.size });
    expect(controls).toEqual([]);
    expect(frames).toEqual([]);

    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0));
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring");
    expect(controls[0]).toBe("start");
    expect(frames.flatMap((frame) => [...frame])).toEqual([7, 8, 9]);
    expect(coordinator.getSnapshot().localProgress).toMatchObject({ role: "sender", bytes: 3, totalBytes: 3 });
    coordinator.dispose();
  });

  it("does not bind a queued File to an unrelated transfer with identical metadata", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const unrelatedTransferId = "66666666-6666-4666-8666-666666666666";
    const selected = new File([new Uint8Array([4, 5, 6])], "duplicate.bin");
    const metadata = { ...snapshot.metadata, declaredBytes: selected.size, fileName: selected.name };
    const requested = { ...snapshot, transferId: queuedTransferId, metadata, sessionRevision: 9 };
    const unrelatedAccepted = { ...requested, transferId: unrelatedTransferId, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z",
      transferRevision: 2, sessionRevision: 10 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201))
      .mockResolvedValueOnce(response({ transfer: unrelatedAccepted, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 10 }));
    vi.stubGlobal("fetch", fetchMock);
    const sendControl = vi.fn(async () => ({ sent: true as const }));
    const sendFrame = vi.fn(async () => ({ sent: true as const }));
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined, sendControl, sendFrame }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const result = await coordinator.requestFileTransferWithIdentity(selected, { sessionId, participantId, generation: 1 });
    expect(result).toMatchObject({ kind: "admitted", transferId: queuedTransferId });
    await coordinator.reconcileCurrent();
    await Promise.resolve();
    expect(coordinator.getSnapshot().snapshot?.transferId).toBe(unrelatedTransferId);
    expect(sendControl).not.toHaveBeenCalled();
    expect(sendFrame).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("does not restore a queued File binding after its session generation becomes stale", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const selected = new File([new Uint8Array([1])], "stale.bin");
    const requested = { ...snapshot, transferId: queuedTransferId,
      metadata: { ...snapshot.metadata, declaredBytes: selected.size, fileName: selected.name }, sessionRevision: 9 };
    let generation = 1;
    let resolvePost!: (value: Response) => void;
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { resolvePost = resolve; }))
      .mockResolvedValueOnce(response(reconciliation()));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const pending = coordinator.requestFileTransferWithIdentity(selected, { sessionId, participantId, generation: 1 });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    generation = 2;
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().generation).toBe(2));
    resolvePost(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201));
    expect(await pending).toEqual({ kind: "stale" });
    expect(coordinator.getSnapshot()).toMatchObject({ generation: 2, selectedFile: null, snapshot: null });
    coordinator.dispose();
  });

  it.each(["definitive non-admission", "ambiguous admission"] as const)("does not bind or transmit a File after %s", async (outcome) => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const unrelatedTransferId = "66666666-6666-4666-8666-666666666666";
    const selected = new File([new Uint8Array([2, 4])], "unresolved.bin");
    const unrelatedAccepted = { ...snapshot, transferId: unrelatedTransferId, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z",
      metadata: { ...snapshot.metadata, declaredBytes: selected.size, fileName: selected.name }, transferRevision: 2, sessionRevision: 10 };
    let currentRead = 0;
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      if (init?.method === "POST") return outcome === "ambiguous admission"
        ? Promise.reject(new Error("synthetic connection interruption"))
        : Promise.resolve(response({ code: "transfer_busy" }, 409));
      currentRead += 1;
      return Promise.resolve(response(currentRead < 3 ? reconciliation() : reconciliation(unrelatedAccepted)));
    });
    vi.stubGlobal("fetch", fetchMock);
    const sendControl = vi.fn(async () => ({ sent: true as const }));
    const sendFrame = vi.fn(async () => ({ sent: true as const }));
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined, sendControl, sendFrame }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const result = await coordinator.requestFileTransferWithIdentity(selected, { sessionId, participantId, generation: 1 });
    expect(result.kind).toBe(outcome === "ambiguous admission" ? "uncertain" : "not-admitted");
    await coordinator.reconcileCurrent();
    await Promise.resolve();
    expect(coordinator.getSnapshot().snapshot?.transferId).toBe(unrelatedTransferId);
    expect(sendControl).not.toHaveBeenCalled();
    expect(sendFrame).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it.each([
    { name: "receiver rejection reaches the sender", participant: participantId, role: "Creator" as const, reasonCode: "receiver_rejected" },
    { name: "sender cancellation reaches the receiver", participant: otherId, role: "Joiner" as const, reasonCode: "participant_cancelled" },
    { name: "receiver cancellation reaches the sender", participant: participantId, role: "Creator" as const, reasonCode: "participant_cancelled" },
  ])("$name through validated SignalR notification reconciliation", async ({ participant, role, reasonCode }) => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: participant, credential: "private" });
    const incoming = { ...snapshot, status: "Requested", sessionRevision: 9 };
    const terminal = { ...incoming, status: reasonCode === "receiver_rejected" ? "Rejected" : "Cancelled",
      terminalReason: reasonCode, transferRevision: 2, sessionRevision: 10 };
    const nextTransferId = "55555555-5555-4555-8555-555555555555";
    const nextTransfer = { ...snapshot, transferId: nextTransferId, senderParticipantId: participant,
      metadata: { ...snapshot.metadata, fileName: "next.bin" }, sessionRevision: 11 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation(incoming)))
      .mockResolvedValueOnce(response({ transfer: terminal, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 10 }))
      .mockResolvedValueOnce(response({ transfer: nextTransfer, nextAdmissionSequence: 3, nextOperationSequence: 1, sessionRevision: 11, replayed: false }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: { ...status, participantId: participant, role }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn() });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));

    const notification = parseSessionTransferNotification("TransferStateChanged", {
      sessionId, transferId, sessionRevision: 10, transferRevision: 2, state: terminal.status,
      reasonCode, receiverReportedSuccess: false, senderReportedSuccess: false,
      reconciliationRequired: false, coalescedTransitionCount: 0,
    }, sessionId);
    expect(notification).not.toBeNull();
    if (!notification || notification.event !== "TransferStateChanged") throw new Error("Expected a validated terminal notification.");
    coordinator.onNotification(notification.sessionRevision, notification.transferId);
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe(terminal.status));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const countAfterTerminal = fetchMock.mock.calls.length;
    coordinator.onNotification(notification.sessionRevision, notification.transferId);
    coordinator.onNotification(notification.sessionRevision - 1, notification.transferId);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(countAfterTerminal);
    expect(coordinator.getSnapshot().snapshot?.terminalReason).toBe(reasonCode);
    expect(coordinator.getSnapshot().operationSequence).toBe(2);
    coordinator.selectFile(new File([], "next.bin"));
    expect(await coordinator.requestTransfer()).toBe(true);
    expect(coordinator.getSnapshot().snapshot?.transferId).toBe(nextTransferId);
    coordinator.dispose();
  });

  it("schedules a current-state read when a terminal notification arrives during reconciliation", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    let releaseStaleRead!: (value: Response) => void;
    const staleRead = new Promise<Response>((resolve) => { releaseStaleRead = resolve; });
    const active = { ...snapshot, status: "Accepted", sessionRevision: 9 };
    const terminal = { ...active, status: "Cancelled", terminalReason: "participant_cancelled", transferRevision: 2, sessionRevision: 10 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: active, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockReturnValueOnce(staleRead)
      .mockResolvedValueOnce(response({ transfer: terminal, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 10 }));
    vi.stubGlobal("fetch", fetchMock);
    const onAuthorization = vi.fn();
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(), onAuthorization });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Accepted"));
    const capability = onAuthorization.mock.calls.at(-1)?.[0];
    expect(capability?.isValid()).toBe(true);
    coordinator.selectFile(new File([], "active.bin"));
    const inFlight = coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const notification = parseSessionTransferNotification("TransferStateChanged", {
      sessionId, transferId, sessionRevision: 10, transferRevision: 2, state: "Cancelled", reasonCode: "participant_cancelled",
      receiverReportedSuccess: false, senderReportedSuccess: false, reconciliationRequired: false, coalescedTransitionCount: 0,
    }, sessionId);
    expect(notification?.event).toBe("TransferStateChanged");
    if (!notification || notification.event !== "TransferStateChanged") throw new Error("Expected a validated terminal notification.");
    coordinator.onNotification(notification.sessionRevision, notification.transferId);
    releaseStaleRead(response({ transfer: active, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9 }));
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Cancelled"));
    await inFlight;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(coordinator.getSnapshot().selectedFile).toBeNull();
    expect(capability?.isValid()).toBe(false);
    expect(onAuthorization).toHaveBeenLastCalledWith(null);
    coordinator.dispose();
  });

  it("coalesces duplicate and stale notification revisions without additional current-transfer reads", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ ...reconciliation(), sessionRevision: 9 }));
    vi.stubGlobal("fetch", fetchMock);
    const sessionRevisionRead = vi.fn();
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: sessionRevisionRead });
    coordinator.bind(); await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(coordinator.getSnapshot().sessionRevision).toBe(8));

    coordinator.onNotification(9, transferId, false);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(coordinator.getSnapshot().sessionRevision).toBe(9));
    coordinator.onNotification(9, transferId, false);
    coordinator.onNotification(8, transferId, false);
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sessionRevisionRead).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("allows one notification follow-up after a failed read without creating a retry loop", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const unavailable = async () => response({ code: "service_unavailable" }, 503);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response(reconciliation()))
      .mockImplementation(unavailable);
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(coordinator.getSnapshot().sessionRevision).toBe(8));
    coordinator.onNotification(9, transferId, false);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await Promise.resolve(); await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(coordinator.getSnapshot().error).toBe("Transfer service is temporarily unavailable.");
    coordinator.dispose();
  });

  it.each(["stale_admission_sequence", "stale_transfer_revision"] as const)("clears obsolete %s guidance after authoritative cursor reconciliation without retrying admission", async (code) => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const created = { ...snapshot, status: "Requested", sessionRevision: 10 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: null, nextAdmissionSequence: 1, nextOperationSequence: null, sessionRevision: 8 }))
      .mockResolvedValueOnce(response({ code }, 409))
      .mockResolvedValueOnce(response({ transfer: null, nextAdmissionSequence: 2, nextOperationSequence: null, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: created, nextAdmissionSequence: 3, nextOperationSequence: 1, sessionRevision: 10, replayed: false }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectFile(new File([], "retry.bin"));
    expect(await coordinator.requestTransfer()).toBe(false);
    expect(coordinator.getSnapshot()).toMatchObject({ admissionSequence: 2, sessionRevision: 9, error: null });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(await coordinator.requestTransfer()).toBe(true);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
    coordinator.dispose();
  });

  it("keeps transfer_busy distinct after a current active transfer is reconciled", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const active = { ...snapshot, status: "Requested", sessionRevision: 9 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ code: "transfer_busy" }, 409))
      .mockResolvedValueOnce(response({ transfer: active, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9 }));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectFile(new File([], "busy.bin"));
    expect(await coordinator.requestTransfer()).toBe(false);
    expect(coordinator.getSnapshot().error).toBe("Another transfer is currently active.");
    coordinator.dispose();
  });

  it("keeps admission to three required transfer REST calls without session-status feedback reads", async () => {
    let binding: { generation: number; session: typeof status; peerGeneration: number | null; controlPlaneReady: boolean; localTransportReady: boolean } | null = { generation: 4, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: false };
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(reconciliation())); vi.stubGlobal("fetch", fetchMock);
    const sessionRevisionRead = vi.fn();
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb), getSession: () => binding,
      onSessionRevision: sessionRevisionRead });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const file = new File([], "empty.bin", { type: "application/octet-stream" });
    coordinator.selectFile(file);
    expect(await coordinator.requestTransfer()).toBe(false);
    binding = { ...binding, peerGeneration: null, controlPlaneReady: true, localTransportReady: true };
    coordinator.bind(); await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fetchMock.mockResolvedValueOnce(response({ transfer: snapshot, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201));
    expect(await coordinator.requestTransfer()).toBe(true);
    expect(coordinator.getSnapshot()).toMatchObject({ snapshot: { transferId }, admissionSequence: 2, selectedFile: { name: "empty.bin" } });
    expect(coordinator.getSnapshot()).not.toHaveProperty("credential");
    expect(coordinator.getSnapshot().selectedFile).not.toHaveProperty("file");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sessionRevisionRead).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("uses authoritative receiver identity for consent and gives notifications no direct authority", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const incoming = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(reconciliation(incoming))); vi.stubGlobal("fetch", fetchMock);
    const onAuthorization = vi.fn();
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), onAuthorization, completedFiles: completed });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.transferId).toBe(transferId));
    expect(onAuthorization).toHaveBeenCalledOnce();
    const pendingCapability = onAuthorization.mock.calls.at(-1)?.[0] as TransferAuthorizationCapability;
    expect(pendingCapability.allows("control:cancel")).toBe(true);
    expect(pendingCapability.allows("binary")).toBe(false);
    fetchMock.mockResolvedValueOnce(response({ transfer: { ...incoming, status: "Accepted", sessionRevision: 10 }, nextAdmissionSequence: 1, nextOperationSequence: 2, sessionRevision: 10, replayed: false }));
    expect(await coordinator.accept()).toBe(true);
    const acceptedBody = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body)) as Record<string, unknown>;
    expect(acceptedBody).toMatchObject({ decision: "Accept", expectedNegotiationEpoch: 1, expectedReadinessGeneration: 1 });
    expect(completed.getSnapshot().reservedCount).toBe(1);
    const capability = onAuthorization.mock.calls.at(-1)?.[0];
    expect(capability).toMatchObject({ transferId, participantId: otherId, role: "receiver" });
    expect(capability?.isValid()).toBe(true);
    fetchMock.mockResolvedValueOnce(response({ transfer: { ...incoming, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", sessionRevision: 10 }, nextAdmissionSequence: 1, nextOperationSequence: 2, sessionRevision: 10 }))
      .mockResolvedValueOnce(response({ transfer: { ...incoming, status: "Cancelled", sessionRevision: 11 }, nextAdmissionSequence: 1, nextOperationSequence: 3, sessionRevision: 11, replayed: false }));
    expect(await coordinator.cancel()).toBe(true);
    expect(completed.getSnapshot().reservedCount).toBe(0);
    expect(capability?.isValid()).toBe(false);
    expect(onAuthorization).toHaveBeenLastCalledWith(null);
    coordinator.dispose(); completed.dispose();
  });

  it("requires current authoritative Ready state and live control-plane readiness before outgoing admission", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(reconciliation())); vi.stubGlobal("fetch", fetchMock);
    let controlPlaneReady = false;
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: 9, controlPlaneReady, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectFile(new File([], "guarded.bin"));
    expect(await coordinator.requestTransfer()).toBe(false);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);

    controlPlaneReady = true;
    const unavailable = { ...status, transport: { ...status.transport!, status: "Unavailable" as const, readinessGeneration: "2", participantReady: false } };
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: unavailable, peerGeneration: 9, controlPlaneReady, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind();
    expect(await coordinator.requestTransfer()).toBe(false);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    coordinator.dispose();
  });

  it("revokes old transfer authorization across interruption and does not resume an old transport binding", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const accepted = { ...snapshot, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z" };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation(accepted)))
      .mockResolvedValueOnce(response(reconciliation(accepted)));
    vi.stubGlobal("fetch", fetchMock);
    let session = status;
    const notifications: Array<TransferAuthorizationCapability | null> = [];
    const sendControl = vi.fn(async () => ({ sent: true as const }));
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session, peerGeneration: 4, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), onAuthorization: (value) => notifications.push(value),
      getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined, sendControl, sendFrame: async () => ({ sent: true as const }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(notifications.at(-1)?.isValid()).toBe(true));
    const oldAuthorization = notifications.at(-1);
    coordinator.interruptTransport();
    expect(oldAuthorization?.isValid()).toBe(false);
    expect(notifications.at(-1)).toBeNull();
    expect(coordinator.getSnapshot().localTransportReady).toBe(false);

    session = { ...status, revision: 9, transport: { status: "Ready", negotiationEpoch: "2", readinessGeneration: "2", participantReady: true } };
    coordinator.bind(); await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Accepted");
    expect(notifications.at(-1)).toBeNull();
    expect(sendControl).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it("continues an active DataChannel transfer through SignalR-only interruption while REST and Ready transport remain available", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const file = new File([new Uint8Array([7, 8, 9])], "signalr-only.bin", { type: "application/octet-stream" });
    const requested = { ...snapshot, transferId: queuedTransferId,
      metadata: { ...snapshot.metadata, declaredBytes: file.size, fileName: file.name, mimeHint: file.type }, sessionRevision: 9 };
    type MutableTransfer = Omit<typeof requested, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer | null = null;
    let operationSequence = 1;
    let controlPlaneReady = true;
    const receiver = { current: null as ((message: DataChannelTransportMessage) => void) | null };
    let coordinator: TransferCoordinator | null = null;
    const frames: Uint8Array[] = [];
    const controls: TransferControlMessage[] = [];
    let statusReads = 0;
    let readsAtSignalRLoss = 0;
    let releaseFrame!: () => void;
    const frameGate = new Promise<void>((resolve) => { releaseFrame = resolve; });
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") {
        statusReads += 1;
        return response({ transfer: live, nextAdmissionSequence: live ? 2 : 1,
          nextOperationSequence: operationSequence, sessionRevision: live?.sessionRevision ?? 8 });
      }
      if (path.endsWith("/transfers")) {
        live = requested;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: 9, replayed: false }, 201);
      }
      if (path.endsWith("/start")) {
        live = { ...live!, status: "Transferring", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 3, sessionRevision: 11 };
        operationSequence += 1;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: 11, replayed: false });
      }
      throw new Error(`unexpected endpoint: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: 4, controlPlaneReady, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (listener) => { receiver.current = listener; return () => { receiver.current = null; }; },
        sendControl: async (message) => {
          controls.push(message);
          return { sent: true };
        },
        sendFrame: async (frame) => {
          frames.push(frame.payload);
          if (frames.length === 1) {
            controlPlaneReady = false;
            readsAtSignalRLoss = statusReads;
            coordinator?.bind();
            await frameGate;
          }
          return { sent: true };
        } }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator!.getSnapshot().admissionSequence).toBe(1));
    const admitted = await coordinator.requestFileTransferWithIdentity(file, { sessionId, participantId, generation: 1 });
    expect(admitted).toMatchObject({ kind: "admitted", transferId: queuedTransferId });
    live = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(controls.some((message) => message.type === "start")).toBe(true));
    receiver.current?.({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId: queuedTransferId } });
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(controlPlaneReady).toBe(false);
    expect(status.transport).toMatchObject({ status: "Ready", negotiationEpoch: "1", readinessGeneration: "1" });
    releaseFrame();
    await vi.waitFor(() => expect(controls.some((message) => message.type === "end")).toBe(true));
    await vi.waitFor(() => expect(statusReads).toBeGreaterThan(readsAtSignalRLoss));
    expect(coordinator.getSnapshot().snapshot).toMatchObject({ status: "Transferring", receivedBytes: 0,
      negotiationEpoch: "1", readinessGeneration: "1" });
    expect(frames.flatMap((frame) => [...frame])).toEqual([7, 8, 9]);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/start"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? "GET") === "GET").length).toBeGreaterThan(1);
    coordinator.dispose();
  });

  it.each([
    { participant: participantId, role: "Creator" as const },
    { participant: otherId, role: "Joiner" as const },
  ])("sends one exact best-effort peer cancellation control for the authorized $role", async ({ participant, role }) => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: participant, credential: "private" });
    const requested = { ...snapshot, status: "Requested", sessionRevision: 9 };
    const cancelled = { ...requested, status: "Cancelled", terminalReason: "participant_cancelled", transferRevision: 2, sessionRevision: 10 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: cancelled, nextAdmissionSequence: 1, nextOperationSequence: 2, sessionRevision: 10, replayed: false }));
    vi.stubGlobal("fetch", fetchMock);
    const sendControl = vi.fn(async () => ({ sent: true as const }));
    const capabilityRef: { current: TransferAuthorizationCapability | null } = { current: null };
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 7, session: { ...status, participantId: participant, role }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), onAuthorization: (value) => { capabilityRef.current = value; }, getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined,
        sendControl, sendFrame: async () => ({ sent: true as const }) }) });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));

    const first = coordinator.cancel();
    const duplicate = coordinator.cancel();
    expect(duplicate).toBe(first);
    expect(capabilityRef.current?.isValid()).toBe(true);
    expect(capabilityRef.current?.allows("control:cancel")).toBe(true);
    expect(capabilityRef.current?.allows("binary")).toBe(false);
    expect(await first).toBe(true);
    expect(sendControl).toHaveBeenCalledOnce();
    expect(sendControl).toHaveBeenCalledWith({ v: 1, type: "cancel", sessionId, transferId, reason: "user" }, expect.any(AbortSignal));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Cancelled");
    coordinator.dispose();
  });

  it("does not wait for a blocked cancellation control before submitting REST cancellation", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const requested = { ...snapshot, status: "Requested", sessionRevision: 9 };
    const cancelled = { ...requested, status: "Cancelled", terminalReason: "participant_cancelled", transferRevision: 2, sessionRevision: 10 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: cancelled, nextAdmissionSequence: 1, nextOperationSequence: 2, sessionRevision: 10, replayed: false }));
    vi.stubGlobal("fetch", fetchMock);
    const blockedControl = new Promise<{ sent: false; failure: "deadline_exceeded" }>(() => undefined);
    const sendControl = vi.fn(() => blockedControl);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined, sendControl, sendFrame: async () => ({ sent: true as const }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(await coordinator.cancel()).toBe(true);
    expect(sendControl).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    coordinator.dispose();
  });

  it("stops receiver work only for a matching peer cancellation and waits for authoritative REST state", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const requested = { ...snapshot, receiverParticipantId: otherId, senderParticipantId: participantId, status: "Accepted", sessionRevision: 9 };
    const cancelled = { ...requested, status: "Cancelled", terminalReason: "participant_cancelled", transferRevision: 2, sessionRevision: 10 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: cancelled, nextAdmissionSequence: 1, nextOperationSequence: 2, sessionRevision: 10 }));
    vi.stubGlobal("fetch", fetchMock);
    const receiverRef: { current: ((message: DataChannelTransportMessage) => void) | null } = { current: null };
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 5, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), getDataChannel: () => ({ limit: 16_440, subscribe: (listener) => { receiverRef.current = listener; return () => { receiverRef.current = null; }; },
        sendControl: async () => ({ sent: true as const }), sendFrame: async () => ({ sent: true as const }) }) });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Accepted"));
    const authorization = coordinator.getSnapshot();
    expect(authorization.snapshot?.transferId).toBe(transferId);

    receiverRef.current?.({ kind: "control", message: { v: 1, type: "cancel", sessionId, transferId: otherId, reason: "user" } });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Accepted");

    receiverRef.current?.({ kind: "control", message: { v: 1, type: "cancel", sessionId, transferId, reason: "user" } });
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Cancelled"));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(coordinator.getSnapshot().error).toBeNull();
    coordinator.dispose();
  });

  it("settles pending cancellation safely when its session generation is replaced", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    let binding: { generation: number; session: typeof status; peerGeneration: number | null; controlPlaneReady: boolean; localTransportReady: boolean } = { generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true };
    let rejectRead!: (error: Error) => void;
    const pendingRead = new Promise<Response>((_resolve, reject) => { rejectRead = reject; });
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      if (url.endsWith("/current")) return Promise.resolve(response(reconciliation({ ...snapshot, status: "Requested", sessionRevision: 9 })));
      if (url.endsWith(`/transfers/${transferId}`)) {
        init?.signal?.addEventListener("abort", () => rejectRead(new DOMException("", "AbortError")), { once: true });
        return pendingRead;
      }
      return Promise.resolve(response(reconciliation()));
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb), getSession: () => binding, onSessionRevision: vi.fn() });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    const cancellation = coordinator.cancel();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    const replacementSessionId = "55555555-5555-4555-8555-555555555555";
    binding = { generation: 2, session: { ...status, sessionId: replacementSessionId }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true };
    coordinator.bind();
    await expect(cancellation).resolves.toBe(false);
    expect(coordinator.getSnapshot().sessionId).toBe(replacementSessionId);
    expect(coordinator.getSnapshot().mutation).toBe("none");
    coordinator.dispose();
  });

  it("aborts an in-flight start mutation, serializes cancellation, and never sends chunks afterward", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const metadata = { ...snapshot.metadata, declaredBytes: 1, fileName: "one.bin" };
    const accepted = { ...snapshot, metadata, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    const cancelled = { ...accepted, status: "Cancelled", terminalReason: "participant_cancelled", transferRevision: 3, sessionRevision: 11 };
    const startSignalRef: { current: AbortSignal | null } = { current: null };
    const requested = { ...snapshot, metadata, status: "Requested", sessionRevision: 9 };
    let currentReads = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = String(input);
      if (init?.method === "POST" && url.endsWith("/transfers"))
        return Promise.resolve(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201));
      if (init?.method === "POST" && url.endsWith("/start")) {
        startSignalRef.current = init.signal ?? null;
        return new Promise<Response>((_resolve, reject) => {
          if (init.signal?.aborted) reject(new DOMException("", "AbortError"));
          else init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError")), { once: true });
        });
      }
      if (init?.method === "POST" && url.endsWith("/cancel"))
        return Promise.resolve(response({ transfer: cancelled, nextAdmissionSequence: 1, nextOperationSequence: 2, sessionRevision: 11, replayed: false }));
      if (init?.method === "GET" && url.endsWith(`/transfers/${transferId}`))
        return Promise.resolve(response({ transfer: accepted, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 10 }));
      if (init?.method === "GET" && url.endsWith("/current")) {
        currentReads += 1;
        return Promise.resolve(response(currentReads === 1 ? reconciliation() : { transfer: accepted, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 10 }));
      }
      return Promise.resolve(response({ transfer: accepted, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 10 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const sendControl = vi.fn(async () => ({ sent: true as const }));
    const sendFrame = vi.fn(async () => ({ sent: true as const }));
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 3, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined, sendControl, sendFrame }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectFile(new File([new Uint8Array([1])], "one.bin"));
    expect(await coordinator.requestTransfer()).toBe(true);
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(startSignalRef.current).not.toBeNull());

    const first = coordinator.cancel();
    const duplicate = coordinator.cancel();
    expect(duplicate).toBe(first);
    expect(startSignalRef.current?.aborted).toBe(true);
    expect(await first).toBe(true);
    expect(sendControl).toHaveBeenCalledWith({ v: 1, type: "cancel", sessionId, transferId, reason: "user" }, expect.any(AbortSignal));
    expect(sendFrame).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([input, init]) => init?.method === "POST" && String(input).endsWith("/cancel"))).toHaveLength(1);
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Cancelled");
    coordinator.dispose();
  });

  it("retains only the bound capability through Accepted, Transferring and Verifying with role-specific actions", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const accepted = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId, status: "Accepted", sessionRevision: 9 };
    const transferring = { ...accepted, status: "Transferring", sessionRevision: 10 };
    const verifying = { ...transferring, status: "Verifying", sessionRevision: 11 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: accepted, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: transferring, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 10 }))
      .mockResolvedValueOnce(response({ transfer: verifying, nextAdmissionSequence: 1, nextOperationSequence: 1, sessionRevision: 11 }));
    vi.stubGlobal("fetch", fetchMock);
    const issued: TransferAuthorizationCapability[] = [];
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(), onAuthorization: (value) => { if (value) issued.push(value); } });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Accepted"));
    expect(issued.at(-1)?.allows("control:start")).toBe(false);
    await coordinator.reconcileCurrent(); expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring");
    const sender = issued.at(-1); expect(sender?.isValid()).toBe(true); expect(sender?.allows("binary")).toBe(true); expect(sender?.allows("control:end")).toBe(true);
    expect(sender?.allows("control:completion-ack")).toBe(false);
    await coordinator.reconcileCurrent(); expect(coordinator.getSnapshot().snapshot?.status).toBe("Verifying");
    const verifyingSender = issued.at(-1); expect(verifyingSender?.isValid()).toBe(true); expect(verifyingSender?.allows("binary")).toBe(false);
    expect(verifyingSender?.allows("control:completion-ack")).toBe(false); coordinator.dispose();
  });

  it("reconciles stale final progress before verification, acknowledgement, and bilateral completion", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner(); const initial = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId,
      metadata: { ...snapshot.metadata, declaredBytes: 3, fileName: "abc.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof initial, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer = initial; let op = 1; let received = 0; let reads = 0; let current: ((message: DataChannelTransportMessage) => void) | null = null;
    const coordinatorRef: { current: TransferCoordinator | null } = { current: null };
    const sentControls: TransferControlMessage[] = [];
    const reply = (transfer: MutableTransfer, next: number, revision: number, code = 200) => response({ transfer, nextAdmissionSequence: 2, nextOperationSequence: next, sessionRevision: revision, replayed: false }, code);
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const path = String(_input);
      if (init?.method === "GET") {
        reads += 1;
        const transfer = reads === 1 ? initial : live;
        return response({ transfer, nextAdmissionSequence: 2, nextOperationSequence: reads === 1 ? 1 : op, sessionRevision: transfer.sessionRevision });
      }
      const body = JSON.parse(String(init?.body)) as { decision?: string; receivedBytes?: number };
      if (path.endsWith("/decision")) { live = { ...initial, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", sessionRevision: 10 }; op = 2; return reply(live, op, 10); }
      if (path.endsWith("/progress")) {
        received = body.receivedBytes ?? received; live = { ...live, status: "Transferring", receivedBytes: received, sessionRevision: live.sessionRevision + 1 }; op += 1;
        coordinatorRef.current?.onNotification(live.sessionRevision, live.transferId);
        const stale = { ...live, sessionRevision: live.sessionRevision - 1 };
        return response({ transfer: stale, nextAdmissionSequence: 2, nextOperationSequence: op, sessionRevision: stale.sessionRevision, replayed: false });
      }
      if (path.endsWith("/verifying")) { live = { ...live, status: "Verifying", receivedBytes: body.receivedBytes ?? received, sessionRevision: live.sessionRevision + 1 }; return reply(live, ++op, live.sessionRevision); }
      if (path.endsWith("/outcome")) { live = { ...live, receiverReportedSuccess: true, sessionRevision: live.sessionRevision + 1 }; return reply(live, ++op, live.sessionRevision); }
      throw new Error("unexpected endpoint");
    }); vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinatorRef.current = coordinator; coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 3, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed, getDataChannel: () => ({ limit: 16_440, subscribe: (listener) => { current = listener; return () => { current = null; }; },
        sendControl: async (message) => { sentControls.push(message); return { sent: true }; }, sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested")); expect(await coordinator.accept()).toBe(true);
    const deliver = (data: string | ArrayBuffer) => { const decoded = decodeDataChannelMessage(data, { sessionId }, 16_440); expect(decoded.valid).toBe(true); if (decoded.valid) current?.(decoded.message); };
    live = { ...live, status: "Transferring", sessionRevision: 11 };
    deliver(JSON.stringify({ v: 1, type: "start", sessionId, transferId, kind: "file", expectedBytes: 3, chunkPayloadSize: 2 }));
    await vi.waitFor(() => expect(sentControls.some((message) => message.type === "receiver-ready")).toBe(true));
    const first = (await import("../protocol/binaryFrameCodec")).encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([1, 2]) })!;
    const last = (await import("../protocol/binaryFrameCodec")).encodeBinaryChunkFrame({ sessionId, transferId, sequence: 1, offset: 2n, payload: new Uint8Array([3]) })!;
    deliver(copyBuffer(first)); deliver(copyBuffer(last)); deliver(JSON.stringify({ v: 1, type: "end", sessionId, transferId, chunkCount: 2, totalBytes: 3 }));
    await vi.waitFor(() => expect(sentControls.some((message) => message.type === "completion-ack")).toBe(true));
    await vi.waitFor(() => expect(live.status).toBe("Verifying"));
    await vi.waitFor(() => expect(live.receiverReportedSuccess).toBe(true));
    expect(coordinator.getSnapshot().localProgress).toMatchObject({ role: "receiver", bytes: 3, totalBytes: 3, phase: "finalizing" });
    expect(completed.getSnapshot().items[0]?.backendStatus).toBe("Pending");
    live = { ...live, status: "Completed", receiverReportedSuccess: true, senderReportedSuccess: true, sessionRevision: live.sessionRevision + 1 };
    coordinator.onNotification(live.sessionRevision, live.transferId);
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed"));
    expect(completed.getSnapshot().items[0]).toMatchObject({ fileName: "abc.bin", size: 3, backendStatus: "Completed" });
    const paths = fetchMock.mock.calls.map(([url]) => String(url).split("/").at(-1));
    expect(paths.slice(0, 2)).toEqual(["current", "decision"]);
    const progressBytes = fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/progress"))
      .map(([, init]) => (JSON.parse(String(init?.body)) as { receivedBytes: number }).receivedBytes);
    expect(progressBytes).toEqual([3]);
    expect(progressBytes.at(-1)).toBe(3); expect(progressBytes.every((value, index) => index === 0 || value > (progressBytes[index - 1] ?? 0))).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/verifying"))).toHaveLength(1);
    expect(sentControls.filter((message) => message.type === "completion-ack")).toHaveLength(1);
    expect(completed.getSnapshot().items[0]?.backendStatus).toBe("Completed");
    coordinator.dispose();
    expect(completed.getSnapshot().items).toHaveLength(1);
    expect(completed.getSnapshot().items[0]?.backendStatus).toBe("Completed");
    completed.dispose();
  });

  it("rejects invalid completion acknowledgements and prevents duplicate completion outcomes", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const requested = { ...snapshot, transferId: queuedTransferId,
      metadata: { ...snapshot.metadata, declaredBytes: 3, fileName: "ack.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof requested, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer | null = null;
    let operation = 1;
    const listener: { current: ((message: DataChannelTransportMessage) => void) | null } = { current: null };
    const sentControls: TransferControlMessage[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: live ? 2 : 1,
        nextOperationSequence: live?.status === "Accepted" ? 2 : live?.status === "Verifying" ? 3 : operation,
        sessionRevision: live?.sessionRevision ?? 8 });
      if (init?.method === "POST" && path.endsWith("/transfers")) {
        live = requested;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201);
      }
      if (init?.method === "POST" && path.endsWith("/start")) {
        live = { ...live!, status: "Transferring", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 3, sessionRevision: 11 };
        operation = 3;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operation, sessionRevision: 11, replayed: false });
      }
      if (init?.method === "POST" && path.endsWith("/outcome")) {
        const body = JSON.parse(String(init.body)) as { outcome: string; acknowledgementConfirmed: boolean };
        expect(body).toMatchObject({ outcome: "Succeeded", acknowledgementConfirmed: true });
        live = { ...live!, status: "Completed", senderReportedSuccess: true, receiverReportedSuccess: true,
          transferRevision: live!.transferRevision + 1, sessionRevision: live!.sessionRevision + 1 };
        operation += 1;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operation, sessionRevision: live.sessionRevision, replayed: false });
      }
      throw new Error(`unexpected endpoint: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (next) => { listener.current = next; return () => { if (listener.current === next) listener.current = null; }; },
        sendControl: async (message) => { sentControls.push(message); return { sent: true }; },
        sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const admitted = await coordinator.requestFileTransferWithIdentity(new File([new Uint8Array([1, 2, 3])], "ack.bin"),
      { sessionId, participantId, generation: 1 });
    expect(admitted).toMatchObject({ kind: "admitted", transferId: queuedTransferId });
    const deliverAck = (id: string, chunkCount: number, totalBytes: number) => listener.current?.({ kind: "control", message: {
      v: 1, type: "completion-ack", sessionId, transferId: id, chunkCount, totalBytes,
    } });
    deliverAck(queuedTransferId, 1, 3);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(0);
    live = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(sentControls.some((message) => message.type === "start")).toBe(true));
    listener.current?.({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId: queuedTransferId } });
    await vi.waitFor(() => expect(sentControls.some((message) => message.type === "end")).toBe(true));
    deliverAck(queuedTransferId, 1, 2);
    deliverAck(queuedTransferId, 2, 3);
    deliverAck("66666666-6666-4666-8666-666666666666", 1, 3);
    await Promise.resolve();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(0);
    live = { ...live!, status: "Verifying", transferRevision: 4, sessionRevision: 12 };
    await coordinator.reconcileCurrent();
    deliverAck(queuedTransferId, 1, 3);
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed"));
    deliverAck(queuedTransferId, 1, 3);
    await Promise.resolve();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(1);
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed");
    coordinator.dispose();
  });

  it("reconciles committed completion after outcome response loss while cancellation races", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const requested = { ...snapshot, transferId: queuedTransferId,
      metadata: { ...snapshot.metadata, declaredBytes: 3, fileName: "ack.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof requested, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer | null = null;
    let operation = 1;
    let outcomeStartedResolve!: () => void;
    let loseOutcomeResponse!: () => void;
    const outcomeStarted = new Promise<void>((resolve) => { outcomeStartedResolve = resolve; });
    const listener: { current: ((message: DataChannelTransportMessage) => void) | null } = { current: null };
    const sentControls: TransferControlMessage[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: live ? 2 : 1,
        nextOperationSequence: live?.status === "Accepted" ? 2 : live?.status === "Verifying" ? 3 : operation,
        sessionRevision: live?.sessionRevision ?? 8 });
      if (init?.method === "POST" && path.endsWith("/transfers")) {
        live = requested;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201);
      }
      if (init?.method === "POST" && path.endsWith("/start")) {
        live = { ...live!, status: "Transferring", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 3, sessionRevision: 11 };
        operation = 3;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operation, sessionRevision: 11, replayed: false });
      }
      if (init?.method === "POST" && path.endsWith("/outcome")) {
        const body = JSON.parse(String(init.body)) as { outcome: string; acknowledgementConfirmed: boolean };
        expect(body).toMatchObject({ outcome: "Succeeded", acknowledgementConfirmed: true });
        live = { ...live!, status: "Completed", senderReportedSuccess: true, receiverReportedSuccess: true,
          transferRevision: live!.transferRevision + 1, sessionRevision: live!.sessionRevision + 1 };
        operation += 1;
        outcomeStartedResolve();
        return new Promise<Response>((_resolve, reject) => { loseOutcomeResponse = () => reject(new TypeError("simulated response loss")); });
      }
      throw new Error(`unexpected endpoint: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (next) => { listener.current = next; return () => { if (listener.current === next) listener.current = null; }; },
        sendControl: async (message) => { sentControls.push(message); return { sent: true }; },
        sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const admitted = await coordinator.requestFileTransferWithIdentity(new File([new Uint8Array([1, 2, 3])], "ack.bin"),
      { sessionId, participantId, generation: 1 });
    expect(admitted).toMatchObject({ kind: "admitted", transferId: queuedTransferId });
    const deliverAck = (id: string, chunkCount: number, totalBytes: number) => listener.current?.({ kind: "control", message: {
      v: 1, type: "completion-ack", sessionId, transferId: id, chunkCount, totalBytes,
    } });

    // A matching acknowledgement before transfer readiness has no completion authority.
    deliverAck(queuedTransferId, 1, 3);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(0);
    live = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(sentControls.some((message) => message.type === "start"), JSON.stringify(coordinator.getSnapshot())).toBe(true));
    listener.current?.({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId: queuedTransferId } });
    await vi.waitFor(() => expect(sentControls.some((message) => message.type === "end")).toBe(true));
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring");

    deliverAck(queuedTransferId, 1, 2);
    deliverAck(queuedTransferId, 2, 3);
    deliverAck("66666666-6666-4666-8666-666666666666", 1, 3);
    await Promise.resolve();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(0);

    live = { ...live!, status: "Verifying", transferRevision: 4, sessionRevision: 12 };
    await coordinator.reconcileCurrent();
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Verifying");
    deliverAck(queuedTransferId, 1, 3);
    await outcomeStarted;
    const cancellation = coordinator.cancel();
    loseOutcomeResponse();
    expect(await cancellation).toBe(false);
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed"));
    deliverAck(queuedTransferId, 1, 3);
    await Promise.resolve();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/cancel"))).toHaveLength(0);
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed");
    coordinator.dispose();
  });

  it("reconciles bounded bilateral verification after interruption using the original transfer binding", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const queuedTransferId = "55555555-5555-4555-8555-555555555555";
    const requested = { ...snapshot, transferId: queuedTransferId, metadata: { ...snapshot.metadata, declaredBytes: 0, fileName: "empty.bin" }, sessionRevision: 9 };
    type MutableTransfer = Omit<typeof requested, "acceptedAt" | "status" | "reconciliationDeadline"> &
      { acceptedAt: string | null; status: string; reconciliationDeadline: string | null };
    let live: MutableTransfer | null = null;
    let operationSequence = 1;
    let session: SessionStatusResponse = status;
    let localTransportReady = true;
    const receiver = { current: null as ((message: DataChannelTransportMessage) => void) | null };
    let rejectOutcomeResponse!: (error: Error) => void;
    let outcomeObservedResolve!: () => void;
    const outcomeObserved = new Promise<void>((resolve) => { outcomeObservedResolve = resolve; });
    let statusReads = 0;
    const outcomeBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") {
        statusReads += 1;
        return response({ transfer: live, nextAdmissionSequence: live ? 2 : 1,
          nextOperationSequence: operationSequence, sessionRevision: live?.sessionRevision ?? 8 });
      }
      if (path.endsWith("/transfers")) {
        live = requested;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: 9, replayed: false }, 201);
      }
      if (path.endsWith("/start")) {
        live = { ...live!, status: "Transferring", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 3, sessionRevision: 11 };
        operationSequence += 1;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: live.sessionRevision, replayed: false });
      }
      if (path.endsWith("/outcome")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        outcomeBodies.push(body);
        expect(body).toMatchObject({ outcome: "Succeeded", acknowledgementConfirmed: true,
          expectedNegotiationEpoch: 1, expectedReadinessGeneration: 1 });
        if (!live?.receiverReportedSuccess) throw new Error("backend must already have the other participant's success report");
        live = { ...live, status: "Completed", senderReportedSuccess: true, transferRevision: live.transferRevision + 1,
          sessionRevision: live.sessionRevision + 1 };
        operationSequence += 1;
        outcomeObservedResolve();
        return new Promise<Response>((_resolve, reject) => { rejectOutcomeResponse = reject; });
      }
      throw new Error(`unexpected endpoint: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session, peerGeneration: 7, controlPlaneReady: true, localTransportReady }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (listener) => { receiver.current = listener; return () => { receiver.current = null; }; },
        sendControl: async () => ({ sent: true }), sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    const admitted = await coordinator.requestFileTransferWithIdentity(new File([], "empty.bin"), { sessionId, participantId, generation: 1 });
    expect(admitted).toMatchObject({ kind: "admitted", transferId: queuedTransferId });
    live = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring"));
    expect(receiver.current).not.toBeNull();

    live = { ...live!, status: "Verifying", receiverReportedSuccess: true, receivedBytes: 0, transferRevision: 4,
      reconciliationDeadline: "2099-01-01T00:00:00Z", sessionRevision: 12 };
    await coordinator.reconcileCurrent();
    expect(coordinator.getSnapshot().snapshot).toMatchObject({ status: "Verifying", receiverReportedSuccess: true, senderReportedSuccess: false,
      negotiationEpoch: "1", readinessGeneration: "1" });
    receiver.current?.({ kind: "control", message: { v: 1, type: "completion-ack", sessionId, transferId: queuedTransferId, chunkCount: 0, totalBytes: 0 } });
    await outcomeObserved;
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Verifying");
    const readsBeforeInterruption = statusReads;

    coordinator.interruptTransport();
    localTransportReady = false;
    session = { ...status, revision: 13, transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false } };
    coordinator.bind();
    rejectOutcomeResponse(new TypeError("simulated lost response after backend commit"));
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed"));

    expect(coordinator.getSnapshot().snapshot).toMatchObject({ status: "Completed", receiverReportedSuccess: true, senderReportedSuccess: true,
      negotiationEpoch: "1", readinessGeneration: "1" });
    expect(outcomeBodies).toHaveLength(1);
    expect(statusReads).toBe(readsBeforeInterruption + 1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(1);
    coordinator.dispose();
  });

  it("prevents late messages from affecting terminal or replacement transfers", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const oldTransferId = "55555555-5555-4555-8555-555555555555";
    const newTransferId = "66666666-6666-4666-8666-666666666666";
    let generation = 1;
    let listenerIndex = 0;
    const listeners: Array<(message: DataChannelTransportMessage) => void> = [];
    const terminal = { ...snapshot, transferId: oldTransferId, status: "Cancelled", terminalReason: "participant_cancelled", transferRevision: 2 };
    const replacement = { ...snapshot, transferId: newTransferId, status: "Requested", transferRevision: 1 };
    const fetchMock = vi.fn<typeof fetch>((input) => {
      if (String(input).endsWith("/current")) return Promise.resolve(response(reconciliation(generation === 1 ? terminal : replacement)));
      throw new Error(`unexpected endpoint: ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({
      useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (next) => { const index = listenerIndex++; listeners[index] = next; return () => undefined; },
        sendControl: async () => ({ sent: true }), sendFrame: async () => ({ sent: true }) }),
    });
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Cancelled"));
    const oldListener = listeners[0];
    const oldFrame: DataChannelTransportMessage = { kind: "binary", frame: {
      sessionId, transferId: oldTransferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]),
    } };
    oldListener?.(oldFrame);
    oldListener?.({ kind: "control", message: { v: 1, type: "completion-ack", sessionId, transferId: oldTransferId, chunkCount: 1, totalBytes: 1 } });
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Cancelled");

    generation = 2;
    coordinator.bind();
    await vi.waitFor(() => expect(coordinator.getSnapshot()).toMatchObject({ generation: 2, snapshot: { transferId: newTransferId, status: "Requested" } }));
    // Invoke the captured obsolete callback directly to model a queued browser event
    // arriving after listener removal and generation replacement.
    oldListener?.(oldFrame);
    oldListener?.({ kind: "control", message: { v: 1, type: "completion-ack", sessionId, transferId: oldTransferId, chunkCount: 1, totalBytes: 1 } });
    expect(coordinator.getSnapshot()).toMatchObject({ generation: 2, snapshot: { transferId: newTransferId, status: "Requested" } });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    coordinator.dispose();
  });

  it("settles a verified file as Unconfirmed after bounded completion reconciliation fails", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const initial = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId,
      metadata: { ...snapshot.metadata, declaredBytes: 0, fileName: "empty.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof initial, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer = initial; let operationSequence = 1; const receiver = { current: null as ((message: DataChannelTransportMessage) => void) | null };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: live.sessionRevision });
      if (path.endsWith("/decision")) {
        live = { ...live, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
        operationSequence = 2;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: 10, replayed: false });
      }
      if (path.endsWith("/verifying")) {
        live = { ...live, status: "Verifying", transferRevision: 4, sessionRevision: live.sessionRevision + 1 };
        operationSequence = 3;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: live.sessionRevision, replayed: false });
      }
      if (path.endsWith("/outcome")) return response({ code: "temporarily_unavailable" }, 503);
      throw new Error("unexpected endpoint");
    });
    vi.stubGlobal("fetch", fetchMock);
    const sent: TransferControlMessage[] = [];
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 17, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed, getDataChannel: () => ({ limit: 16_440,
        subscribe: (listener) => { receiver.current = listener; return () => { receiver.current = null; }; },
        sendControl: async (message) => { sent.push(message); return { sent: true }; }, sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(await coordinator.accept()).toBe(true);
    live = { ...live, status: "Transferring", acceptedAt: live.acceptedAt, transferRevision: 3, sessionRevision: 11 };
    receiver.current?.({ kind: "control", message: { v: 1, type: "start", sessionId, transferId, kind: "file", expectedBytes: 0, chunkPayloadSize: 1 } });
    await vi.waitFor(() => expect(sent.some((message) => message.type === "receiver-ready")).toBe(true));
    receiver.current?.({ kind: "control", message: { v: 1, type: "end", sessionId, transferId, chunkCount: 0, totalBytes: 0 } });
    await vi.waitFor(() => expect(completed.getSnapshot().items[0]?.backendStatus).toBe("Unconfirmed"));
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Verifying");
    expect(completed.getSnapshot().items[0]).toMatchObject({ fileName: "empty.bin", size: 0, backendStatus: "Unconfirmed" });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? "GET") === "GET").length).toBeGreaterThanOrEqual(2);
    coordinator.dispose(); completed.dispose();
  });

  it("retains verified content as Unconfirmed when completion acknowledgement send fails", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const initial = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId,
      metadata: { ...snapshot.metadata, declaredBytes: 3, fileName: "verified.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof initial, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer = initial; let operationSequence = 1; const receiver = { current: null as ((message: DataChannelTransportMessage) => void) | null };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: live.sessionRevision });
      if (path.endsWith("/decision")) {
        live = { ...live, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
        operationSequence = 2;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: 10, replayed: false });
      }
      if (path.endsWith("/progress")) {
        live = { ...live, status: "Transferring", receivedBytes: 3, transferRevision: live.transferRevision + 1, sessionRevision: live.sessionRevision + 1 };
        operationSequence = 3;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: live.sessionRevision, replayed: false });
      }
      if (path.endsWith("/verifying")) {
        live = { ...live, status: "Verifying", transferRevision: 4, sessionRevision: live.sessionRevision + 1 };
        operationSequence = 4;
        return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operationSequence, sessionRevision: live.sessionRevision, replayed: false });
      }
      if (path.endsWith("/outcome")) throw new Error("outcome must not be submitted without a sent acknowledgement");
      throw new Error("unexpected endpoint");
    });
    vi.stubGlobal("fetch", fetchMock);
    const sent: TransferControlMessage[] = [];
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 17, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed, getDataChannel: () => ({ limit: 16_440,
        subscribe: (listener) => { receiver.current = listener; return () => { receiver.current = null; }; },
        sendControl: async (message) => { sent.push(message); return message.type === "completion-ack"
          ? { sent: false, failure: "channel_error" } : { sent: true }; }, sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(await coordinator.accept()).toBe(true);
    live = { ...live, status: "Transferring", acceptedAt: live.acceptedAt, transferRevision: 3, sessionRevision: 11 };
    receiver.current?.({ kind: "control", message: { v: 1, type: "start", sessionId, transferId, kind: "file", expectedBytes: 3, chunkPayloadSize: 3 } });
    await vi.waitFor(() => expect(sent.some((message) => message.type === "receiver-ready")).toBe(true));
    const { encodeBinaryChunkFrame } = await import("../protocol/binaryFrameCodec");
    const frame = encodeBinaryChunkFrame({ sessionId, transferId, sequence: 0, offset: 0n, payload: new Uint8Array([4, 5, 6]) });
    if (!frame) throw new Error("synthetic receiver frame could not be encoded");
    const decoded = decodeDataChannelMessage(copyBuffer(frame), { sessionId }, 16_440);
    if (!decoded.valid) throw new Error("synthetic receiver frame was rejected");
    receiver.current?.(decoded.message);
    receiver.current?.({ kind: "control", message: { v: 1, type: "end", sessionId, transferId, chunkCount: 1, totalBytes: 3 } });
    await vi.waitFor(() => expect(completed.getSnapshot().items[0]?.backendStatus).toBe("Unconfirmed"));
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Verifying");
    expect(completed.getSnapshot().items[0]).toMatchObject({ fileName: "verified.bin", size: 3, backendStatus: "Unconfirmed" });
    expect(sent.filter((message) => message.type === "completion-ack")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/outcome"))).toHaveLength(0);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? "GET") === "GET").length).toBeGreaterThanOrEqual(2);
    coordinator.dispose(); completed.dispose();
  });

  it("bounds progress to one in-flight request and one latest value, then honors a definitive 429 cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
    const receiverId = otherId;
    const receiverTransferId = "66666666-6666-4666-8666-666666666666";
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: receiverId, credential: "private" });
    const completed = new CompletedFileOwner();
    const created = { ...snapshot, transferId: receiverTransferId, senderParticipantId: participantId, receiverParticipantId: receiverId,
      metadata: { ...snapshot.metadata, declaredBytes: 6_400, fileName: "synthetic.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof created, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    const acceptedAt = new Date().toISOString();
    let live: MutableTransfer = created; let operation = 1; let reads = 0;
    let receive: ((message: DataChannelTransportMessage) => void) | null = null;
    let rejectFirstProgress!: (value: Response) => void;
    const progressCalls: Array<{ at: number; bytes: number; sequence: number }> = [];
    const reply = (nextOperationSequence: number) => response({ transfer: live, nextAdmissionSequence: 2,
      nextOperationSequence, sessionRevision: live.sessionRevision, replayed: false });
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") {
        reads += 1;
        return response({ transfer: reads === 1 ? created : live, nextAdmissionSequence: 2,
          nextOperationSequence: reads === 1 ? 1 : operation, sessionRevision: reads === 1 ? created.sessionRevision : live.sessionRevision });
      }
      if (path.endsWith("/decision")) {
        live = { ...live, status: "Accepted", acceptedAt, sessionRevision: 10 }; operation = 2; return reply(operation);
      }
      if (path.endsWith("/progress")) {
        const body = JSON.parse(String(init?.body)) as { receivedBytes: number; operationSequence: number };
        progressCalls.push({ at: Date.now(), bytes: body.receivedBytes, sequence: body.operationSequence });
        if (progressCalls.length === 1) return new Promise<Response>((resolve) => { rejectFirstProgress = resolve; });
        live = { ...live, receivedBytes: body.receivedBytes, transferRevision: live.transferRevision + 1, sessionRevision: live.sessionRevision + 1 };
        operation += 1; return reply(operation);
      }
      if (path.endsWith("/verifying")) {
        live = { ...live, status: "Verifying", transferRevision: live.transferRevision + 1, sessionRevision: live.sessionRevision + 1 };
        operation += 1; return reply(operation);
      }
      if (path.endsWith("/outcome")) {
        live = { ...live, receiverReportedSuccess: true, transferRevision: live.transferRevision + 1, sessionRevision: live.sessionRevision + 1 };
        operation += 1; return reply(operation);
      }
      throw new Error("unexpected synthetic request");
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 112, session: { ...status, participantId: receiverId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed,
      getDataChannel: () => ({ limit: 16_440, subscribe: (listener) => { receive = listener; return () => { receive = null; }; },
        sendControl: async () => ({ sent: true }), sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(await coordinator.accept()).toBe(true);
    live = { ...live, status: "Transferring", sessionRevision: 11 };
    const deliver = (data: string | ArrayBuffer) => {
      const decoded = decodeDataChannelMessage(data, { sessionId }, 16_440);
      if (decoded.valid) receive?.(decoded.message);
      else throw new Error("synthetic protocol frame was rejected");
    };
    deliver(JSON.stringify({ v: 1, type: "start", sessionId, transferId: receiverTransferId, kind: "file", expectedBytes: 6_400, chunkPayloadSize: 1 }));
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring"));
    const { encodeBinaryChunkFrame } = await import("../protocol/binaryFrameCodec");
    const sendChunk = (sequence: number) => {
      const frame = encodeBinaryChunkFrame({ sessionId, transferId: receiverTransferId, sequence, offset: BigInt(sequence), payload: new Uint8Array([sequence % 251]) });
      if (!frame) throw new Error("synthetic binary frame could not be encoded");
      deliver(copyBuffer(frame));
    };
    sendChunk(0);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(progressCalls).toHaveLength(1));
    for (let sequence = 1; sequence < 6_400; sequence += 1) sendChunk(sequence);
    deliver(JSON.stringify({ v: 1, type: "end", sessionId, transferId: receiverTransferId, chunkCount: 6_400, totalBytes: 6_400 }));
    rejectFirstProgress(new Response(JSON.stringify({ code: "rate_limit_exceeded" }), { status: 429,
      headers: { "Content-Type": "application/problem+json", "Retry-After": "7" } }));
    await vi.waitFor(() => expect(coordinator.getSnapshot().diagnostic?.code).toBe("rate_limit_exceeded"));
    expect(progressCalls).toHaveLength(1);
    expect(coordinator.getSnapshot().retryAfterMs).toBe(7_000);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(Math.max(0, 6_999 - (Date.now() - progressCalls[0]!.at)));
    expect(progressCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(progressCalls).toHaveLength(2));
    await vi.waitFor(() => expect(completed.getSnapshot().items[0]?.backendStatus).toBe("Pending"));
    expect(progressCalls.map((call) => call.bytes)).toEqual([1, 6_400]);
    expect(progressCalls[1]!.at - progressCalls[0]!.at).toBeGreaterThanOrEqual(7_000);
    expect(progressCalls[1]!.sequence).toBe(progressCalls[0]!.sequence);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST" && String(init.body).includes('"receivedBytes"'))).toHaveLength(2);
    coordinator.dispose(); completed.dispose();
  });

  it("does not verify, acknowledge, or replay a final progress value rejected near inactivity expiry", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-18T13:00:00Z"));
    const receiverTransferId = "77777777-7777-4777-8777-777777777777";
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const requested = { ...snapshot, transferId: receiverTransferId, senderParticipantId: participantId, receiverParticipantId: otherId,
      metadata: { ...snapshot.metadata, declaredBytes: 1, fileName: "final.bin" }, status: "Requested", sessionRevision: 9 };
    type MutableTransfer = Omit<typeof requested, "acceptedAt" | "status"> & { acceptedAt: string | null; status: string };
    let live: MutableTransfer = requested; let operation = 1; let reads = 0; let receive: ((message: DataChannelTransportMessage) => void) | null = null;
    let rejectProgress!: (value: Response) => void; const progressCalls: number[] = []; const acceptedAt = new Date().toISOString();
    const reply = (next: number) => response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: next, sessionRevision: live.sessionRevision, replayed: false });
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") { reads += 1; const transfer = reads === 1 ? requested : live; return response({ transfer, nextAdmissionSequence: 2, nextOperationSequence: reads === 1 ? 1 : operation, sessionRevision: transfer.sessionRevision }); }
      if (path.endsWith("/decision")) { live = { ...live, status: "Accepted", acceptedAt, sessionRevision: 10 }; operation = 2; return reply(operation); }
      if (path.endsWith("/progress")) { progressCalls.push(Date.now()); return new Promise<Response>((resolve) => { rejectProgress = resolve; }); }
      if (path.endsWith("/verifying") || path.endsWith("/outcome")) throw new Error("a rejected final report must not continue completion");
      throw new Error("unexpected synthetic request");
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 113, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed,
      getDataChannel: () => ({ limit: 16_440, subscribe: (listener) => { receive = listener; return () => { receive = null; }; }, sendControl: async () => ({ sent: true }), sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(await coordinator.accept()).toBe(true); live = { ...live, status: "Transferring", sessionRevision: 11 };
    const deliver = (data: string | ArrayBuffer) => { const decoded = decodeDataChannelMessage(data, { sessionId }, 16_440); if (decoded.valid) receive?.(decoded.message); };
    deliver(JSON.stringify({ v: 1, type: "start", sessionId, transferId: receiverTransferId, kind: "file", expectedBytes: 1, chunkPayloadSize: 1 }));
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring"));
    const { encodeBinaryChunkFrame } = await import("../protocol/binaryFrameCodec");
    const frame = encodeBinaryChunkFrame({ sessionId, transferId: receiverTransferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) });
    if (!frame) throw new Error("synthetic binary frame could not be encoded");
    deliver(copyBuffer(frame)); await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(progressCalls).toHaveLength(1));
    deliver(JSON.stringify({ v: 1, type: "end", sessionId, transferId: receiverTransferId, chunkCount: 1, totalBytes: 1 }));
    rejectProgress(new Response(JSON.stringify({ code: "rate_limit_exceeded" }), { status: 429,
      headers: { "Content-Type": "application/problem+json", "Retry-After": "60" } }));
    await vi.waitFor(() => expect(coordinator.getSnapshot().diagnostic?.code).toBe("rate_limit_exceeded"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(progressCalls).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "GET")).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/verifying") || String(url).endsWith("/outcome"))).toBe(false);
    expect(coordinator.getSnapshot().operationSequence).toBe(2);
    expect(completed.getSnapshot().items[0]).toMatchObject({ fileName: "final.bin", size: 1, backendStatus: "Unconfirmed" });
    coordinator.dispose(); completed.dispose();
  });

  it("preserves participant pacing across consecutive transfers and coordinator replacement", async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-18T14:00:00Z"));
    const replacementTransferId = "88888888-8888-4888-8888-888888888888";
    const nextTransferId = "99999999-9999-4999-8999-999999999999";
    const reversedTransferId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const acceptedAt = new Date().toISOString();
    let live = { ...snapshot, transferId: replacementTransferId, senderParticipantId: participantId, receiverParticipantId: otherId,
      metadata: { ...snapshot.metadata, declaredBytes: 10, fileName: "replacement.bin" }, status: "Transferring", acceptedAt,
      receivedBytes: 0, sessionRevision: 10, transferRevision: 2 };
    let operation = 1;
    const progressAt: Array<{ at: number; transferId: string }> = [];
    const subscribers = new Set<(message: DataChannelTransportMessage) => void>();
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operation, sessionRevision: live.sessionRevision });
      const body = JSON.parse(String(init?.body)) as { receivedBytes: number; operationSequence: number };
      progressAt.push({ at: Date.now(), transferId: String(_input).split("/").at(-2) ?? "" });
      if (progressAt.length === 1) return new Response(JSON.stringify({ code: "rate_limit_exceeded" }), { status: 429,
        headers: { "Content-Type": "application/problem+json", "Retry-After": "2" } });
      live = { ...live, receivedBytes: body.receivedBytes, transferRevision: live.transferRevision + 1, sessionRevision: live.sessionRevision + 1 };
      operation = body.operationSequence + 1;
      return response({ transfer: live, nextAdmissionSequence: 2, nextOperationSequence: operation, sessionRevision: live.sessionRevision, replayed: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const sessionBinding = () => ({ generation: 114, session: { ...status, participantId: otherId, role: "Joiner" as const }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true });
    const port = { limit: 16_440, subscribe: (listener: (message: DataChannelTransportMessage) => void) => { subscribers.add(listener); return () => subscribers.delete(listener); },
      sendControl: async () => ({ sent: true as const }), sendFrame: async () => ({ sent: true as const }) };
    const makeCoordinator = () => {
      const value = new TransferCoordinator();
      value.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb), getSession: sessionBinding, onSessionRevision: vi.fn(), completedFiles: completed, getDataChannel: () => port });
      return value;
    };
    const first = makeCoordinator(); first.bind();
    await vi.waitFor(() => expect(first.getSnapshot().snapshot?.status).toBe("Transferring"));
    const deliver = (data: string | ArrayBuffer) => {
      const decoded = decodeDataChannelMessage(data, { sessionId }, 16_440);
      if (!decoded.valid) throw new Error("synthetic protocol frame was rejected");
      for (const subscriber of subscribers) subscriber(decoded.message);
    };
    const start = JSON.stringify({ v: 1, type: "start", sessionId, transferId: replacementTransferId, kind: "file", expectedBytes: 10, chunkPayloadSize: 1 });
    const { encodeBinaryChunkFrame } = await import("../protocol/binaryFrameCodec");
    const sendChunk = (sequence: number) => {
      const frame = encodeBinaryChunkFrame({ sessionId, transferId: replacementTransferId, sequence, offset: BigInt(sequence), payload: new Uint8Array([sequence + 1]) });
      if (!frame) throw new Error("synthetic binary frame could not be encoded");
      deliver(copyBuffer(frame));
    };
    deliver(start); sendChunk(0); await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(progressAt).toHaveLength(1));
    await vi.waitFor(() => expect(first.getSnapshot().diagnostic?.code).toBe("rate_limit_exceeded"));
    expect(first.getSnapshot().retryAfterMs).toBe(2_000);
    expect(live.receivedBytes).toBe(0);
    first.dispose();

    live = { ...live, transferId: nextTransferId, status: "Transferring", acceptedAt: new Date().toISOString(),
      receivedBytes: 0, sessionRevision: live.sessionRevision + 1, transferRevision: 1 };
    operation = 1;

    const replacement = makeCoordinator(); replacement.bind();
    await vi.waitFor(() => expect(replacement.getSnapshot().snapshot?.transferId).toBe(nextTransferId));
    const nextStart = JSON.stringify({ v: 1, type: "start", sessionId, transferId: nextTransferId, kind: "file", expectedBytes: 10, chunkPayloadSize: 1 });
    deliver(nextStart);
    const sendNextChunk = (sequence: number) => {
      const frame = encodeBinaryChunkFrame({ sessionId, transferId: nextTransferId, sequence, offset: BigInt(sequence), payload: new Uint8Array([sequence + 1]) });
      if (!frame) throw new Error("synthetic binary frame could not be encoded");
      deliver(copyBuffer(frame));
    };
    sendNextChunk(0); sendNextChunk(1);
    const elapsed = Date.now() - progressAt[0]!.at;
    await vi.advanceTimersByTimeAsync(Math.max(0, 4_999 - elapsed));
    expect(progressAt).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(progressAt).toHaveLength(2));
    expect(progressAt[1]!.at - progressAt[0]!.at).toBe(5_000);
    expect(progressAt.slice(0, 2).map((call) => call.transferId)).toEqual([replacementTransferId, nextTransferId]);
    expect(live.transferId).toBe(nextTransferId); expect(live.receivedBytes).toBe(2);
    replacement.dispose();

    const creatorOwner = new SessionCredentialOwner(); creatorOwner.set({ sessionId, participantId, credential: "private" });
    live = { ...live, transferId: reversedTransferId, senderParticipantId: otherId, receiverParticipantId: participantId,
      acceptedAt: new Date().toISOString(), receivedBytes: 0, sessionRevision: live.sessionRevision + 1, transferRevision: 1 };
    operation = 1;
    const reversedCompleted = new CompletedFileOwner();
    const reversed = new TransferCoordinator();
    reversed.setOptions({ useCredential: (s, p, cb) => creatorOwner.use(s, p, cb),
      getSession: () => ({ generation: 114, session: { ...status, participantId, role: "Creator" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: reversedCompleted, getDataChannel: () => port });
    reversed.bind(); await vi.waitFor(() => expect(reversed.getSnapshot().snapshot?.transferId).toBe(reversedTransferId));
    deliver(JSON.stringify({ v: 1, type: "start", sessionId, transferId: reversedTransferId, kind: "file", expectedBytes: 10, chunkPayloadSize: 1 }));
    const reversedFrame = encodeBinaryChunkFrame({ sessionId, transferId: reversedTransferId, sequence: 0, offset: 0n, payload: new Uint8Array([1]) });
    if (!reversedFrame) throw new Error("synthetic binary frame could not be encoded");
    deliver(copyBuffer(reversedFrame)); await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(progressAt).toHaveLength(3));
    expect(progressAt[2]!.transferId).toBe(reversedTransferId);
    expect(progressAt[2]!.at - progressAt[1]!.at).toBeLessThan(5_000);
    reversed.dispose(); reversedCompleted.dispose(); completed.dispose();
  });

  it("retains one early start control until authoritative Transferring reconciliation, then replies ready", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const accepted = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId,
      metadata: { ...snapshot.metadata, declaredBytes: 1 }, status: "Accepted", sessionRevision: 10 };
    const transferring = { ...accepted, status: "Transferring", sessionRevision: 11 };
    let finishRead!: (value: Response) => void;
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ transfer: accepted, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 10 }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finishRead = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const receiver = { receive: null as ((message: DataChannelTransportMessage) => void) | null };
    const sent: TransferControlMessage[] = [];
    const coordinator = new TransferCoordinator(); coordinator.setOptions({
      useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 7, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(),
      completedFiles: completed,
      getDataChannel: () => ({ limit: 16_440,
        subscribe: (listener) => { receiver.receive = listener; return () => { receiver.receive = null; }; },
        sendControl: async (message) => { sent.push(message); return { sent: true }; }, sendFrame: async () => ({ sent: true }) }),
    });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Accepted"));
    const start: TransferControlMessage = { v: 1, type: "start", sessionId, transferId, kind: "file", expectedBytes: 1, chunkPayloadSize: 1 };
    receiver.receive?.({ kind: "control", message: start });
    receiver.receive?.({ kind: "control", message: start });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sent).toEqual([]);

    finishRead(response({ transfer: transferring, nextAdmissionSequence: 2, nextOperationSequence: 3, sessionRevision: 11 }));
    await vi.waitFor(() => expect(sent).toEqual([{ v: 1, type: "receiver-ready", sessionId, transferId }]));
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring");
    receiver.receive?.({ kind: "control", message: start });
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    coordinator.dispose();
  });

  it("does not start a sender before authoritative acceptance and starts before its first control", async () => {
    const credentialOwner = new SessionCredentialOwner(); credentialOwner.set({ sessionId, participantId, credential: "private" });
    const requested = { ...snapshot, metadata: { ...snapshot.metadata, kind: 0, declaredBytes: 32_768, fileName: "multi-chunk.bin" }, status: "Requested", sessionRevision: 9 };
    const accepted = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    const transferring = { ...accepted, status: "Transferring", transferRevision: 3, sessionRevision: 11 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201))
      .mockResolvedValueOnce(response({ transfer: accepted, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 10 }))
      .mockResolvedValueOnce(response({ transfer: transferring, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 11, replayed: false }));
    vi.stubGlobal("fetch", fetchMock);
    let capability: TransferAuthorizationCapability | null = null;
    const controls: string[] = [];
    const allowedControl = (message: TransferControlMessage): Parameters<TransferAuthorizationCapability["allows"]>[0] => {
      switch (message.type) {
        case "start": return "control:start";
        case "end": return "control:end";
        case "completion-ack": return "control:completion-ack";
        case "receiver-ready": return "control:receiver-ready";
        case "cancel": return "control:cancel";
        case "failure": return "control:failure";
      }
    };
    let receiveMessage: ((message: DataChannelTransportMessage) => void) | null = null;
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => credentialOwner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      onAuthorization: (value) => { capability = value; }, getDataChannel: () => ({ limit: 16_440, subscribe: (listener) => { receiveMessage = listener; return () => { receiveMessage = null; }; },
        sendControl: async (message) => { controls.push(message.type); const permitted = capability?.allows(allowedControl(message)) ?? false;
          if (permitted && message.type === "start") setTimeout(() => receiveMessage?.({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId } }), 0);
          return permitted ? { sent: true as const } : { sent: false as const, failure: "unauthorized" as const }; },
        sendFrame: async () => capability?.allows("binary") ? { sent: true as const } : { sent: false as const, failure: "unauthorized" as const } }) });
    const visualUpdates: Array<{ bytes: number; phase: string; role: string }> = [];
    coordinator.subscribe(() => {
      const progress = coordinator.getSnapshot().localProgress;
      const last = visualUpdates.at(-1);
      if (progress && (last?.bytes !== progress.bytes || last.phase !== progress.phase || last.role !== progress.role))
        visualUpdates.push({ bytes: progress.bytes, phase: progress.phase, role: progress.role });
    });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectFile(new File([new Uint8Array(32_768)], "multi-chunk.bin")); expect(await coordinator.requestTransfer()).toBe(true);
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"); expect(controls).toEqual([]);
    await coordinator.reconcileCurrent(); await vi.waitFor(() => expect(controls).toEqual(["start", "end"]));
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring");
    expect(coordinator.getSnapshot().localProgress).toMatchObject({ role: "sender", bytes: 32_768, totalBytes: 32_768, phase: "finalizing" });
    expect(coordinator.getSnapshot().snapshot?.receivedBytes).toBe(0);
    expect(visualUpdates[0]).toMatchObject({ bytes: 0, phase: "waiting", role: "sender" });
    expect(visualUpdates.at(-1)).toMatchObject({ bytes: 32_768, phase: "finalizing", role: "sender" });
    expect(visualUpdates.length).toBeLessThanOrEqual(3);
    const calls = fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET"); expect(calls).toEqual(["GET", "POST", "GET", "POST"]);
    coordinator.dispose();
  });

  it("fails closed at the monotonic readiness deadline without reading or sending content", async () => {
    vi.useFakeTimers();
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const requested = { ...snapshot, metadata: { ...snapshot.metadata, kind: 0, declaredBytes: 1, fileName: "one.bin" }, status: "Requested", sessionRevision: 9 };
    const accepted = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    const transferring = { ...accepted, status: "Transferring", transferRevision: 3, sessionRevision: 11 };
    const failed = { ...transferring, status: "Failed", terminalReason: "channel_interrupted", transferRevision: 4, sessionRevision: 12 };
    const reply = (transfer: { status: string; acceptedAt: string | null; terminalReason: string | null; transferRevision: number; sessionRevision: number }, nextOperationSequence: number, sessionRevision: number) => response({ transfer,
      nextAdmissionSequence: 2, nextOperationSequence, sessionRevision, replayed: false });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201))
      .mockResolvedValueOnce(reply(accepted, 1, 10))
      .mockResolvedValueOnce(reply(transferring, 2, 11))
      .mockResolvedValueOnce(reply(failed, 3, 12));
    vi.stubGlobal("fetch", fetchMock);
    const receiver = { receive: null as ((message: DataChannelTransportMessage) => void) | null };
    const sentControls: TransferControlMessage[] = [];
    const sendControl = vi.fn(async (message: TransferControlMessage) => {
      sentControls.push(message);
      return { sent: true as const };
    });
    const file = new File([new Uint8Array([7])], "one.bin");
    const read = vi.spyOn(file, "slice");
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440, subscribe: (listener) => { receiver.receive = listener; return () => { receiver.receive = null; }; },
        sendControl, sendFrame: async () => ({ sent: true }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    expect(coordinator.selectFile(file)).toBe(true);
    expect(coordinator.getSnapshot()).toMatchObject({ selectedFile: { name: "one.bin", size: 1 }, admissionSequence: 1, sessionRevision: 8, localTransportReady: true });
    const admissionSucceeded = await coordinator.requestTransfer();
    expect(admissionSucceeded).toBe(true);
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(sendControl).toHaveBeenCalled());
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Transferring");
    expect(sentControls.map((message) => message.type)).toEqual(["start"]);
    await vi.advanceTimersByTimeAsync(15_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock.mock.calls.map(([url]) => String(url).split("/").at(-1))).toEqual(["current", "transfers", "current", "start", "outcome"]);
    expect(coordinator.getSnapshot().snapshot?.status).toBe("Failed");
    expect(read).not.toHaveBeenCalled();
    expect(sentControls.some((message) => message.type === "end")).toBe(false);
    expect(receiver.receive).not.toBeNull();
    coordinator.dispose();
  });

  it("rejects incoming consent only when the bounded received-file capacity is full", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    for (let index = 0; index < 5; index += 1) retainSynthetic(completed, `prior-${index}`, `prior-${index}.bin`);
    const incoming = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response(reconciliation(incoming))); vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(await coordinator.accept()).toBe(false); expect(fetchMock).toHaveBeenCalledTimes(1);
    coordinator.dispose(); completed.dispose();
  });

  it("retains one capacity reservation for an ambiguous accept and prevents duplicate acceptance", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId: otherId, credential: "private" });
    const completed = new CompletedFileOwner();
    const incoming = { ...snapshot, senderParticipantId: participantId, receiverParticipantId: otherId };
    let rejectDecision!: (error: Error) => void;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      if (init?.method === "GET" && String(input).endsWith("/current")) return Promise.resolve(response(reconciliation(incoming)));
      if (init?.method === "POST") return new Promise<Response>((_resolve, reject) => { rejectDecision = reject; });
      return Promise.resolve(response({ code: "temporarily_unavailable" }, 503));
    }); vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 55, session: { ...status, participantId: otherId, role: "Joiner" }, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }),
      onSessionRevision: vi.fn(), completedFiles: completed });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    const firstAttempt = coordinator.accept();
    expect(await coordinator.accept()).toBe(false);
    expect(completed.getSnapshot().reservedCount).toBe(1);
    rejectDecision(new TypeError("simulated network loss"));
    expect(await firstAttempt).toBe(false);
    expect(completed.getSnapshot().reservedCount).toBe(1);
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    coordinator.dispose(); expect(completed.getSnapshot().reservedCount).toBe(0); completed.dispose();
  });

  function copyBuffer(bytes: Uint8Array): ArrayBuffer { const result = new ArrayBuffer(bytes.byteLength); new Uint8Array(result).set(bytes); return result; }

  it("prevents duplicate concurrent mutations and never retries an ambiguous admission", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const pending: { resolve?: (response: Response) => void } = {};
    const fetchMock = vi.fn<typeof fetch>((_input, init) => init?.method === "POST"
      ? new Promise((resolve) => { pending.resolve = resolve; })
      : Promise.resolve(response(reconciliation())));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectFile(new File([], "empty.bin"));
    const first = coordinator.requestTransfer();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(await coordinator.requestTransfer()).toBe(false);
    pending.resolve?.(response({ code: "transfer_busy" }, 409));
    expect(await first).toBe(false);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    coordinator.dispose();
  });

  it("admits immutable text metadata only and never sends the text in REST admission", async () => {
    const credentials = new SessionCredentialOwner(); credentials.set({ sessionId, participantId, credential: "private" });
    const text = "  hello\n🌍"; const byteCount = new TextEncoder().encode(text).byteLength;
    const created = { ...snapshot, metadata: { kind: 1, declaredBytes: byteCount, fileName: null, mimeHint: null,
      utf16CodeUnits: text.length, utf8PayloadBytes: byteCount }, status: "Requested", sessionRevision: 9 };
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response(reconciliation()))
      .mockResolvedValueOnce(response({ transfer: created, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9, replayed: false }, 201));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => credentials.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    expect(coordinator.selectText("Text", text)).toBe(true);
    expect(coordinator.getSnapshot().selectedText).not.toHaveProperty("value");
    expect(await coordinator.requestTransfer()).toBe(true);
    const requestBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<string, unknown>;
    expect(requestBody).toMatchObject({ kind: "Text", declaredBytes: byteCount, utf16CodeUnits: text.length, utf8PayloadBytes: byteCount });
    expect(JSON.stringify(requestBody)).not.toContain(text);
    expect(coordinator.getSnapshot().selectedText).toEqual({ kind: "Text", utf16CodeUnits: text.length, utf8PayloadBytes: byteCount });
    coordinator.dispose();
  });

  it("retains interrupted text as a draft without replay and requires a new explicit request", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const textTransferId = "66666666-6666-4666-8666-666666666666";
    const nextTransferId = "77777777-7777-4777-8777-777777777777";
    const textMetadata = { kind: 1, declaredBytes: 5, fileName: null, mimeHint: null, utf16CodeUnits: 5, utf8PayloadBytes: 5 };
    const requested = { ...snapshot, transferId: textTransferId, metadata: textMetadata, status: "Requested", sessionRevision: 9 };
    const accepted = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:01Z", transferRevision: 2, sessionRevision: 10 };
    const interrupted = { ...accepted, status: "Failed", terminalReason: "transport_interrupted", transferRevision: 3, sessionRevision: 11 };
    type MutableTransfer = Omit<typeof requested, "status" | "acceptedAt" | "terminalReason"> &
      { status: string; acceptedAt: string | null; terminalReason: string | null };
    let live: MutableTransfer | null = null;
    let admissionCount = 0;
    let peerGeneration = 1;
    const makePort = () => {
      const listeners = new Set<(message: DataChannelTransportMessage) => void>();
      const controls: TransferControlMessage[] = [];
      const frames: Uint8Array[] = [];
      return { listeners, controls, frames, limit: 16_440,
        subscribe: (listener: (message: DataChannelTransportMessage) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        sendControl: async (message: TransferControlMessage) => { controls.push(message); return { sent: true as const }; },
        sendFrame: async (frame: { payload: Uint8Array }) => { frames.push(frame.payload); return { sent: true as const }; } };
    };
    let currentPort = makePort();
    const retiredPort = currentPort;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const path = String(input);
      if (init?.method === "GET") return response({ transfer: live, nextAdmissionSequence: admissionCount + 1,
        nextOperationSequence: live?.status === "Requested" ? 1 : 2, sessionRevision: live?.sessionRevision ?? 8 });
      if (path.endsWith("/transfers") && init?.method === "POST") {
        admissionCount += 1;
        live = admissionCount === 1 ? requested : { ...requested, transferId: nextTransferId, sessionRevision: 12, negotiationEpoch: 2, readinessGeneration: 2 };
        return response({ transfer: live, nextAdmissionSequence: admissionCount + 1, nextOperationSequence: 1,
          sessionRevision: live.sessionRevision, replayed: false }, 201);
      }
      if (path.endsWith("/start") && init?.method === "POST") {
        live = { ...live!, status: "Transferring", acceptedAt: live!.acceptedAt ?? "2026-01-01T00:00:01Z", transferRevision: 3,
          sessionRevision: live!.sessionRevision + 1 };
        return response({ transfer: live, nextAdmissionSequence: admissionCount + 1, nextOperationSequence: 2,
          sessionRevision: live.sessionRevision, replayed: false });
      }
      if (path.endsWith("/outcome") && init?.method === "POST") {
        live = { ...live!, status: "Completed", receiverReportedSuccess: true, senderReportedSuccess: true, transferRevision: 5,
          sessionRevision: live!.sessionRevision + 1 };
        return response({ transfer: live, nextAdmissionSequence: admissionCount + 1, nextOperationSequence: 3,
          sessionRevision: live.sessionRevision, replayed: false });
      }
      throw new Error(`unexpected endpoint: ${path}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb),
      getSession: () => ({ generation: 1, session: { ...status, revision: live?.sessionRevision ?? 8,
        transport: { status: "Ready", negotiationEpoch: peerGeneration === 1 ? "1" : "2", readinessGeneration: peerGeneration === 1 ? "1" : "2", participantReady: true } },
        peerGeneration, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(), getDataChannel: () => currentPort });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    expect(coordinator.selectText("Text", "draft")).toBe(true);
    expect(await coordinator.requestTransfer()).toBe(true);
    live = accepted;
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(retiredPort.controls.some((message) => message.type === "start")).toBe(true));
    coordinator.interruptTransport();
    live = interrupted;
    await coordinator.reconcileCurrent();
    expect(coordinator.getSnapshot()).toMatchObject({ snapshot: { status: "Failed", terminalReason: "transport_interrupted" },
      selectedText: { kind: "Text", utf16CodeUnits: 5, utf8PayloadBytes: 5 } });
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/transfers") && init?.method === "POST")).toHaveLength(1);

    peerGeneration = 2;
    currentPort = makePort();
    const replacementPort = currentPort;
    coordinator.bind({ reconcile: false });
    expect(retiredPort.listeners.size).toBe(0);
    expect(replacementPort.listeners.size).toBe(1);
    expect(await coordinator.requestTransfer()).toBe(true);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/transfers") && init?.method === "POST")).toHaveLength(2);
    expect(coordinator.getSnapshot().snapshot?.transferId).toBe(nextTransferId);
    live = { ...live!, status: "Accepted", acceptedAt: "2026-01-01T00:00:02Z", transferRevision: 2, sessionRevision: 13 };
    await coordinator.reconcileCurrent();
    await vi.waitFor(() => expect(replacementPort.controls.some((message) => message.type === "start")).toBe(true));
    for (const listener of replacementPort.listeners) listener({ kind: "control", message: { v: 1, type: "receiver-ready", sessionId, transferId: nextTransferId } });
    await vi.waitFor(() => expect(replacementPort.controls.some((message) => message.type === "end")).toBe(true));
    expect(replacementPort.frames.flatMap((frame) => [...frame])).toEqual([...new TextEncoder().encode("draft")]);
    live = { ...live!, status: "Verifying", receiverReportedSuccess: true, transferRevision: 4, sessionRevision: 14 };
    await coordinator.reconcileCurrent();
    for (const listener of replacementPort.listeners) listener({ kind: "control", message: { v: 1, type: "completion-ack",
      sessionId, transferId: nextTransferId, chunkCount: 1, totalBytes: 5 } });
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Completed"));
    coordinator.dispose();
  });

  it("does not bind text to an ambiguous admission snapshot and fails closed if it is later accepted", async () => {
    const credentials = new SessionCredentialOwner(); credentials.set({ sessionId, participantId, credential: "private" });
    const text = "private payload"; const size = new TextEncoder().encode(text).byteLength;
    const metadata = { kind: 1, declaredBytes: size, fileName: null, mimeHint: null, utf16CodeUnits: text.length, utf8PayloadBytes: size };
    const requested = { ...snapshot, metadata, status: "Requested", sessionRevision: 9 };
    const accepted = { ...requested, status: "Accepted", acceptedAt: "2026-01-01T00:00:00Z", transferRevision: 2, sessionRevision: 10 };
    const failed = { ...accepted, status: "Failed", terminalReason: "local_transfer_failed", transferRevision: 3, sessionRevision: 11 };
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(reconciliation()))
      .mockRejectedValueOnce(new TypeError("network failure"))
      .mockResolvedValueOnce(response({ transfer: requested, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 9 }))
      .mockResolvedValueOnce(response({ transfer: accepted, nextAdmissionSequence: 2, nextOperationSequence: 1, sessionRevision: 10 }))
      .mockResolvedValueOnce(response({ transfer: failed, nextAdmissionSequence: 2, nextOperationSequence: 2, sessionRevision: 11, replayed: false }));
    vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator();
    coordinator.setOptions({ useCredential: (s, p, cb) => credentials.use(s, p, cb),
      getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn(),
      getDataChannel: () => ({ limit: 16_440, subscribe: () => () => undefined, sendControl: async () => ({ sent: true as const }), sendFrame: async () => ({ sent: true as const }) }) });
    coordinator.bind(); await vi.waitFor(() => expect(coordinator.getSnapshot().admissionSequence).toBe(1));
    coordinator.selectText("Text", text);
    expect(await coordinator.requestTransfer()).toBe(false);
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Requested"));
    expect(coordinator.getSnapshot().selectedText).toBeNull();
    await coordinator.reconcileTransfer(transferId);
    await vi.waitFor(() => expect(coordinator.getSnapshot().snapshot?.status).toBe("Failed"));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
    expect(JSON.stringify(fetchMock.mock.calls.map(([, init]) => init?.body ?? ""))).not.toContain(text);
    coordinator.dispose();
  });

  it("aborts outstanding reads and suppresses late state after session replacement", async () => {
    const owner = new SessionCredentialOwner(); owner.set({ sessionId, participantId, credential: "private" });
    const pending: { resolve?: (response: Response) => void } = {};
    const fetchMock = vi.fn<typeof fetch>(() => new Promise((resolve) => { pending.resolve = resolve; })); vi.stubGlobal("fetch", fetchMock);
    const coordinator = new TransferCoordinator(); coordinator.setOptions({ useCredential: (s, p, cb) => owner.use(s, p, cb), getSession: () => ({ generation: 1, session: status, peerGeneration: null, controlPlaneReady: true, localTransportReady: true }), onSessionRevision: vi.fn() });
    coordinator.bind(); coordinator.reset();
    pending.resolve?.(response(reconciliation()));
    await Promise.resolve();
    expect(coordinator.getSnapshot().snapshot).toBeNull();
    coordinator.dispose();
  });
});
