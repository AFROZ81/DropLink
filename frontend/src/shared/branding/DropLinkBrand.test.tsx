import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DropLinkBrand } from "./DropLinkBrand";

describe("DropLinkBrand", () => {
  it("provides an accessible non-interactive brand heading and named SVG mark", () => {
    render(<DropLinkBrand />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "DropLink" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Interconnected links" })).toBeInTheDocument();
  });
});
