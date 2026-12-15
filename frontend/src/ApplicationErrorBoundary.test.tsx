import { useEffect, useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationErrorBoundary } from "./ApplicationErrorBoundary";
import { SessionProvider } from "./features/session/state/SessionProvider";

const realtimeMock = vi.hoisted(() => ({ stop: vi.fn<() => Promise<boolean>>() }));
vi.mock("./features/session/realtime/sessionRealtimeClient", () => ({
  SessionRealtimeClient: class {
    start() { return Promise.resolve({ connected: false, failure: "connection_failed" }); }
    stop() { return realtimeMock.stop(); }
  },
}));

afterEach(() => { vi.restoreAllMocks(); });

describe("ApplicationErrorBoundary", () => {
  it("shows safe fallback copy and invokes reload only after explicit selection", () => {
    const onReload = vi.fn();
    const renderError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<ApplicationErrorBoundary onReload={onReload}><ThrowImmediately /></ApplicationErrorBoundary>);
    expect(screen.getByRole("heading", { name: "Something unexpected happened" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("cannot continue safely");
    expect(screen.getByRole("button", { name: "Reload page" })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("PRIVATE-EXCEPTION");
    expect(document.body.textContent).not.toMatch(/stack trace|sessionId|credential|ticket/i);
    expect(onReload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    expect(onReload).toHaveBeenCalledOnce();
    renderError.mockRestore();
  });

  it("unmounts the session provider subtree and runs its cleanup after a render failure", async () => {
    realtimeMock.stop.mockReset().mockResolvedValue(true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(<ApplicationErrorBoundary>
      <SessionProvider><ThrowAfterMount /></SessionProvider>
    </ApplicationErrorBoundary>);
    expect(await screen.findByRole("heading", { name: "Something unexpected happened" })).toBeInTheDocument();
    await waitFor(() => expect(realtimeMock.stop).toHaveBeenCalled());
  });
});

function ThrowImmediately(): never {
  throw new Error("PRIVATE-EXCEPTION credential=secret");
}

function ThrowAfterMount() {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setFailed(true), 0);
    return () => window.clearTimeout(timer);
  }, []);
  if (failed) throw new Error("PRIVATE-EXCEPTION sessionId=secret");
  return <p>Session subtree</p>;
}
