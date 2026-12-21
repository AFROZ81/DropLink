(() => {
  const storageKey = "droplink.theme.v1";
  let preference = "system";

  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === "light" || stored === "dark" || stored === "system") {
      preference = stored;
    } else if (stored !== null) {
      window.localStorage.removeItem(storageKey);
    }
  } catch {
    // Fall back to the system setting when storage is unavailable.
  }

  let prefersDark = false;
  try {
    prefersDark = typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch {
    // Light is the safe default when system preference cannot be read.
  }

  const resolved = preference === "system" ? (prefersDark ? "dark" : "light") : preference;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themePreference = preference;
  root.style.colorScheme = resolved;
  const themeColor = document.querySelector('meta[name="theme-color"]');
  if (themeColor) themeColor.setAttribute("content", resolved === "dark" ? "#111022" : "#f7f5ff");
})();
