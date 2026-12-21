import type { ThemePreference } from "./themeContracts";
import { useTheme } from "./useTheme";

const themeOptions: ReadonlyArray<{ value: ThemePreference; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

function ThemeIcon({ theme }: { theme: ThemePreference }) {
  if (theme === "light") {
    return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" /></svg>;
  }
  if (theme === "dark") {
    return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20.2 15.3A8.5 8.5 0 0 1 8.7 3.8 8.5 8.5 0 1 0 20.2 15.3Z" /></svg>;
  }
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></svg>;
}

export function ThemeSelector() {
  const { preference, setPreference } = useTheme();

  return (
    <fieldset className="dl-theme-control">
      <legend className="sr-only">Theme preference</legend>
      {themeOptions.map((option) => (
          <label className="dl-theme-option" key={option.value}>
            <input
              className="dl-theme-radio"
              type="radio"
              name="theme-preference"
              value={option.value}
              aria-label={option.label}
              checked={preference === option.value}
              onChange={() => setPreference(option.value)}
            />
            <span className="dl-theme-option__visual">
              <ThemeIcon theme={option.value} />
              <span className="dl-theme-option__text">{option.label}</span>
            </span>
          </label>
      ))}
    </fieldset>
  );
}
