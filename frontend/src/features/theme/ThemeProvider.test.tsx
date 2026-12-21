import { act, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThemeProvider } from "./ThemeProvider";
import { THEME_PREFERENCE_STORAGE_KEY } from "./themeContracts";
import { useTheme } from "./useTheme";
import { ThemeSelector } from "./ThemeSelector";

function ThemeHarness({ onMount }: { onMount?: () => void }) {
  const { preference, resolvedTheme } = useTheme();
  useEffect(() => { onMount?.(); }, [onMount]);
  return <>
    <ThemeSelector />
    <p data-testid="theme-state">{preference}:{resolvedTheme}</p>
  </>;
}

describe("ThemeProvider", () => {
  let mediaMatches = false;
  let mediaListener: ((event: MediaQueryListEvent) => void) | null = null;
  let addListener: ReturnType<typeof vi.fn>;
  let removeListener: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.localStorage.clear();
    mediaMatches = false;
    mediaListener = null;
    addListener = vi.fn((_type: "change", listener: (event: MediaQueryListEvent) => void) => { mediaListener = listener; });
    removeListener = vi.fn((_type: "change", listener: (event: MediaQueryListEvent) => void) => {
      if (mediaListener === listener) mediaListener = null;
    });
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: mediaMatches, addEventListener: addListener, removeEventListener: removeListener })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-theme-preference");
    document.documentElement.style.removeProperty("color-scheme");
  });

  it("defaults to system preference and resolves the current OS theme", () => {
    mediaMatches = true;
    render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    expect(screen.getByTestId("theme-state")).toHaveTextContent("system:dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
    expect(document.documentElement).toHaveAttribute("data-theme-preference", "system");
  });

  it.each([
    ["light", "light:light"],
    ["dark", "dark:dark"],
    ["system", "system:light"],
  ])("loads the stored %s preference", (preference, expected) => {
    window.localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, preference);
    render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    expect(screen.getByTestId("theme-state")).toHaveTextContent(expected);
  });

  it("falls back to system and removes an invalid stored preference", () => {
    window.localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, "purple");
    render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    expect(screen.getByTestId("theme-state")).toHaveTextContent("system:light");
    expect(window.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY)).toBeNull();
  });

  it("continues with system preference when local storage access throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("storage unavailable"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
    render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect(screen.getByTestId("theme-state")).toHaveTextContent("dark:dark");
    expect(document.documentElement).toHaveAttribute("data-theme", "dark");
  });

  it("changes with the OS only in system mode and removes its listener", () => {
    const { unmount } = render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    const event = new Event("change") as MediaQueryListEvent;
    Object.defineProperty(event, "matches", { value: true });
    act(() => mediaListener?.(event));
    expect(screen.getByTestId("theme-state")).toHaveTextContent("system:dark");
    fireEvent.click(screen.getByRole("radio", { name: "Light" }));
    expect(removeListener).toHaveBeenCalledOnce();
    expect(mediaListener).toBeNull();
    expect(addListener).toHaveBeenCalledOnce();
    unmount();
  });

  it("does not subscribe to OS changes for a fixed preference", () => {
    window.localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, "dark");
    render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    expect(addListener).not.toHaveBeenCalled();
  });

  it("persists selection and does not remount its existing child subtree", () => {
    const onMount = vi.fn();
    render(<ThemeProvider><ThemeHarness onMount={onMount} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    expect(window.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY)).toBe("dark");
    expect(onMount).toHaveBeenCalledOnce();
  });

  it("keeps the session provider subtree mounted while changing themes", () => {
    const onMount = vi.fn();
    render(<ThemeProvider><ThemeHarness onMount={onMount} /></ThemeProvider>);
    fireEvent.click(screen.getByRole("radio", { name: "Dark" }));
    fireEvent.click(screen.getByRole("radio", { name: "System" }));
    expect(onMount).toHaveBeenCalledOnce();
  });

  it("provides an accessible native radio group with named options and keyboard focus", () => {
    render(<ThemeProvider><ThemeHarness /></ThemeProvider>);
    const group = screen.getByRole("group", { name: "Theme preference" });
    const system = screen.getByRole("radio", { name: "System" });
    system.focus();
    expect(system).toHaveFocus();
    expect(system).toBeChecked();
    expect(group).toContainElement(screen.getByRole("radio", { name: "Light" }));
    expect(group).toContainElement(screen.getByRole("radio", { name: "Dark" }));
    fireEvent.click(screen.getByRole("radio", { name: "Light" }));
    expect(screen.getByRole("radio", { name: "Light" })).toBeChecked();
    expect(screen.getByTestId("theme-state")).toHaveTextContent("light:light");
  });
});
