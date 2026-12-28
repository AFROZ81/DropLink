import { describe, expect, it } from "vitest";
import { sessionReducer, type SessionAction } from "./sessionReducer";
import { createInitialSessionState } from "./sessionState";
import type { CreateSessionResponse, JoinSessionResponse, SessionStatusResponse } from "./sessionContracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const participantId = "22222222-2222-4222-8222-222222222222";
const pendingId = "33333333-3333-4333-8333-333333333333";
const credential = "A".repeat(43);
const created: CreateSessionResponse = { sessionId, participantId, credential, pairingCode: "001234", expiresAt: "2030-01-01T00:05:00Z", status: "WaitingForPeer" };
const joined: JoinSessionResponse = { sessionId, participantId, credential, status: "AwaitingApproval", permission: "Pending" };
const snapshot = (overrides: Partial<SessionStatusResponse> = {}): SessionStatusResponse => ({
  sessionId, participantId, role: "Creator", permission: "Approved", status: "WaitingForPeer",
  createdAt: "2030-01-01T00:00:00Z", revision: 1, pendingParticipantId: null, ...overrides,
});
const started = (source: "create" | "join" = "create") => [
  { type: "operationStarted", generation: 0, operation: { id: 1, kind: source } } as const,
  { type: "bootstrapped", generation: 0, operationId: 1, source, response: source === "create" ? created : joined } as SessionAction,
];
function bootstrap(source: "create" | "join" = "create") {
  return started(source).reduce(sessionReducer, createInitialSessionState());
}
function accept(value: SessionStatusResponse, state = bootstrap()) {
  return sessionReducer(state, { type: "snapshotReceived", generation: 0, operationId: 1, snapshot: value });
}

describe("sessionReducer", () => {
  it("keeps create and join bootstrap unreconciled without inventing a revision", () => {
    for (const [source, expectedRole, expectedPermission] of [["create", "Creator", "Approved"], ["join", "Joiner", "Pending"]] as const) {
      const state = bootstrap(source);
      expect(state.session).toMatchObject({ role: expectedRole, permission: expectedPermission, status: null, revision: null, reconciliationRequired: true });
      expect(state.session?.pairingCode).toBe(source === "create" ? "001234" : null);
    }
  });

  it("ignores snapshots from an earlier generation, operation, session or participant", () => {
    let state = accept(snapshot());
    const original = state;
    const otherSession = snapshot({ sessionId: "44444444-4444-4444-8444-444444444444", revision: 2 });
    for (const action of [
      { type: "snapshotReceived", generation: 1, operationId: 1, snapshot: snapshot({ revision: 2 }) },
      { type: "snapshotReceived", generation: 0, operationId: 9, snapshot: snapshot({ revision: 2 }) },
      { type: "snapshotReceived", generation: 0, operationId: 1, snapshot: otherSession },
      { type: "snapshotReceived", generation: 0, operationId: 1, snapshot: snapshot({ participantId: pendingId, revision: 2 }) },
    ] satisfies SessionAction[]) state = sessionReducer(state, action);
    expect(state).toBe(original);
  });

  it("keeps local WebRTC state separate from backend lifecycle and ignores obsolete status callbacks", () => {
    const connecting = accept(snapshot({ status: "Connecting", revision: 2 }));
    const localReady = sessionReducer(connecting, { type: "webRtcStatusChanged", generation: 0, sessionId, participantId, status: "local_ready" });
    expect(localReady.session?.status).toBe("Connecting");
    expect(localReady.webRtc).toBe("local_ready");
    const newer = accept(snapshot({ status: "Connected", revision: 3 }), localReady);
    expect(newer.session?.status).toBe("Connected");
    expect(newer.webRtc).toBe("local_ready");
    expect(sessionReducer(newer, { type: "webRtcStatusChanged", generation: 0, sessionId: "44444444-4444-4444-8444-444444444444", participantId, status: "failed" })).toBe(newer);
    expect(accept(snapshot({ status: "Closed", revision: 3 })).webRtc).toBe("terminated");
  });

  it("ignores older revisions and makes identical equal-revision snapshots idempotent", () => {
    const current = accept(snapshot());
    expect(accept(snapshot({ revision: 0 }), current)).toBe(current);
    expect(accept(snapshot(), current)).toBe(current);
  });

  it("rejects conflicting equal revisions without overwriting accepted data", () => {
    const current = accept(snapshot());
    const conflicted = accept(snapshot({ status: "Connected" }), current);
    expect(conflicted.error).toBe("conflicting_snapshot");
    expect(conflicted.session).toEqual(current.session);
  });

  it("refreshes recovery ticket budget and retry eligibility without inventing a session revision", () => {
    const cycle = { cycleId: "55555555-5555-4555-8555-555555555555", purpose: "SignalROnly" as const, status: "Active" as const,
      startedAt: "2030-01-01T00:00:00Z", deadlineAt: "2030-01-01T00:02:00Z", passiveDeadlineAt: "2030-01-01T00:00:30Z",
      replacementDeadlineAt: null, replacementUsed: false, replacementEligible: false, participantTicketIssuancesRemaining: 5,
      cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: null };
    const current = accept(snapshot({ status: "Connected", revision: 3, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true }, recovery: { ...cycle, participantTicketIssuancesRemaining: 6 }, recoveryRetryEligible: true }));
    const refreshed = accept(snapshot({ status: "Connected", revision: 3, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true }, recovery: cycle, recoveryRetryEligible: false }), current);
    expect(refreshed.error).toBeNull();
    expect(refreshed.session?.revision).toBe(3);
    expect(refreshed.session?.recovery?.participantTicketIssuancesRemaining).toBe(5);
    expect(refreshed.session?.recoveryRetryEligible).toBe(false);
  });

  it("preserves safe failure metadata for the matching operation and clears it on replacement work", () => {
    const startedState = sessionReducer(createInitialSessionState(), {
      type: "operationStarted", generation: 0, operation: { id: 3, kind: "join" },
    });
    const failedState = sessionReducer(startedState, {
      type: "operationFailed", generation: 0, operationId: 3, error: "rate_limited", status: 429, retryAfterMs: 1501,
    });
    expect(failedState).toMatchObject({ error: "rate_limited", errorStatus: 429, retryAfterMs: 1501, errorOperation: "join" });
    expect(sessionReducer(failedState, {
      type: "operationFailed", generation: 0, operationId: 99, error: "network_failure", status: null, retryAfterMs: null,
    })).toBe(failedState);
    const replacement = sessionReducer(failedState, {
      type: "operationStarted", generation: 0, operation: { id: 4, kind: "join" },
    });
    expect(replacement).toMatchObject({ error: null, errorStatus: null, retryAfterMs: null, errorOperation: null });
    expect(sessionReducer(failedState, { type: "reset", generation: 1 })).toMatchObject({
      generation: 1, error: null, errorStatus: null, retryAfterMs: null, errorOperation: null,
    });
  });

  it("never reverses terminal status and clears pairing data when state makes it inapplicable", () => {
    const waiting = accept(snapshot());
    const awaiting = accept(snapshot({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 }), waiting);
    expect(awaiting.session?.pairingCode).toBe("001234");
    const connected = accept(snapshot({ status: "Connected", pendingParticipantId: null, revision: 3 }), awaiting);
    expect(connected.session).toMatchObject({ pairingCode: null, pairingCodeExpiresAt: null });
    const terminal = accept(snapshot({ status: "Closed", revision: 4 }), connected);
    expect(accept(snapshot({ status: "Connected", revision: 5 }), terminal)).toBe(terminal);
  });

  it("keeps local operation markers independent of backend status and transport concepts", () => {
    const state = sessionReducer(bootstrap(), { type: "operationStarted", generation: 0, operation: { id: 2, kind: "approve" } });
    expect(state.pendingOperations).toEqual([{ id: 1, kind: "create" }, { id: 2, kind: "approve" }]);
    expect(state.session?.status).toBeNull();
    expect(state.signalR).toBe("not_started");
    expect(state.webRtc).toBe("not_started");
  });

  it("applies realtime reconciliation snapshots through the same revision and identity rules", () => {
    const current = accept(snapshot());
    const reconciled = sessionReducer(current, { type: "realtimeSnapshotReceived", generation: 0, snapshot: snapshot({ status: "Connecting", revision: 2 }) });
    expect(reconciled.session).toMatchObject({ status: "Connecting", revision: 2 });
    expect(sessionReducer(reconciled, { type: "realtimeSnapshotReceived", generation: 0, snapshot: snapshot({ revision: 1 }) })).toBe(reconciled);
    expect(sessionReducer(reconciled, { type: "realtimeSnapshotReceived", generation: 0, snapshot: snapshot({ sessionId: "44444444-4444-4444-8444-444444444444", revision: 3 }) })).toBe(reconciled);
  });

  it("keeps SignalR transport condition separate from backend lifecycle and WebRTC", () => {
    const current = accept(snapshot());
    const transport = sessionReducer(current, { type: "realtimeStatusChanged", generation: 0, sessionId, participantId, status: "transport_connected" });
    expect(transport.signalR).toBe("transport_connected");
    expect(transport.session?.status).toBe("WaitingForPeer");
    expect(transport.webRtc).toBe("not_started");
    expect(sessionReducer(transport, { type: "sessionInvalidated", generation: 0, error: "session_unavailable" })).toMatchObject({ session: null, signalR: "not_started", error: "session_unavailable" });
  });

  it("clears state on authorization loss and preserves only safe terminal projection when requested", () => {
    const active = accept(snapshot());
    const pending = sessionReducer(active, { type: "operationStarted", generation: 0, operation: { id: 2, kind: "refresh" } });
    expect(sessionReducer(pending, { type: "authorizationLost", generation: 0, operationId: 2 }).session).toBeNull();
    const terminal = accept(snapshot({ status: "Expired", revision: 2 }));
    const safe = sessionReducer(terminal, { type: "credentialsCleared", generation: 0, preserveTerminal: true });
    expect(safe.session?.terminalStatus).toBe("Expired");
    expect(safe.session?.pairingCode).toBeNull();
  });

  it("preserves only a typed safe outcome after sensitive session cleanup and clears it on dismissal or new bootstrap", () => {
    const active = accept(snapshot());
    const invalidated = sessionReducer(active, { type: "sessionInvalidated", generation: 0, error: "session_unavailable", outcome: "session_expired" });
    expect(invalidated).toMatchObject({ session: null, outcome: "session_expired" });
    expect(JSON.stringify(invalidated)).not.toMatch(/credential|ticket|pairingCode|participantId/);
    const dismissed = sessionReducer(invalidated, { type: "outcomeDismissed", generation: 0 });
    expect(dismissed.outcome).toBeNull();
    const starting = sessionReducer(invalidated, { type: "operationStarted", generation: 0, operation: { id: 2, kind: "create" } });
    expect(starting.outcome).toBeNull();
    const authorized = sessionReducer(active, { type: "sessionInvalidated", generation: 0, error: "authentication_or_authorization" });
    expect(authorized.outcome).toBe("authorization_lost");
  });
});
