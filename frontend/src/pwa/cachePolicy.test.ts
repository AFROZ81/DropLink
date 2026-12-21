import { describe, expect, it } from "vitest";
import { isEligibleAppNavigation, isEligibleShellAsset, requiredShellPaths } from "./cachePolicy";

const origin = "https://droplink.example";
const assets = [...requiredShellPaths, "/assets/app-a1.js"];

describe("PWA cache policy", () => {
  it("permits only exact same-origin GET shell assets without query or credentials", () => {
    expect(isEligibleShellAsset(new Request(`${origin}/assets/app-a1.js`), origin, assets)).toBe(true);
    for (const url of [`${origin}/api/sessions`, `${origin}/health`, `${origin}/hubs/session`, `${origin}/assets/app-a1.js?ticket=x`, "https://other.example/app.js", `${origin}/unknown`])
      expect(isEligibleShellAsset(new Request(url), origin, assets)).toBe(false);
    expect(isEligibleShellAsset(new Request(`${origin}/assets/app-a1.js`, { headers: { Authorization: "Bearer synthetic" } }), origin, assets)).toBe(false);
    expect(isEligibleShellAsset(new Request(`${origin}/assets/app-a1.js`, { method: "POST" }), origin, assets)).toBe(false);
  });
  it("restricts offline navigation fallback to exact clean application entry paths", () => {
    const nav = (url: string) => ({ url, method: "GET", mode: "navigate", headers: new Headers() }) as Request;
    expect(isEligibleAppNavigation(nav(`${origin}/`), origin)).toBe(true);
    for (const url of [`${origin}/api/sessions`, `${origin}/health`, `${origin}/hubs/session`, `${origin}/other`, `${origin}/?code=123456`])
      expect(isEligibleAppNavigation(nav(url), origin)).toBe(false);
  });
});
