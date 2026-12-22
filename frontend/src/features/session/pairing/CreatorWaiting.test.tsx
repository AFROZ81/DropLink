import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createInitialSessionState, type SessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { CreatorWaiting } from "./CreatorWaiting";

vi.mock("../state/useSession", () => ({ useSession: vi.fn() }));
const mockedUseSession = vi.mocked(useSession);
function creatorState(expiresAt: string): SessionState {
  return { ...createInitialSessionState(), session: {
    sessionId: "11111111-1111-4111-8111-111111111111", participantId: "22222222-2222-4222-8222-222222222222",
    role: "Creator", permission: "Approved", status: "WaitingForPeer", revision: 1, pendingParticipantId: null,
    createdAt: "2030-01-01T00:00:00Z", pairingCode: "001234", pairingCodeExpiresAt: expiresAt,
    reconciliationRequired: false, terminalStatus: null,
  } };
}

describe("CreatorWaiting", () => {
  const close = vi.fn<() => Promise<boolean>>();
  const refreshStatus = vi.fn<() => Promise<boolean>>();
  const reconnectRealtime = vi.fn<() => Promise<boolean>>();
  beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
    close.mockReset().mockResolvedValue(true); refreshStatus.mockReset().mockResolvedValue(true); reconnectRealtime.mockReset().mockResolvedValue(true);
    mockedUseSession.mockReturnValue({ state: createInitialSessionState(), create: vi.fn(), join: vi.fn(), refreshStatus,
      approvePending: vi.fn(), rejectPending: vi.fn(), withdraw: vi.fn(), close, reconnectRealtime, reset: vi.fn(), dismissOutcome: vi.fn() });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("shows the server code and copies it without exposing credentials", async () => {
    const state = creatorState("2030-01-01T00:00:10Z");
    render(<CreatorWaiting state={state} />);
    expect(screen.getByLabelText("Pairing code")).toHaveTextContent("001234");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy code" })); await Promise.resolve(); });
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("001234");
    expect(document.body.textContent).not.toContain("credential");
    expect(document.body.textContent).not.toContain("ticket");
  });

  it("uses the absolute expiry after delayed timers and hides the code without changing session state", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    const state = creatorState("2030-01-01T00:00:02Z");
    render(<CreatorWaiting state={state} />);
    expect(screen.getByText(/about 2s/)).toBeInTheDocument();
    expect(screen.getByTitle("DropLink pairing code QR")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3500); });
    expect(screen.queryByText("001234")).not.toBeInTheDocument();
    expect(screen.queryByTitle("DropLink pairing code QR")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy code" })).toBeDisabled();
    expect(state.session?.status).toBe("WaitingForPeer");
    expect(refreshStatus).not.toHaveBeenCalled();
  });

  it("falls back to selectable manual code when clipboard write fails and cleans timers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("blocked"));
    const { unmount } = render(<CreatorWaiting state={creatorState("2030-01-01T00:01:00Z")} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Copy code" })); await Promise.resolve(); });
    expect(screen.getByLabelText("Select pairing code to copy manually")).toHaveValue("001234");
    expect(screen.getByText("Copy was unavailable. Select and copy the code manually.")).toHaveAttribute("role", "status");
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("offers refresh and close actions and controlled SignalR recovery", async () => {
    const state = creatorState("2030-01-01T00:01:00Z");
    state.signalR = "failed";
    render(<CreatorWaiting state={state} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh status" })); });
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledOnce());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Close session" })); });
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Reconnect live updates" })); });
    await waitFor(() => expect(reconnectRealtime).toHaveBeenCalledOnce());
  });
});

