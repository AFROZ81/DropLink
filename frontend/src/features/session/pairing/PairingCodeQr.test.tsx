import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PairingCodeQr } from "./PairingCodeQr";

vi.mock("qrcode.react", () => ({ QRCodeSVG: ({ value, marginSize, ...props }: { value: string; marginSize: number; title: string; "aria-labelledby": string }) =>
  <svg {...props} data-value={value} data-margin={marginSize} /> }));

describe("PairingCodeQr", () => {
  it("renders an accessible SVG with four-module margin and exact code URL", () => {
    window.history.replaceState(null, "", "/");
    render(<PairingCodeQr code="001234" />);
    const svg = screen.getByTitle("DropLink pairing code QR");
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg).toHaveAttribute("data-value", `${window.location.origin}/#join=001234`);
    expect(svg).toHaveAttribute("data-margin", "4");
    expect(screen.getByText(/Scan with your other device/)).toBeInTheDocument();
  });

  it("explains that loopback QR URLs are not reachable from another physical device", () => {
    window.history.replaceState(null, "", "/");
    render(<PairingCodeQr code="000001" />);
    expect(screen.getByText(/cannot reach it/)).toBeInTheDocument();
  });
});
