import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeDiagnosticsPanel } from "./RuntimeDiagnosticsPanel";
import { configureRuntimeDiagnostics, publishDiagnosticEligibility, publishDiagnosticSnapshot, recordDiagnosticEvent } from "./runtimeDiagnostics";

afterEach(() => configureRuntimeDiagnostics(false));

describe("RuntimeDiagnosticsPanel", () => {
  it("is absent while diagnostics are disabled", () => {
    configureRuntimeDiagnostics(false);
    render(<RuntimeDiagnosticsPanel />);
    expect(screen.queryByRole("button", { name: "Diagnostics" })).not.toBeInTheDocument();
  });

  it("shows the safe snapshot, eligibility and timeline and copies a sanitized report", async () => {
    configureRuntimeDiagnostics(true);
    publishDiagnosticSnapshot({ sessionState: "Connected", role: "Creator", transport: "Ready", signalR: "transport_connected", recoveryPurpose: "none",
      recoveryPhase: "idle", recoveryEligible: false, localReady: true, authoritativeReady: true, epoch: "2", readinessGeneration: "3",
      peerGeneration: 4, connection: "connected", ice: "connected", signaling: "stable", dataChannel: "open" });
    publishDiagnosticEligibility({ available: false, reasons: ["signalr_unavailable"], localPreparationEligible: true, outgoingEligible: false,
      queueState: "Ready", queueCount: 1, queuedCount: 1, active: false, pendingAdmission: false, queueOwned: true });
    recordDiagnosticEvent("transport_interrupted", { reason: "ice_failed", peerGeneration: 4 });
    const writeText = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    render(<RuntimeDiagnosticsPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
    expect(screen.getByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("signalr_unavailable")).toBeInTheDocument();
    expect(screen.getByText(/transport\/transport_interrupted/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy sanitized report" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toContain("transport_interrupted");
  });

  it("clears in-memory events without invoking application operations", () => {
    const writeText = vi.fn();
    configureRuntimeDiagnostics(true);
    recordDiagnosticEvent("picker_opened", { result: "started" });
    render(<RuntimeDiagnosticsPanel />);
    fireEvent.click(screen.getByRole("button", { name: "Diagnostics" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear events" }));
    expect(screen.getByText("No events recorded yet.")).toBeInTheDocument();
    expect(writeText).not.toHaveBeenCalled();
  });
});
