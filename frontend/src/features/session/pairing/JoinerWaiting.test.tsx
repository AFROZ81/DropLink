import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialSessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { JoinerWaiting } from "./JoinerWaiting";

vi.mock("../state/useSession", () => ({ useSession: vi.fn() }));
const mockedUseSession = vi.mocked(useSession);

describe("JoinerWaiting", () => {
  const withdraw = vi.fn<() => Promise<boolean>>();
  const refreshStatus = vi.fn<() => Promise<boolean>>();
  const reconnectRealtime = vi.fn<() => Promise<boolean>>();
  beforeEach(() => {
    withdraw.mockReset().mockResolvedValue(true); refreshStatus.mockReset().mockResolvedValue(true); reconnectRealtime.mockReset().mockResolvedValue(true);
    mockedUseSession.mockReturnValue({ state: createInitialSessionState(), create: vi.fn(), join: vi.fn(), refreshStatus,
      approvePending: vi.fn(), rejectPending: vi.fn(), withdraw, close: vi.fn(), reconnectRealtime, reset: vi.fn(), dismissOutcome: vi.fn() });
  });

  it("explains approval without claiming peer connectivity and permits withdrawal", async () => {
    render(<JoinerWaiting state={createInitialSessionState()} />);
    expect(screen.getByRole("heading", { name: "Waiting for creator approval" })).toBeInTheDocument();
    expect(screen.getByText(/has not connected the devices/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Withdraw request" }));
    await waitFor(() => expect(withdraw).toHaveBeenCalledOnce());
  });

  it("separates live-update failure from approval state and provides explicit recovery", async () => {
    const state = { ...createInitialSessionState(), signalR: "failed" as const, signalRFailure: "connection_failed" as const };
    render(<JoinerWaiting state={state} />);
    expect(screen.getByRole("heading", { name: "Waiting for creator approval" })).toBeInTheDocument();
    expect(screen.getByText(/Live updates are unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect live updates" }));
    await waitFor(() => expect(reconnectRealtime).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledOnce());
  });
});
