import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Alert } from "./Alert";
import { Button } from "./Button";
import { ProgressIndicator } from "./ProgressIndicator";
import { StatusIndicator } from "./StatusIndicator";

describe("shared visual primitives", () => {
  it("uses a native button and exposes pending state while preventing repeated activation", () => {
    const onClick = vi.fn();
    render(<Button pending onClick={onClick}>Saving</Button>);
    const button = screen.getByRole("button", { name: "Saving" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("preserves the caller-selected alert role and tone", () => {
    render(<Alert role="alert" tone="error">A safe error message</Alert>);
    expect(screen.getByRole("alert")).toHaveTextContent("A safe error message");
    expect(screen.getByRole("alert")).toHaveClass("dl-alert--error");
  });

  it("communicates status in text as well as visual tone", () => {
    render(<StatusIndicator tone="success" label="Backend available" />);
    expect(screen.getByText("Backend available")).toBeVisible();
    expect(screen.getByText("Backend available").previousElementSibling).toHaveAttribute("aria-hidden", "true");
  });

  it("clamps accessible progress to its declared range", () => {
    render(<ProgressIndicator label="Transfer progress" value={140} max={100} />);
    expect(screen.getByRole("progressbar", { name: "Transfer progress" })).toHaveAttribute("aria-valuenow", "100");
  });
});
