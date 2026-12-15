import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkBackendHealth, type HealthCheckResult } from "./healthCheck";
import BackendHealthStatus from "./BackendHealthStatus";

vi.mock("./healthCheck", () => ({
  checkBackendHealth: vi.fn(),
}));

const checkBackendHealthMock = vi.mocked(checkBackendHealth);

beforeEach(() => {
  checkBackendHealthMock.mockReset();
});

describe("BackendHealthStatus", () => {
  it("starts idle without making an automatic request", () => {
    render(<BackendHealthStatus />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Backend status has not been checked.",
    );
    expect(screen.getByRole("button", { name: "Check backend" })).toBeEnabled();
    expect(checkBackendHealthMock).not.toHaveBeenCalled();
  });

  it("starts a manual check, announces checking, and disables duplicate requests", async () => {
    let resolveCheck: ((result: HealthCheckResult) => void) | undefined;
    checkBackendHealthMock.mockReturnValue(
      new Promise((resolve) => {
        resolveCheck = resolve;
      }),
    );
    render(<BackendHealthStatus />);

    fireEvent.click(screen.getByRole("button", { name: "Check backend" }));

    expect(screen.getByRole("status")).toHaveTextContent("Checking backend...");
    expect(screen.getByRole("button", { name: "Checking..." })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Checking..." }));
    expect(checkBackendHealthMock).toHaveBeenCalledOnce();

    await act(async () => {
      resolveCheck?.({ status: "healthy" });
    });

    expect(screen.getByRole("status")).toHaveTextContent(
      "Backend is available.",
    );
    expect(screen.getByRole("button", { name: "Check backend" })).toBeEnabled();
  });

  it("reports unavailable and allows a successful retry", async () => {
    checkBackendHealthMock
      .mockResolvedValueOnce({ status: "unavailable", reason: "network" })
      .mockResolvedValueOnce({ status: "healthy" });
    render(<BackendHealthStatus />);

    fireEvent.click(screen.getByRole("button", { name: "Check backend" }));
    expect(await screen.findByText(
      "Backend is unavailable. Confirm the local API is running, then retry.",
    )).toHaveAttribute("role", "status");

    fireEvent.click(screen.getByRole("button", { name: "Retry check" }));
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Backend is available.",
      ),
    );
    expect(checkBackendHealthMock).toHaveBeenCalledTimes(2);
  });

  it("allows another manual check after success", async () => {
    checkBackendHealthMock.mockResolvedValue({ status: "healthy" });
    render(<BackendHealthStatus />);

    fireEvent.click(screen.getByRole("button", { name: "Check backend" }));
    await screen.findByText("Backend is available.");
    fireEvent.click(screen.getByRole("button", { name: "Check backend" }));

    await waitFor(() =>
      expect(checkBackendHealthMock).toHaveBeenCalledTimes(2),
    );
  });

  it("aborts the active request when unmounted", () => {
    let requestSignal: AbortSignal | undefined;
    checkBackendHealthMock.mockImplementation((signal) => {
      requestSignal = signal;
      return new Promise((resolve) => {
        signal?.addEventListener(
          "abort",
          () => resolve({ status: "unavailable", reason: "cancelled" }),
          { once: true },
        );
      });
    });
    const { unmount } = render(<BackendHealthStatus />);

    fireEvent.click(screen.getByRole("button", { name: "Check backend" }));
    expect(requestSignal?.aborted).toBe(false);

    unmount();

    expect(requestSignal?.aborted).toBe(true);
  });
});
