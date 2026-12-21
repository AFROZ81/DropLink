import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { DropLinkBrand } from "./DropLinkBrand";

describe("DropLinkBrand", () => {
  it("provides a named home link and accessible SVG mark", () => {
    render(<DropLinkBrand />);
    expect(screen.getByRole("link", { name: "DropLink home" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "DropLink" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Interconnected links" })).toBeInTheDocument();
  });
});
