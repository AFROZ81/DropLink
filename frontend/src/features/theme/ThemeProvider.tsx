import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { isThemePreference, THEME_PREFERENCE_STORAGE_KEY, type ResolvedTheme, type ThemePreference } from "./themeContracts";
import { ThemeContext } from "./themeContext";

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState(readStoredPreference);
  const [systemPrefersDark, setSystemPrefersDark] = useState(readSystemPreference);
  const resolvedTheme: ResolvedTheme = preference === "system"
    ? systemPrefersDark ? "dark" : "light"
    : preference;

  const setPreference = useCallback((next: ThemePreference) => {
    if (!isThemePreference(next)) return;
    if (next === "system") setSystemPrefersDark(readSystemPreference());
    setPreferenceState(next);
    try {
      window.localStorage.setItem(THEME_PREFERENCE_STORAGE_KEY, next);
    } catch {
      // The in-memory preference remains usable when browser storage is unavailable.
    }
  }, []);

  useEffect(() => {
    if (preference !== "system" || typeof window.matchMedia !== "function") return;

    let media: MediaQueryList;
    try {
      media = window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return;
    }

    const handleChange = (event: MediaQueryListEvent) => setSystemPrefersDark(event.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", handleChange);
      return () => media.removeEventListener("change", handleChange);
    }

    media.addListener(handleChange);
    return () => media.removeListener(handleChange);
  }, [preference]);

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = resolvedTheme;
    root.dataset.themePreference = preference;
    root.style.colorScheme = resolvedTheme;
    const themeColor = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColor) themeColor.content = resolvedTheme === "dark" ? "#111022" : "#f7f5ff";
  }, [preference, resolvedTheme]);

  const value = useMemo(() => ({ preference, resolvedTheme, setPreference }), [preference, resolvedTheme, setPreference]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

function readStoredPreference(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(THEME_PREFERENCE_STORAGE_KEY);
    if (isThemePreference(stored)) return stored;
    if (stored !== null) window.localStorage.removeItem(THEME_PREFERENCE_STORAGE_KEY);
  } catch {
    // Default to system preference if storage cannot be accessed.
  }
  return "system";
}

function readSystemPreference(): boolean {
  try {
    return typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    return false;
  }
}
