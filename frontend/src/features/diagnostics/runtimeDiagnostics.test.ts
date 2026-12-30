import { afterEach, describe, expect, it } from "vitest";
import {
  configureRuntimeDiagnostics, configureRuntimeDiagnosticsFromSearch, createDiagnosticFlow, explainSharingEligibility,
  exportDiagnosticReport, getDiagnosticView, isRuntimeDiagnosticsEnabled, recordDiagnosticEvent, RUNTIME_DIAGNOSTIC_CAPACITY,
} from "./runtimeDiagnostics";

afterEach(() => configureRuntimeDiagnostics(false));

describe("runtime diagnostics", () => {
  it("is disabled by default and records nothing until explicitly activated", () => {
    configureRuntimeDiagnostics(false);
    expect(isRuntimeDiagnosticsEnabled()).toBe(false);
    expect(createDiagnosticFlow()).toBeNull();
    recordDiagnosticEvent("picker_opened", { result: "started" });
    expect(getDiagnosticView().events).toHaveLength(0);
  });

  it("activates only for the exact non-sensitive opt-in query parameter", () => {
    expect(configureRuntimeDiagnosticsFromSearch("?droplink-diagnostics=1")).toBe(true);
    expect(isRuntimeDiagnosticsEnabled()).toBe(true);
    expect(configureRuntimeDiagnosticsFromSearch("?droplink-diagnostics=1&droplink-diagnostics=1")).toBe(false);
    expect(configureRuntimeDiagnosticsFromSearch("?droplink-diagnostics=true")).toBe(false);
  });

  it("bounds the in-memory event buffer", () => {
    configureRuntimeDiagnostics(true);
    for (let index = 0; index < RUNTIME_DIAGNOSTIC_CAPACITY + 17; index++) recordDiagnosticEvent("picker_opened", { result: "started" });
    const events = getDiagnosticView().events;
    expect(events).toHaveLength(RUNTIME_DIAGNOSTIC_CAPACITY);
    expect(events[0]?.sequence).toBeGreaterThan(events[events.length - 1]!.sequence - RUNTIME_DIAGNOSTIC_CAPACITY);
  });

  it("exports only allowlisted fields and excludes injected private values", () => {
    configureRuntimeDiagnostics(true);
    recordDiagnosticEvent("picker_result", { queueCount: 2, elapsedMs: 9, result: "accepted", reason: "synthetic-session-id" } as never);
    recordDiagnosticEvent("transfer_requested", { transferKind: "File", direction: "sender", sessionId: "synthetic-session-id",
      participantId: "synthetic-participant-id", fileName: "private-name.txt", reason: "ticket-secret" } as never);
    const report = exportDiagnosticReport();
    expect(report).toContain("picker_result");
    expect(report).toContain("queueCount");
    expect(report).not.toContain("synthetic-session-id");
    expect(report).not.toContain("synthetic-participant-id");
    expect(report).not.toContain("private-name.txt");
    expect(report).not.toContain("ticket-secret");
  });

  it("records safe recovery operation and rendezvous evidence without identifiers or request details", () => {
    configureRuntimeDiagnostics(true);
    recordDiagnosticEvent("status_read_finished", { operation: "read", result: "failed", httpStatus: 503, errorCode: "service_unavailable",
      sessionId: "synthetic-session-id", credential: "synthetic-credential" } as never);
    recordDiagnosticEvent("replacement_rendezvous", { operation: "rendezvous", result: "waiting", epoch: "2", readinessGeneration: "3",
      authoritativeReady: false, negotiationId: "synthetic-negotiation-id" } as never);
    recordDiagnosticEvent("recovery_operation_finished", { operation: "signalr_recovery", result: "exhausted", reason: "ticket_budget",
      recoveryPurpose: "SignalROnly", eligibilitySource: "fresh" });
    const report = exportDiagnosticReport();
    expect(report).toContain("status_read_finished");
    expect(report).toContain("replacement_rendezvous");
    expect(report).toContain("ticket_budget");
    expect(report).toContain("service_unavailable");
    expect(report).not.toContain("synthetic-session-id");
    expect(report).not.toContain("synthetic-credential");
    expect(report).not.toContain("synthetic-negotiation-id");
  });

  it("explains sharing eligibility with stable reason codes", () => {
    const unavailable = explainSharingEligibility({ sessionState: "Connected", approved: true, reconciliationRequired: false, transportReady: true,
      signalRReady: false, peerReady: true, localPreparationEligible: true, mutationActive: false, activeTransfer: false, queueOwned: false,
      queueState: "Ready", queueCount: 1, queuedCount: 1, pendingAdmission: false, admissionCursorReady: true, contentValid: true, action: "file" });
    expect(unavailable.available).toBe(false);
    expect(unavailable.reasons).toEqual(["signalr_unavailable"]);
    const available = explainSharingEligibility({ sessionState: "Connected", approved: true, reconciliationRequired: false, transportReady: true,
      signalRReady: true, peerReady: true, localPreparationEligible: true, mutationActive: false, activeTransfer: false, queueOwned: false,
      queueState: "Ready", queueCount: 1, queuedCount: 1, pendingAdmission: false, admissionCursorReady: true, contentValid: true, action: "file" });
    expect(available.available).toBe(true);
  });

  it("isolates malformed instrumentation data from application execution", () => {
    configureRuntimeDiagnostics(true);
    expect(() => recordDiagnosticEvent("picker_result", new Proxy({}, { ownKeys: () => { throw new Error("synthetic private stack"); } }) as never)).not.toThrow();
    expect(exportDiagnosticReport()).not.toContain("synthetic private stack");
  });
});
