import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialSessionState, type SessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { PeerApproval } from "./PeerApproval";

vi.mock("../state/useSession", () => ({ useSession: vi.fn() }));
const mockedUseSession = vi.mocked(useSession);
const pendingId = "33333333-3333-4333-8333-333333333333";
const otherPendingId = "44444444-4444-4444-8444-444444444444";

function approvalState(overrides: Partial<NonNullable<SessionState["session"]>> = {}): SessionState {
  return { ...createInitialSessionState(), session: {
    sessionId: "11111111-1111-4111-8111-111111111111", participantId: "22222222-2222-4222-8222-222222222222",
    role: "Creator", permission: "Approved", status: "AwaitingApproval", revision: 2,
    pendingParticipantId: pendingId, createdAt: "2030-01-01T00:00:00Z", pairingCode: "001234",
    pairingCodeExpiresAt: "2030-01-01T00:05:00Z", reconciliationRequired: false, terminalStatus: null,
    ...overrides,
  } };
}

describe("PeerApproval", () => {
  const approvePending = vi.fn<(id: string) => Promise<boolean>>();
  const rejectPending = vi.fn<(id: string) => Promise<boolean>>();
  const close = vi.fn<() => Promise<boolean>>();
  const refreshStatus = vi.fn<() => Promise<boolean>>();
  beforeEach(() => {
    approvePending.mockReset().mockResolvedValue(true); rejectPending.mockReset().mockResolvedValue(true);
    close.mockReset().mockResolvedValue(true); refreshStatus.mockReset().mockResolvedValue(true);
    mockedUseSession.mockReturnValue({ state: createInitialSessionState(), create: vi.fn(), join: vi.fn(), refreshStatus,
      approvePending, rejectPending, withdraw: vi.fn(), close, reconnectRealtime: vi.fn(), reset: vi.fn(), dismissOutcome: vi.fn() });
  });

  it("shows an incoming request without exposing participant IDs and invokes explicit approval with the captured ID", async () => {
    render(<PeerApproval expectedParticipantId={pendingId} isCurrentRequest signalR="transport_connected" operationPending={false} />);
    expect(screen.getByRole("heading", { name: /Someone entered your pairing code/ })).toHaveAttribute("tabIndex", "-1");
    expect(screen.getByText(/not been independently identified/)).toBeInTheDocument();
    expect(screen.queryByText(/countdown|expires in/i)).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(pendingId);
    expect(approvePending).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Approve connection" }));
    await waitFor(() => expect(approvePending).toHaveBeenCalledWith(pendingId));
    expect(rejectPending).not.toHaveBeenCalled();
  });

  it("submits rejection only when selected and has operation-specific busy and error feedback", async () => {
    let finish!: (result: boolean) => void;
    rejectPending.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<PeerApproval expectedParticipantId={pendingId} isCurrentRequest signalR="transport_connected" operationPending={false} />);
    const reject = screen.getByRole("button", { name: "Reject request" });
    fireEvent.click(reject);
    expect(screen.getByRole("button", { name: "Rejecting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Approve connection" })).toBeDisabled();
    await act(async () => { finish(false); });
    expect(await screen.findByRole("alert")).toHaveTextContent("request may have changed");
    expect(rejectPending).toHaveBeenCalledWith(pendingId);
    expect(approvePending).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "wrong role", overrides: { role: "Joiner" as const } },
    { reason: "wrong lifecycle", overrides: { status: "WaitingForPeer" as const } },
    { reason: "unreconciled state", overrides: { reconciliationRequired: true } },
    { reason: "replaced participant", overrides: { pendingParticipantId: otherPendingId } },
  ])("does not render actions for $reason", ({ overrides }) => {
    const state = approvalState(overrides);
    const isCurrentRequest = state.session?.role === "Creator" && state.session.status === "AwaitingApproval" &&
      !state.session.reconciliationRequired && state.session.pendingParticipantId === pendingId;
    const { container } = render(<PeerApproval expectedParticipantId={pendingId} isCurrentRequest={isCurrentRequest} signalR="transport_connected" operationPending={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(approvePending).not.toHaveBeenCalled();
    expect(rejectPending).not.toHaveBeenCalled();
  });

  it("keeps a captured stale request ID from silently targeting a replacement participant", async () => {
    approvePending.mockResolvedValue(false);
    render(<PeerApproval expectedParticipantId={pendingId} isCurrentRequest={false} signalR="transport_connected" operationPending={false} />);
    expect(screen.queryByRole("button", { name: "Approve connection" })).not.toBeInTheDocument();
    expect(approvePending).not.toHaveBeenCalled();
  });
});
