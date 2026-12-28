import { describe, expect, it, vi } from "vitest";
import type { FileQueueBinding } from "../model/fileQueueState";
import { createInitialTransferState } from "../model/transferState";
import type { TransferSnapshot } from "../model/transferContracts";
import type { ExactTransferReadResult, QueueFileAdmissionResult } from "./transferCoordinator";
import { SequentialFileQueue } from "./sequentialFileQueue";

const binding: FileQueueBinding = { sessionId: "session", participantId: "sender", generation: 7 };
const transferId1 = "transfer-1";
const transferId2 = "transfer-2";
const operation = "operation-1";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
let nextFileModified = 1;
function file(name = "same.bin", size = 2, lastModified = nextFileModified++): File {
  const result = new File([], name, { lastModified });
  Object.defineProperty(result, "size", { value: size });
  return result;
}
function snapshot(transferId: string, status: TransferSnapshot["status"], revision = 2): TransferSnapshot {
  return { sessionId: binding.sessionId, transferId, senderParticipantId: binding.participantId, receiverParticipantId: "receiver",
    metadata: { kind: "File", declaredBytes: 2, fileName: "same.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null },
    status, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: "2026-01-01T00:01:00Z",
    acceptedAt: null, verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 2,
    transferRevision: revision, sessionRevision: revision, terminalReason: null, negotiationEpoch: "1", readinessGeneration: "1",
    receiverReportedSuccess: status === "Completed", senderReportedSuccess: status === "Completed" };
}
function admission(id: string): QueueFileAdmissionResult {
  return { kind: "admitted", sessionId: binding.sessionId, participantId: binding.participantId, generation: binding.generation,
    operationId: operation, admissionSequence: 1, expectedSessionRevision: 1, transferId: id, transferRevision: 1 };
}
function setup() {
  const listeners = new Set<() => void>();
  const state = createInitialTransferState(binding.generation);
  Object.assign(state, { sessionId: binding.sessionId, participantId: binding.participantId, admissionSequence: 1,
    sessionRevision: 1, localTransportReady: true });
  let quiescent = true;
  const request = vi.fn(async () => { state.snapshot = snapshot(transferId1, "Requested", 1); return admission(transferId1); });
  const reconcile = vi.fn(async (): Promise<ExactTransferReadResult> => ({ kind: "unavailable" }));
  const coordinator = { get isQuiescent() { return quiescent; }, getSnapshot: () => state,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    requestFileTransferWithIdentity: request, reconcileQueueTransfer: reconcile, reconcileCurrent: vi.fn(async () => undefined) };
  const queue = new SequentialFileQueue(coordinator);
  queue.bind(binding);
  const emit = () => listeners.forEach((listener) => listener());
  return { queue, state, request, reconcile, emit,
    setQuiescent: (value: boolean) => { quiescent = value; } };
}

describe("SequentialFileQueue", () => {
  it("does not admit on selection and explicitly starts only the first item", async () => {
    const test = setup();
    test.queue.add([file(), file()]);
    expect(test.request).not.toHaveBeenCalled();
    await test.queue.start();
    expect(test.request).toHaveBeenCalledTimes(1);
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Running", activeItemId: test.queue.getSnapshot().items[0]?.id, queuedCount: 1 });
  });

  it("advances exactly once only after the exact terminal snapshot and coordinator settlement", async () => {
    const test = setup();
    test.queue.add([file(), file()]);
    await test.queue.start();
    test.state.snapshot = snapshot(transferId1, "Transferring");
    test.state.localProgress = { generation: binding.generation, sessionId: binding.sessionId, transferId: transferId1, role: "sender", bytes: 2, totalBytes: 2, phase: "finalizing" };
    test.emit();
    expect(test.request).toHaveBeenCalledTimes(1);
    test.state.snapshot = snapshot(transferId1, "Completed", 3);
    test.setQuiescent(false);
    test.state.mutation = "outcome";
    test.emit();
    expect(test.request).toHaveBeenCalledTimes(1);
    test.setQuiescent(true);
    test.state.mutation = "none";
    test.emit();
    await Promise.resolve();
    await Promise.resolve();
    expect(test.request).toHaveBeenCalledTimes(2);
    test.emit();
    expect(test.request).toHaveBeenCalledTimes(2);
  });

  it("does not bind identity from matching filename and size or an unrelated terminal transfer", async () => {
    const test = setup();
    test.queue.add([file("same.bin", 2, 100), file("same.bin", 2, 101)]);
    await test.queue.start();
    test.state.snapshot = snapshot(transferId2, "Completed", 3);
    test.emit();
    await Promise.resolve();
    expect(test.reconcile).toHaveBeenCalledWith(transferId1, binding);
    expect(test.request).toHaveBeenCalledTimes(1);
    expect(test.queue.getSnapshot().status).toBe("Uncertain");
  });

  it.each(["Rejected", "Cancelled", "Failed"] as const)("pauses after an exact %s outcome without automatically retrying", async (outcome) => {
    const test = setup();
    test.queue.add([file(), file()]);
    await test.queue.start();
    test.state.snapshot = snapshot(transferId1, outcome, 3);
    test.emit();
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Paused", queuedCount: 1, unsuccessfulCount: 1, pauseReason: outcome.toLowerCase() });
    expect(test.request).toHaveBeenCalledTimes(1);
  });

  it("shares one pending admission across repeated Start calls", async () => {
    const test = setup();
    const result = deferred<QueueFileAdmissionResult>();
    test.request.mockReturnValueOnce(result.promise);
    test.queue.add([file()]);
    const first = test.queue.start();
    const duplicate = test.queue.start();
    expect(duplicate).toBe(first);
    expect(test.request).toHaveBeenCalledTimes(1);
    test.state.snapshot = snapshot(transferId1, "Requested", 1);
    result.resolve(admission(transferId1));
    await first;
    expect(test.request).toHaveBeenCalledTimes(1);
  });

  it("pauses before admission when local transport readiness is lost", async () => {
    const test = setup();
    test.state.localTransportReady = false;
    test.queue.add([file()]);
    await test.queue.start();
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Paused", pauseReason: "transport_unavailable", queuedCount: 1 });
    expect(test.request).not.toHaveBeenCalled();
  });

  it("keeps an active interrupted identity until its exact outcome, then requires explicit queue continuation", async () => {
    const test = setup();
    test.queue.add([file("active.bin"), file("later.bin")]);
    await test.queue.start();
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Running", activeItemId: expect.any(String), queuedCount: 1 });

    expect(test.queue.pauseForTransportInterruption()).toBe(true);
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Paused", pauseReason: "transport_interrupted", activeItemId: expect.any(String), queuedCount: 1 });
    expect(await test.queue.continue()).toBe(false);
    expect(test.request).toHaveBeenCalledTimes(1);

    test.state.snapshot = snapshot(transferId1, "Failed", 3);
    test.emit();
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Paused", pauseReason: "transport_interrupted", activeItemId: null, queuedCount: 1,
      unsuccessfulCount: 1 });
    expect(test.request).toHaveBeenCalledTimes(1);

    test.request.mockImplementationOnce(async () => {
      test.state.snapshot = snapshot(transferId2, "Requested", 1);
      return admission(transferId2);
    });
    await test.queue.continue();
    expect(test.request).toHaveBeenCalledTimes(2);
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Running", activeItemId: expect.any(String), queuedCount: 0 });
  });

  it("pauses on a definitive non-admission and requires explicit continuation", async () => {
    const test = setup();
    test.request.mockResolvedValueOnce({ kind: "not-admitted", reason: "contention" });
    test.queue.add([file(), file()]);
    await test.queue.start();
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Paused", queuedCount: 2, pauseReason: "contention" });
    expect(test.request).toHaveBeenCalledTimes(1);
    test.request.mockResolvedValueOnce(admission(transferId1));
    await test.queue.continue();
    expect(test.request).toHaveBeenCalledTimes(2);
  });

  it("keeps an ambiguous admission uncertain and never retries it automatically", async () => {
    const test = setup();
    test.request.mockResolvedValueOnce({ kind: "uncertain", operationId: operation, reason: "unresolved-response" });
    test.queue.add([file(), file()]);
    await test.queue.start();
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Uncertain", queuedCount: 2 });
    test.emit();
    await Promise.resolve();
    expect(test.request).toHaveBeenCalledTimes(1);
  });

  it("stops advancement synchronously when remaining items are cancelled during admission", async () => {
    const test = setup();
    const result = deferred<QueueFileAdmissionResult>();
    test.request.mockReturnValueOnce(result.promise);
    test.queue.add([file(), file()]);
    const starting = test.queue.start();
    expect(test.queue.cancelRemaining()).toBe(true);
    test.state.snapshot = snapshot(transferId1, "Requested", 1);
    result.resolve(admission(transferId1));
    await starting;
    expect(test.request).toHaveBeenCalledTimes(1);
    expect(test.queue.getSnapshot()).toMatchObject({ status: "Cancelled", stopAdvancement: true, activeItemId: test.queue.getSnapshot().items[0]?.id });
  });

  it("invalidates generation ownership and ignores a late admission callback", async () => {
    const test = setup();
    const result = deferred<QueueFileAdmissionResult>();
    test.request.mockReturnValueOnce(result.promise);
    test.queue.add([file()]);
    const starting = test.queue.start();
    test.queue.bind({ ...binding, generation: binding.generation + 1 });
    result.resolve(admission(transferId1));
    await starting;
    expect(test.queue.getSnapshot().status).toBe("Empty");
    expect(test.queue.getSnapshot().items).toEqual([]);
  });
});
