import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import App from "./App";

describe("App", () => {
  it("renders the DropLink heading and tagline", () => {
    render(<App />);

    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "DropLink",
      }),
    ).toBeInTheDocument();

    expect(screen.getByText("Connect. Share. Done.")).toBeInTheDocument();
  });
});
