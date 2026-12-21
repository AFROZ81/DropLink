import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkHint } from "./NetworkHint";

describe("NetworkHint", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("reports browser offline as a hint rather than service status", () => {
    vi.stubGlobal("navigator", { onLine: false });
    render(<NetworkHint />);
    expect(screen.getByRole("status")).toHaveTextContent(/Browser reports offline/);
    expect(screen.getByRole("status")).toHaveTextContent(/availability are unknown/);
  });
  it("updates passively when browser online state changes", () => {
    vi.stubGlobal("navigator", { onLine: true });
    render(<NetworkHint />);
    expect(screen.getByRole("status")).toHaveTextContent(/Browser reports online/);
    fireEvent(window, new Event("offline"));
    expect(screen.getByRole("status")).toHaveTextContent(/Browser reports offline/);
    fireEvent(window, new Event("online"));
    expect(screen.getByRole("status")).toHaveTextContent(/Browser reports online/);
  });
});
