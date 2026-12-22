import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInitialSessionState } from "../model/sessionState";
import { useSession } from "../state/useSession";
import { SessionEntry } from "./SessionEntry";

vi.mock("../state/useSession", () => ({ useSession: vi.fn() }));
const mockedUseSession = vi.mocked(useSession);

describe("SessionEntry", () => {
  const create = vi.fn<() => Promise<boolean>>();
  const join = vi.fn<(code: string) => Promise<boolean>>();
  const dismissOutcome = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("RTCPeerConnection", class TestPeerConnection {});
    create.mockReset().mockResolvedValue(true);
    join.mockReset().mockResolvedValue(true);
    dismissOutcome.mockReset();
    mockedUseSession.mockReturnValue({ state: createInitialSessionState(), create, join,
      refreshStatus: vi.fn(), approvePending: vi.fn(), rejectPending: vi.fn(), withdraw: vi.fn(),
      close: vi.fn(), reconnectRealtime: vi.fn(), reset: vi.fn(), dismissOutcome });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders create and join actions and submits the exact six digit string including leading zeroes", async () => {
    render(<SessionEntry state={createInitialSessionState()} />);
    fireEvent.click(screen.getByRole("button", { name: "Create session" }));
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "001204" } });
    fireEvent.click(screen.getByRole("button", { name: "Join session" }));
    await waitFor(() => expect(join).toHaveBeenCalledWith("001204"));
  });

  it("prefills a supplied code without submitting it", () => {
    render(<SessionEntry state={createInitialSessionState()} initialPairingCode="000007" />);
    expect(screen.getByLabelText("Pairing code")).toHaveValue("000007");
    expect(join).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("explains and blocks creation, joining, and direct form submission when WebRTC is unavailable", () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    render(<SessionEntry state={createInitialSessionState()} />);

    expect(screen.getByRole("alert")).toHaveTextContent(/WebRTC/);
    expect(screen.getByRole("button", { name: "Create session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Join session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Create session" })).toHaveAccessibleDescription(/WebRTC/);
    expect(screen.getByRole("button", { name: "Join session" })).toHaveAccessibleDescription(/WebRTC/);

    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "001234" } });
    fireEvent.submit(screen.getByLabelText("Pairing code").closest("form")!);

    expect(create).not.toHaveBeenCalled();
    expect(join).not.toHaveBeenCalled();
  });

  it("blocks session entry when Fetch is unavailable", () => {
    vi.stubGlobal("fetch", undefined);
    render(<SessionEntry state={createInitialSessionState()} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/Fetch requests/);
    expect(screen.getByRole("button", { name: "Create session" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Join session" })).toBeDisabled();
  });

  it("does not block session entry when only the optional File constructor is unavailable", () => {
    vi.stubGlobal("File", undefined);
    render(<SessionEntry state={createInitialSessionState()} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create session" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Join session" })).toBeEnabled();
  });

  it.each(["12345", "1234567", "12a456", "１２３４５６"]) ("rejects invalid code %s accessibly", (value) => {
    render(<SessionEntry state={createInitialSessionState()} />);
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Join session" }));
    expect(screen.getByRole("alert")).toHaveTextContent("all six digits");
    expect(join).not.toHaveBeenCalled();
  });

  it("supports Enter submission and prevents conflicting duplicate submissions while busy", async () => {
    let finish!: (value: boolean) => void;
    create.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<SessionEntry state={createInitialSessionState()} />);
    const createButton = screen.getByRole("button", { name: "Create session" });
    fireEvent.click(createButton);
    expect(createButton).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "000007" } });
    fireEvent.submit(screen.getByLabelText("Pairing code").closest("form")!);
    expect(join).not.toHaveBeenCalled();
    finish(true);
    await waitFor(() => expect(createButton).toBeEnabled());
    fireEvent.change(screen.getByLabelText("Pairing code"), { target: { value: "000007" } });
    fireEvent.submit(screen.getByLabelText("Pairing code").closest("form")!);
    await waitFor(() => expect(join).toHaveBeenCalledWith("000007"));
  });

  it("shows safe actionable provider errors without backend details", () => {
    const state = { ...createInitialSessionState(), error: "session_unavailable" as const };
    render(<SessionEntry state={state} />);
    expect(screen.getByRole("alert")).toHaveTextContent("no longer available");
    expect(screen.queryByText(/credential|ticket|internal stack/i)).not.toBeInTheDocument();
  });

  it("shows rounded Retry-After guidance and safely falls back when it is absent or invalid", () => {
    const rateLimited = { ...createInitialSessionState(), error: "rate_limited" as const, errorStatus: 429, retryAfterMs: 1501, errorOperation: "join" as const };
    const { unmount, rerender } = render(<SessionEntry state={rateLimited} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Wait about 2 seconds");
    for (const retryAfterMs of [null, 0, Number.NaN]) {
      rerender(<SessionEntry state={{ ...rateLimited, retryAfterMs }} />);
      expect(screen.getByRole("alert")).toHaveTextContent("Wait a little before trying again");
    }
    unmount();
  });

  it("does not present caller cancellation as an error", () => {
    render(<SessionEntry state={{ ...createInitialSessionState(), error: "caller_cancelled", errorOperation: "join" }} />);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/failed|error/i);
  });

  it("shows and explicitly dismisses a safe outcome without exposing session details", () => {
    const state = { ...createInitialSessionState(), outcome: "approval_expired" as const };
    render(<SessionEntry state={state} />);
    expect(screen.getByRole("status")).toHaveTextContent("request expired before approval");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss session notice" }));
    expect(dismissOutcome).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("participantId");
    expect(document.body.textContent).not.toContain("credential");
  });

  it("uses a generic safe message when the session ending reason is unavailable", () => {
    const state = { ...createInitialSessionState(), outcome: "session_unavailable" as const };
    render(<SessionEntry state={state} />);
    expect(screen.getByRole("status")).toHaveTextContent("session is no longer available");
    expect(document.body.textContent).not.toMatch(/because .*|specific failure reason/i);
  });
});
