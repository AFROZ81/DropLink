import { describe, expect, it } from "vitest";
import { SessionCredentialOwner } from "./sessionCredentialOwner";

describe("SessionCredentialOwner", () => {
  it("binds access to the matching session and participant", async () => {
    const owner = new SessionCredentialOwner();
    owner.set({ sessionId: "s1", participantId: "p1", credential: "secret-one" });
    expect(await owner.use("s2", "p1", async () => "used")).toBeNull();
    expect(await owner.use("s1", "p2", async () => "used")).toBeNull();
    expect(await owner.use("s1", "p1", async (credential) => credential)).toBe("secret-one");
  });

  it("replaces and clears bindings without exposing them through enumeration or JSON", () => {
    const owner = new SessionCredentialOwner();
    owner.set({ sessionId: "s1", participantId: "p1", credential: "secret-one" });
    owner.set({ sessionId: "s2", participantId: "p2", credential: "secret-two" });
    expect(owner.hasBinding("s1", "p1")).toBe(false);
    expect(owner.hasBinding("s2", "p2")).toBe(true);
    expect(JSON.stringify(owner)).not.toContain("secret-two");
    owner.clear();
    expect(owner.hasBinding("s2", "p2")).toBe(false);
  });

  it("does not make an in-flight use callback recreate a cleared binding", async () => {
    const owner = new SessionCredentialOwner();
    owner.set({ sessionId: "s", participantId: "p", credential: "secret" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const use = owner.use("s", "p", async (credential) => { await gate; return credential; });
    owner.clear();
    release();
    expect(await use).toBe("secret");
    expect(owner.hasBinding("s", "p")).toBe(false);
  });
});
