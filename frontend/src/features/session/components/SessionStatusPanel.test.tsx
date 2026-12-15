import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialSessionState, type SessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { SessionStatusPanel } from "./SessionStatusPanel";

vi.mock("../state/useSession", () => ({ useSession: vi.fn() }));
const mockedUseSession = vi.mocked(useSession);
const baseSession = {
  sessionId: "11111111-1111-4111-8111-111111111111", participantId: "22222222-2222-4222-8222-222222222222",
  role: "Creator" as const, permission: "Approved" as const, status: "Connecting" as const,
  revision: 2, pendingParticipantId: null, createdAt: "2030-01-01T00:00:00Z", pairingCode: null,
  pairingCodeExpiresAt: null, reconciliationRequired: false, terminalStatus: null,
};
const sessionState = (status: "Connecting" | "Connected" | "Closed" | "Expired" | "Failed"): SessionState => ({
  ...createInitialSessionState(), session: { ...baseSession, status, terminalStatus: ["Closed", "Expired", "Failed"].includes(status) ? status as "Closed" | "Expired" | "Failed" : null },
});

describe("SessionStatusPanel", () => {
  const refreshStatus = vi.fn<() => Promise<boolean>>();
  const reconnectRealtime = vi.fn<() => Promise<boolean>>();
  const reset = vi.fn();
  beforeEach(() => {
    refreshStatus.mockReset().mockResolvedValue(true); reconnectRealtime.mockReset().mockResolvedValue(true); reset.mockReset();
    mockedUseSession.mockReturnValue({ state: createInitialSessionState(), create: vi.fn(), join: vi.fn(), refreshStatus,
      approvePending: vi.fn(), rejectPending: vi.fn(), withdraw: vi.fn(), close: vi.fn(), reconnectRealtime, reset, dismissOutcome: vi.fn() });
  });

  it("offers explicit recovery for unreconciled session state", async () => {
    const state = sessionState("Connecting");
    state.session!.reconciliationRequired = true;
    render(<SessionStatusPanel state={state} />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledOnce());
  });

  it("distinguishes backend Connected from peer and transfer implementation", () => {
    render(<SessionStatusPanel state={sessionState("Connected")} />);
    expect(screen.getByRole("heading", { name: "Session connected" })).toBeInTheDocument();
    expect(screen.getByText(/peer connectivity and sharing are not implemented/)).toBeInTheDocument();
    expect(screen.queryByText(/progress/i)).not.toBeInTheDocument();
  });

  it.each(["Closed", "Expired", "Failed"] as const)("allows return to start from terminal state %s", (status) => {
    render(<SessionStatusPanel state={sessionState(status)} />);
    fireEvent.click(screen.getByRole("button", { name: "Return to start" }));
    expect(reset).toHaveBeenCalledOnce();
  });
});
