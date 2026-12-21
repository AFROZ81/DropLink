/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Droppy } from "./Droppy";
import { droppyPresentations, droppyPresetNames } from "./droppyPresentation";
import { DroppyPreview } from "./preview/DroppyPreview";

describe("Droppy vector presentations", () => {
  it("provides all 13 curated presentation presets without adding lifecycle states", () => {
    expect(droppyPresetNames).toEqual([
      "welcome", "waiting", "approval", "connecting", "connected", "sending", "receiving",
      "finalizing", "completed", "cancelled", "concerned", "offline", "neutral",
    ]);
    expect(Object.keys(droppyPresentations)).toHaveLength(13);
  });

  it.each(droppyPresetNames)("renders the shared character geometry for %s with its curated pose", (preset) => {
    const { container } = render(<Droppy preset={preset} />);
    const svg = container.querySelector("svg");
    expect(svg).toHaveAttribute("viewBox", "0 0 400 460");
    expect(svg).toHaveAttribute("preserveAspectRatio", "xMidYMid meet");
    expect(svg).toHaveAttribute("data-preset", preset);
    expect(svg).toHaveAttribute("data-expression", droppyPresentations[preset].expression);
    expect(svg).toHaveAttribute("data-pose", droppyPresentations[preset].pose);
    expect(svg).toHaveAttribute("data-motion", preset === "welcome" ? "still" : droppyPresentations[preset].motion);
    expect(svg?.querySelector(".droppy-head")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-body")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-scarf")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-emblem")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-thruster")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-shoulder-left .droppy-joint-core")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-elbow-right .droppy-joint-core")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-hand-left .droppy-finger-seams")).toBeInTheDocument();
    expect(svg?.querySelector(preset === "welcome" ? ".droppy-hand-thumbs .droppy-thumb" : ".droppy-standard-arms")).toBeInTheDocument();
    expect(svg?.querySelectorAll(".droppy-accessory")).toHaveLength(droppyPresentations[preset].accessories.length);
    if (preset === "welcome") expect(svg?.querySelectorAll("*").length).toBeLessThanOrEqual(330);
    for (const accessory of droppyPresentations[preset].accessories) {
      expect(svg?.querySelector(`.droppy-accessory-${accessory}`)).toBeInTheDocument();
    }
  });

  it.each(droppyPresetNames)("keeps both arm rigs attached through nested local joints for %s", (preset) => {
    const { container } = render(<Droppy preset={preset} />);
    const svg = container.querySelector("svg")!;
    expect(svg.querySelectorAll(".droppy-shoulder-anchor")).toHaveLength(2);
    expect(svg.querySelectorAll(".droppy-elbow-anchor")).toHaveLength(2);
    expect(svg.querySelectorAll(".droppy-wrist-anchor")).toHaveLength(2);

    // Use direct-child checks rather than only descendant selectors: a sibling joint is not a rig.
    function child(parent: Element, className: string): Element {
      const match = Array.from(parent.children).find((node) => node.classList.contains(className));
      expect(match).toBeDefined();
      return match!;
    }

    for (const side of ["left", "right"]) {
      const arm = svg.querySelector(`.droppy-arm-${side}`)!;
      const shoulder = arm.parentElement!;
      const upper = child(arm, `droppy-upperarm-${side}`);
      const elbow = child(upper, "droppy-elbow-anchor");
      const forearm = child(elbow, `droppy-forearm-${side}`);
      const wrist = child(forearm, "droppy-wrist-anchor");
      const hand = child(wrist, `droppy-hand-${side}`);

      expect(shoulder).toHaveClass("droppy-shoulder-anchor");
      for (const anchor of [shoulder, elbow, wrist]) {
        expect(anchor.getAttribute("transform")).toMatch(/^translate\(-?\d+ -?\d+\)$/u);
      }
      for (const moving of [arm, upper, forearm, hand]) {
        expect(moving).not.toHaveAttribute("transform");
      }
      expect(child(arm, `droppy-shoulder-${side}`).querySelector(".droppy-joint-core")).toBeInTheDocument();
      expect(child(elbow, `droppy-elbow-${side}`).querySelector(".droppy-joint-core")).toBeInTheDocument();
      expect(child(wrist, `droppy-wrist-${side}`)).toBeInTheDocument();
      expect(hand.querySelector(".droppy-finger-seams")).toBeInTheDocument();
    }
  });

  it("uses a shared local rotation origin and preserves fixed anchor translations", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/droppy/droppy.css"), "utf8");
    expect(css).toMatch(/\.droppy-arm,\s*\.droppy-upperarm,\s*\.droppy-forearm,\s*\.droppy-hand\s*\{\s*transform-box: view-box;\s*transform-origin: 0px 0px;\s*\}/u);
    expect(css).not.toMatch(/\.droppy-arm-(?:left|right)\s*\{[^}]*transform-origin:/u);
    expect(css).not.toMatch(/\.droppy-(?:shoulder|elbow|wrist)-anchor\s*\{/u);
    expect(css).not.toMatch(/\.droppy-arm-(?:left|right)\s*\{[^}]*translate/u);
    expect(css).toContain('[data-motion="float"] .droppy-character');
    expect(css).not.toContain('[data-motion="float"] .droppy-body');
    const wave = css.match(/@keyframes droppy-wave[^\n]*/u)?.[0];
    expect(wave).toBeDefined();
    expect(wave).not.toContain("translate");
  });

  it("keeps finalizing free of a success mark and cancellation visually neutral", () => {
    expect(droppyPresentations.finalizing.accessories).not.toContain("check");
    expect(droppyPresentations.cancelled.expression).toBe("neutral");
    expect(droppyPresentations.cancelled.motion).toBe("still");
  });

  it("reconstructs the Welcome face, ear modules, antenna orb and two reference gestures", () => {
    const { container } = render(<Droppy preset="welcome" />);
    const svg = container.querySelector("svg");
    expect(svg?.querySelector(".droppy-antenna circle")).toBeInTheDocument();
    expect(svg?.querySelectorAll(".droppy-ear-module-front")).toHaveLength(2);
    expect(svg?.querySelectorAll(".droppy-eye-smile")).toHaveLength(2);
    expect(svg?.querySelector(".droppy-smile-open")).toBeInTheDocument();
    expect(svg?.querySelector(".droppy-smile-open path[fill='#ed5acb']")).toBeInTheDocument();
    expect(svg?.querySelectorAll(".droppy-fist-fingers .droppy-finger-one, .droppy-fist-fingers .droppy-finger-two, .droppy-fist-fingers .droppy-finger-three")).toHaveLength(3);
    expect(svg?.querySelector(".droppy-hand-open .droppy-open-fingers")).toBeInTheDocument();
    expect(droppyPresentations.welcome.motion).toBe("still");
  });

  it("uses unique definition IDs and valid internal gradient references across instances", () => {
    const { container } = render(<><Droppy preset="welcome" /><Droppy preset="receiving" /></>);
    const ids = [...container.querySelectorAll("[id]")].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    const idSet = new Set(ids);
    for (const element of container.querySelectorAll("svg *")) {
      for (const attribute of element.getAttributeNames()) {
        const value = element.getAttribute(attribute) ?? "";
        for (const [, referencedId] of value.matchAll(/url\(#([^)]+)\)/gu)) expect(idSet.has(referencedId!)).toBe(true);
      }
    }
  });

  it("supports decorative and meaningfully labelled accessibility modes", () => {
    const { rerender, container } = render(<Droppy preset="welcome" />);
    expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    rerender(<Droppy preset="welcome" accessibility={{ mode: "meaningful", label: "Droppy welcomes the visitor" }} />);
    expect(screen.getByRole("img", { name: "Droppy welcomes the visitor" })).toBeInTheDocument();
  });

  it("preserves SVG identity through ordinary rerenders and changes motion only with presentation", () => {
    const { rerender, container } = render(<Droppy preset="welcome" />);
    const first = container.querySelector("svg");
    const id = first?.querySelector("linearGradient")?.id;
    rerender(<Droppy preset="welcome" className="host-class" />);
    expect(container.querySelector("svg")).toBe(first);
    expect(container.querySelector("linearGradient")?.id).toBe(id);
    expect(container.querySelector("svg")).toHaveAttribute("data-motion", "still");
    expect(container.querySelector("svg")).toHaveAttribute("data-pose", "welcome");
    rerender(<Droppy preset="connected" className="host-class" />);
    expect(container.querySelector("svg")).toHaveAttribute("data-motion", "celebrate");
  });

  it("includes reduced-motion stylesheet rules and finite non-looping keyframe behavior", () => {
    const css = readFileSync(resolve(process.cwd(), "src/features/droppy/droppy.css"), "utf8");
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("animation-iteration-count: 1 !important");
    expect(css).not.toMatch(/animation(?:-iteration-count)?\s*:[^;]*infinite/iu);
    expect(css).toContain("@keyframes droppy-wave");
    expect(css).toContain("@keyframes droppy-parcel-receive");
    expect(css).toContain("data-replay-key=\"0\"");
    for (const presentation of Object.values(droppyPresentations)) {
      expect(["entrance", "wave", "float", "connect", "send", "receive", "finalize", "celebrate", "concern", "still"]).toContain(presentation.motion);
    }
    expect(droppyPresentations.cancelled.motion).toBe("still");
    expect(droppyPresentations.neutral.motion).toBe("still");
  });

  it("uses only vector geometry with no external artwork or raster embedding", () => {
    const { container } = render(<Droppy preset="connected" />);
    expect(container.querySelector("image, foreignObject, iframe")).toBeNull();
    expect(container.querySelector("svg image")).toBeNull();
    for (const element of container.querySelectorAll("svg *")) {
      for (const attribute of element.getAttributeNames()) {
        const value = element.getAttribute(attribute) ?? "";
        expect(value).not.toMatch(/(?:\.png|\.jpe?g|\.webp|data:image|https?:\/\/)/iu);
      }
    }
  });
});

describe("isolated Droppy playground", () => {
  it("exposes the preset, theme, size, replay, reduced-motion and multiple-instance controls", () => {
    render(<DroppyPreview />);
    expect(screen.getByText("Visual demo — no session or transfer state")).toBeInTheDocument();
    for (const preset of droppyPresetNames) expect(screen.getByRole("button", { name: capitalize(preset) })).toBeInTheDocument();

    const stage = screen.getByRole("region", { name: "Droppy character preview" });
    const mainSvg = within(stage).getByRole("img", { name: "Droppy in the welcome illustration pose" });
    fireEvent.click(screen.getByRole("button", { name: "Completed" }));
    expect(within(stage).getByRole("img", { name: "Droppy in the completed illustration pose" })).toHaveAttribute("data-preset", "completed");
    fireEvent.click(screen.getByRole("button", { name: "Midnight" }));
    expect(screen.getByRole("main")).toHaveAttribute("data-theme", "midnight");
    fireEvent.click(screen.getByRole("button", { name: "Replay animation" }));
    expect(within(stage).getByRole("img", { name: "Droppy in the completed illustration pose" })).toHaveAttribute("data-replay-key", "1");
    fireEvent.click(screen.getByLabelText("Demonstrate reduced motion"));
    expect(screen.getByRole("main")).toHaveAttribute("data-demo-reduced", "true");
    fireEvent.click(screen.getByLabelText("Show a second instance"));
    expect(within(stage).getAllByRole("img")).toHaveLength(2);
    expect(mainSvg).not.toBeNull();
    expect(screen.getByLabelText("Character size")).toBeInTheDocument();
  });
});

function capitalize(value: string): string { return value[0]!.toUpperCase() + value.slice(1); }
