import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RecoveryCycleStatusResponse } from "../model/sessionContracts";
import { createInitialSessionState, type SessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { SessionStatusPanel } from "./SessionStatusPanel";

vi.mock("../state/useSession", () => ({ useSession: vi.fn() }));
const mockedUseSession = vi.mocked(useSession);
const baseSession = {
  sessionId: "11111111-1111-4111-8111-111111111111", participantId: "22222222-2222-4222-8222-222222222222",
  role: "Creator" as const, permission: "Approved" as const, status: "Connecting" as const,
  revision: 2, pendingParticipantId: null, createdAt: "2030-01-01T00:00:00Z", pairingCode: null,
  pairingCodeExpiresAt: null, reconciliationRequired: false, terminalStatus: null, recovery: null, recoveryRetryEligible: false,
};
const recoveryCycle = (status: RecoveryCycleStatusResponse["status"]): RecoveryCycleStatusResponse => ({
  cycleId: "33333333-3333-4333-8333-333333333333", purpose: "Transport", status, startedAt: "2030-01-01T00:00:00Z",
  deadlineAt: "2030-01-01T00:02:00Z", passiveDeadlineAt: "2030-01-01T00:00:30Z", replacementDeadlineAt: null,
  replacementUsed: false, replacementEligible: status === "Active", participantTicketIssuancesRemaining: 6,
  cooldownUntil: null, retryEligible: status === "Exhausted", authorizedNegotiationInitiator: null,
});
const sessionState = (status: "AwaitingApproval" | "Connecting" | "Connected" | "Closed" | "Expired" | "Failed", role: "Creator" | "Joiner" = "Creator"): SessionState => ({
  ...createInitialSessionState(), session: { ...baseSession, role, status, terminalStatus: ["Closed", "Expired", "Failed"].includes(status) ? status as "Closed" | "Expired" | "Failed" : null },
});

describe("SessionStatusPanel", () => {
  const refreshStatus = vi.fn<() => Promise<boolean>>();
  const reconnectRealtime = vi.fn<() => Promise<boolean>>();
  const closeSession = vi.fn<() => Promise<boolean>>();
  const reset = vi.fn();
  beforeEach(() => {
    refreshStatus.mockReset().mockResolvedValue(true); reconnectRealtime.mockReset().mockResolvedValue(true); closeSession.mockReset().mockResolvedValue(true); reset.mockReset();
    mockedUseSession.mockReturnValue({ state: createInitialSessionState(), create: vi.fn(), join: vi.fn(), refreshStatus,
      approvePending: vi.fn(), rejectPending: vi.fn(), withdraw: vi.fn(), close: closeSession, reconnectRealtime, reset, dismissOutcome: vi.fn() });
  });

  it("offers explicit recovery for unreconciled session state", async () => {
    const state = sessionState("Connecting");
    state.session!.reconciliationRequired = true;
    render(<SessionStatusPanel state={state} />);
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledOnce());
  });

  it("distinguishes authoritative backend Connected from local peer readiness", () => {
    render(<SessionStatusPanel state={sessionState("Connected")} />);
    expect(screen.getByRole("heading", { name: "Control connection unavailable" })).toBeInTheDocument();
    expect(screen.getByText(/Peer connection: Not started/)).toBeInTheDocument();
    expect(screen.queryByText(/progress/i)).not.toBeInTheDocument();
  });

  it("does not present a backend Connected session as locally healthy after peer failure", () => {
    const state = sessionState("Connected");
    state.webRtc = "failed";
    render(<SessionStatusPanel state={state} />);
    expect(screen.getByRole("heading", { name: "Connection interrupted" })).toBeInTheDocument();
    expect(screen.getByText(/Automatic recovery could not restore the connection/)).toBeInTheDocument();
    expect(screen.getByText(/Peer connection: Peer connection is unavailable; the logical session may remain active/)).toBeInTheDocument();
  });

  it("distinguishes active recovery from an exhausted cycle with an eligible explicit retry", () => {
    const active = sessionState("Connected");
    active.webRtc = "temporarily_interrupted";
    active.session!.recovery = recoveryCycle("Active");
    const { rerender } = render(<SessionStatusPanel state={active} onRetryConnection={vi.fn(async () => true)} />);
    expect(screen.getByRole("heading", { name: "Reconnecting…" })).toBeInTheDocument();
    expect(screen.getByText("Automatic recovery is in progress. Your session remains active.")).toBeInTheDocument();

    const exhausted = sessionState("Connected");
    exhausted.webRtc = "temporarily_interrupted";
    exhausted.session!.recovery = recoveryCycle("Exhausted");
    exhausted.session!.recoveryRetryEligible = true;
    rerender(<SessionStatusPanel state={exhausted} onRetryConnection={vi.fn(async () => true)} />);
    expect(screen.getByRole("heading", { name: "Connection interrupted" })).toBeInTheDocument();
    expect(screen.getByText("Automatic recovery ended. You can retry the connection; your session remains active.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry connection" })).toBeInTheDocument();
  });

  it("offers a fresh eligibility check after exhausted recovery without claiming retry is currently permitted", async () => {
    const state = sessionState("Connected");
    state.webRtc = "temporarily_interrupted";
    state.session!.recovery = recoveryCycle("Exhausted");
    const retry = vi.fn(async () => false);
    render(<SessionStatusPanel state={state} onRetryConnection={retry} />);
    expect(screen.getByText("Automatic recovery ended. Refresh status or retry to check whether the server permits another attempt; your session remains active.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  });

  it("describes temporary peer interruption without claiming automatic recovery is disabled", () => {
    const state = sessionState("Connected");
    state.webRtc = "temporarily_interrupted";
    render(<SessionStatusPanel state={state} />);
    expect(screen.getByText("The peer connection is temporarily interrupted. Your session remains active.")).toBeInTheDocument();
    expect(screen.queryByText(/no automatic reconnection is attempted/i)).not.toBeInTheDocument();
  });

  it("distinguishes status refresh in progress and failure while retaining a manual refresh action", () => {
    const state = sessionState("Connected");
    state.webRtc = "temporarily_interrupted";
    state.statusRead = "checking";
    const { rerender } = render(<SessionStatusPanel state={state} />);
    expect(screen.getByText("Refreshing current session statusâ€¦")).toBeInTheDocument();
    state.statusRead = "failed";
    rerender(<SessionStatusPanel state={state} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Session status could not be refreshed");
    expect(screen.getByRole("button", { name: "Refresh status" })).toBeInTheDocument();
  });

  it("offers SignalR recovery after automatic recovery exhaustion", () => {
    const state = sessionState("Connected");
    state.webRtc = "temporarily_interrupted";
    state.signalR = "recovery_exhausted";
    state.session!.recoveryRetryEligible = false;
    render(<SessionStatusPanel state={state} onRetryConnection={vi.fn(async () => false)} />);
    expect(screen.getByRole("button", { name: "Reconnect live updates" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry connection" })).toBeInTheDocument();
  });

  it("distinguishes local SignalR attempt exhaustion from backend ticket-budget exhaustion", () => {
    const state = sessionState("Connected");
    state.webRtc = "temporarily_interrupted";
    state.signalR = "recovery_exhausted";
    state.signalRRecoveryResult = { kind: "exhausted", reason: "attempt_limit", cycleId: "33333333-3333-4333-8333-333333333333", attempts: 6 };
    const { rerender } = render(<SessionStatusPanel state={state} />);
    expect(screen.getByText(/This browser reached its bounded reconnect attempt limit/)).toBeInTheDocument();
    expect(screen.queryByText(/no connection-ticket issuances remaining/)).not.toBeInTheDocument();

    state.signalRRecoveryResult = { ...state.signalRRecoveryResult, reason: "ticket_budget" };
    rerender(<SessionStatusPanel state={state} />);
    expect(screen.getByText(/server reports that this recovery cycle has no connection-ticket issuances remaining/)).toBeInTheDocument();
    expect(screen.queryByText(/This browser reached its bounded reconnect attempt limit/)).not.toBeInTheDocument();
  });

  it("offers explicit retry only when the authoritative snapshot says it is eligible", async () => {
    const state = sessionState("Connected");
    state.webRtc = "failed";
    state.session!.recoveryRetryEligible = true;
    const retryConnection = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    render(<SessionStatusPanel state={state} onRetryConnection={retryConnection} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(retryConnection).toHaveBeenCalledOnce());
  });

  it("keeps Retry available during required reconciliation so the provider can perform a fresh eligibility read", async () => {
    const state = sessionState("Connected");
    state.webRtc = "failed";
    state.session!.reconciliationRequired = true;
    const retryConnection = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    render(<SessionStatusPanel state={state} onRetryConnection={retryConnection} />);
    fireEvent.click(screen.getByRole("button", { name: "Retry connection" }));
    await waitFor(() => expect(retryConnection).toHaveBeenCalledOnce());
  });

  it("announces recovery status and suppresses repeated retry clicks while the explicit action is pending", async () => {
    const state = sessionState("Connected");
    state.webRtc = "failed";
    state.session!.recoveryRetryEligible = true;
    let finish!: (value: boolean) => void;
    const retryConnection = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    render(<SessionStatusPanel state={state} onRetryConnection={retryConnection} />);
    expect(screen.getByRole("status")).toHaveAttribute("aria-live", "polite");
    const retry = screen.getByRole("button", { name: "Retry connection" });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(retryConnection).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Retrying connection…" })).toBeDisabled();
    finish(true);
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry connection" })).toBeEnabled());
  });

  it("gives terminal state precedence over recovery retry availability", () => {
    const state = sessionState("Closed");
    state.webRtc = "failed";
    state.session!.recoveryRetryEligible = true;
    render(<SessionStatusPanel state={state} onRetryConnection={vi.fn(async () => true)} />);
    expect(screen.getByRole("heading", { name: "Session closed" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry connection" })).not.toBeInTheDocument();
  });

  it.each(["Creator", "Joiner"] as const)("allows the approved %s to end a healthy Connected session and refresh status", async (role) => {
    const state = sessionState("Connected", role);
    state.webRtc = "connected";
    render(<SessionStatusPanel state={state} />);
    expect(screen.getByRole("button", { name: "End session" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(closeSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledOnce());
  });

  it("disables End session while closure is pending and ignores repeated clicks", async () => {
    const state = sessionState("Connected");
    state.webRtc = "connected";
    let completeClose!: (result: boolean) => void;
    closeSession.mockImplementation(() => new Promise((resolve) => { completeClose = resolve; }));
    render(<SessionStatusPanel state={state} />);
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    const pendingButton = screen.getByRole("button", { name: "Ending session…" });
    expect(pendingButton).toBeDisabled();
    fireEvent.click(pendingButton);
    expect(closeSession).toHaveBeenCalledOnce();
    completeClose(true);
    await waitFor(() => expect(screen.getByRole("button", { name: "End session" })).toBeEnabled());
  });

  it("does not expose closure to a pending participant", () => {
    const state = sessionState("AwaitingApproval", "Joiner");
    state.session!.permission = "Pending";
    state.webRtc = "failed";
    render(<SessionStatusPanel state={state} />);
    expect(screen.queryByRole("button", { name: "End session" })).not.toBeInTheDocument();
  });

  it("offers explicit session closure and a clearly local reset during temporary interruption", async () => {
    const state = sessionState("Connected");
    state.webRtc = "temporarily_interrupted";
    render(<SessionStatusPanel state={state} />);
    expect(screen.getByRole("heading", { name: "Connection interrupted" })).toBeInTheDocument();
    expect(screen.getByText(/does not confirm that the server closed the session/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(closeSession).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Reset this interface" }));
    expect(reset).toHaveBeenCalledOnce();
  });

  it.each(["Closed", "Expired", "Failed"] as const)("allows return to start from terminal state %s", (status) => {
    render(<SessionStatusPanel state={sessionState(status)} />);
    fireEvent.click(screen.getByRole("button", { name: "Return to start" }));
    expect(reset).toHaveBeenCalledOnce();
  });
});
