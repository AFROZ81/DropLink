import { afterEach, describe, expect, it, vi } from "vitest";
import { transferApi } from "./transferApi";

const sessionId = "11111111-1111-4111-8111-111111111111";
const transferId = "22222222-2222-4222-8222-222222222222";
const participantId = "33333333-3333-4333-8333-333333333333";
const snapshot = { sessionId, transferId, senderParticipantId: participantId, receiverParticipantId: "44444444-4444-4444-8444-444444444444",
  metadata: { kind: 0, declaredBytes: 0, fileName: "empty.txt", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null }, status: "Requested",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: "2026-01-01T00:01:00Z", acceptedAt: null,
  verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 7,
  terminalReason: null, negotiationEpoch: 1, readinessGeneration: 1, receiverReportedSuccess: false, senderReportedSuccess: false };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("authenticated transfer REST client", () => {
  it("calls all nine routes with no-store and bearer authorization, normalizing REST kind", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer secret");
      expect(init?.cache).toBe("no-store");
      if (url.endsWith("/transfers/current")) return response({ transfer: snapshot, nextAdmissionSequence: 2, nextOperationSequence: 3, sessionRevision: 7 });
      if (url.endsWith("/transfers") && init?.method === "POST") return response({ transfer: snapshot, nextAdmissionSequence: 2, nextOperationSequence: 3, sessionRevision: 7, replayed: false }, 201);
      if (url.endsWith("/transfers")) return response({ transfer: snapshot, nextAdmissionSequence: 2, nextOperationSequence: 3, sessionRevision: 7 });
      return response({ transfer: { ...snapshot, status: url.endsWith("/decision") ? "Accepted" : "Transferring" }, nextAdmissionSequence: 2, nextOperationSequence: 4, sessionRevision: 8, replayed: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    const create = { operationId: participantId, admissionSequence: 1, expectedSessionRevision: 6, kind: "File" as const, declaredBytes: 0, fileName: "empty.txt" };
    const current = await transferApi.current(sessionId, "secret"); expect(current.transfer?.metadata.kind).toBe("File");
    const created = await transferApi.create(sessionId, "secret", create); expect(created.transfer.transferId).toBe(transferId);
    await transferApi.read(sessionId, transferId, "secret");
    const op = { operationId: participantId, operationSequence: 1, expectedRevision: 1,
      expectedNegotiationEpoch: "3", expectedReadinessGeneration: "7" };
    await transferApi.decide(sessionId, transferId, "secret", { ...op, decision: "Accept" });
    await transferApi.start(sessionId, transferId, "secret", op);
    await transferApi.progress(sessionId, transferId, "secret", { ...op, receivedBytes: 0 });
    await transferApi.verifying(sessionId, transferId, "secret", { ...op, receivedBytes: 0 });
    await transferApi.outcome(sessionId, transferId, "secret", { ...op, outcome: "Succeeded", acknowledgementConfirmed: true });
    await transferApi.cancel(sessionId, transferId, "secret", op);
    expect(fetchMock).toHaveBeenCalledTimes(9);
    expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${String(url)}`)).toEqual([
      `GET /api/sessions/${sessionId}/transfers/current`, `POST /api/sessions/${sessionId}/transfers`,
      `GET /api/sessions/${sessionId}/transfers/${transferId}`, `POST /api/sessions/${sessionId}/transfers/${transferId}/decision`,
      `POST /api/sessions/${sessionId}/transfers/${transferId}/start`, `POST /api/sessions/${sessionId}/transfers/${transferId}/progress`,
      `POST /api/sessions/${sessionId}/transfers/${transferId}/verifying`, `POST /api/sessions/${sessionId}/transfers/${transferId}/outcome`,
      `POST /api/sessions/${sessionId}/transfers/${transferId}/cancel`,
    ]);
    const createBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<string, unknown>;
    expect(createBody).toEqual({ operationId: participantId, admissionSequence: 1, expectedSessionRevision: 6, kind: "File", declaredBytes: 0, fileName: "empty.txt" });
    const verificationBody = JSON.parse(String(fetchMock.mock.calls[6]?.[1]?.body)) as Record<string, unknown>;
    expect(verificationBody).toEqual({ operationId: participantId, operationSequence: 1, expectedRevision: 1,
      expectedNegotiationEpoch: 3, expectedReadinessGeneration: 7, receivedBytes: 0 });
    expect(verificationBody).not.toHaveProperty("chunkCount");
  });
  it("does not retry mutations and returns sanitized typed errors", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response({ code: "transfer_busy", detail: "secret body" }, 409));
    vi.stubGlobal("fetch", fetchMock);
    await expect(transferApi.create(sessionId, "secret", { operationId: participantId, admissionSequence: 1, expectedSessionRevision: 1, kind: "File", declaredBytes: 0, fileName: "x" }))
      .rejects.toMatchObject({ status: 409, code: "transfer_busy" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
  it("distinguishes caller cancellation before sending", async () => {
    const fetchMock = vi.fn<typeof fetch>(); vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController(); controller.abort();
    await expect(transferApi.current(sessionId, "secret", { signal: controller.signal })).rejects.toMatchObject({ kind: "caller_cancelled" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("applies the bounded deadline through response-body consumption", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      const pending = new Response("{}", { status: 200 });
      vi.spyOn(pending, "json").mockImplementation(() => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }));
      return pending;
    });
    vi.stubGlobal("fetch", fetchMock);
    const pending = transferApi.current(sessionId, "secret");
    const timedOut = expect(pending).rejects.toMatchObject({ kind: "request_timeout" });
    await vi.advanceTimersByTimeAsync(10_000);
    await timedOut;
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("rejects unexpected successful statuses as typed response errors", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(response({ transfer: snapshot, nextAdmissionSequence: 2,
      nextOperationSequence: 3, sessionRevision: 7, replayed: false }, 200)));
    await expect(transferApi.create(sessionId, "secret", { operationId: participantId, admissionSequence: 1,
      expectedSessionRevision: 6, kind: "File", declaredBytes: 0, fileName: "empty.txt" })).rejects.toMatchObject({ kind: "unexpected_response", status: 200 });
  });

  it("cleans up request timers and keeps concurrent cancellation independent", async () => {
    vi.useFakeTimers();
    const firstController = new AbortController(); const secondController = new AbortController();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_input, init) => {
      const signal = init?.signal;
      if (signal) signals.push(signal);
      return new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        if (signal?.aborted) reject(new DOMException("aborted", "AbortError"));
        else if (signals.length === 2) resolve(response({ transfer: null, nextAdmissionSequence: 1, nextOperationSequence: null, sessionRevision: 7 }));
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const first = transferApi.current(sessionId, "secret", { signal: firstController.signal });
    const second = transferApi.current(sessionId, "secret", { signal: secondController.signal });
    firstController.abort();
    await expect(first).rejects.toMatchObject({ kind: "caller_cancelled" });
    await expect(second).resolves.toMatchObject({ nextAdmissionSequence: 1 });
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
