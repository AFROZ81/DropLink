import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletedFileOwner, RECEIVED_FILE_LIMITS } from "./completedFileOwner";
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function add(owner: CompletedFileOwner, transferId: string, size: number, fileName = "x.bin") {
  const token = owner.reserve("session", transferId, size);
  if (!token) return null;
  const blob = new Blob(); Object.defineProperty(blob, "size", { value: size });
  return owner.retainReserved(token, { blob, fileName, size, chunkCount: size === 0 ? 0 : 1 });
}

describe("CompletedFileOwner", () => {
  it("retains multiple verified files with immutable metadata and caller-scoped backend status", () => {
    const owner = new CompletedFileOwner();
    const first = add(owner, "transfer-a", 4, "x.bin"); const second = add(owner, "transfer-b", 4, "x.bin");
    expect(first).not.toBeNull(); expect(second).not.toBe(first);
    expect(owner.getSnapshot().items).toHaveLength(2);
    expect(owner.getSnapshot().items[0]).not.toHaveProperty("blob");
    owner.setBackendStatus("session", "transfer-a", "Completed");
    expect(owner.getSnapshot().items.find((item) => item.transferId === "transfer-a")?.backendStatus).toBe("Completed");
    expect(owner.getSnapshot().items.find((item) => item.transferId === "transfer-b")?.backendStatus).toBe("Pending");
    if (first) owner.remove(first); expect(owner.getSnapshot().items).toHaveLength(1);
    owner.clearAll(); expect(owner.getSnapshot().items).toHaveLength(1); owner.dispose();
  });

  it("enforces the exact file-count, payload, estimated-memory and zero-byte boundaries", () => {
    const owner = new CompletedFileOwner();
    for (let index = 0; index < RECEIVED_FILE_LIMITS.maxFiles; index += 1) expect(add(owner, `t${index}`, 0)).not.toBeNull();
    expect(owner.reserve("session", "sixth", 0)).toBeNull(); owner.dispose();

    const payload = new CompletedFileOwner();
    expect(add(payload, "100", 104_857_600)).not.toBeNull();
    expect(add(payload, "50", 52_428_800)).not.toBeNull();
    expect(payload.reserve("session", "over", 1)).toBeNull(); payload.dispose();

    const estimate = new CompletedFileOwner();
    expect(estimate.reserve("session", "large", 100_000_000)).not.toBeNull();
    expect(estimate.reserve("session", "exact", 34_217_728)).not.toBeNull();
    expect(estimate.reserve("session", "over", 1)).toBeNull();
    estimate.dispose();
  });

  it("supports consecutive synthetic 10 MiB then 100 MiB receive reservations within the aggregate estimate", () => {
    const owner = new CompletedFileOwner();
    expect(add(owner, "ten", 10_485_760, "ten.bin")).not.toBeNull();
    const token = owner.reserve("session", "hundred", 104_857_600, "hundred.bin");
    expect(token).not.toBeNull();
    if (!token) throw new Error("expected 100 MiB reservation");
    const blob = new Blob(); Object.defineProperty(blob, "size", { value: 104_857_600 });
    expect(owner.retainReserved(token, { blob, fileName: "hundred.bin", size: 104_857_600, chunkCount: 6_400 })).not.toBeNull();
    expect(owner.getSnapshot()).toMatchObject({ items: [{ size: 10_485_760 }, { size: 104_857_600 }], retainedBytes: 115_343_360, reservedCount: 0 });
    owner.dispose();
  });

  it("reserves atomically, holds ambiguous capacity, converts once, and releases exact tokens", () => {
    const owner = new CompletedFileOwner();
    const token = owner.reserve("s", "incoming", 10); expect(token).not.toBeNull();
    expect(owner.reserve("s", "incoming", 10)).toBeNull();
    expect(owner.getSnapshot()).toMatchObject({ reservedCount: 1, reservedPayloadBytes: 10, estimatedAssemblyBytes: 40 });
    if (!token) throw new Error("expected reservation");
    const id = owner.retainReserved(token, { blob: new Blob(["1234567890"]), fileName: "same.bin", size: 10, chunkCount: 1 });
    expect(id).not.toBeNull(); expect(owner.getSnapshot()).toMatchObject({ items: [expect.objectContaining({ transferId: "incoming" })], reservedCount: 0, reservedPayloadBytes: 0 });
    expect(owner.releaseReservation(token)).toBe(false);
    expect(owner.getSnapshot().items).toHaveLength(1); owner.dispose();
  });

  it("restores reserved capacity when a terminal caller releases a failed or cancelled receive", () => {
    const owner = new CompletedFileOwner();
    const failed = owner.reserve("session", "failed-transfer", 10);
    const cancelled = owner.reserve("session", "cancelled-transfer", 20);
    expect(owner.getSnapshot()).toMatchObject({ reservedCount: 2, reservedPayloadBytes: 30 });
    expect(failed).not.toBeNull(); expect(cancelled).not.toBeNull();
    expect(owner.releaseReservation(failed!)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ reservedCount: 1, reservedPayloadBytes: 20 });
    expect(owner.releaseReservation(cancelled!)).toBe(true);
    expect(owner.releaseReservation(cancelled!)).toBe(false);
    expect(owner.getSnapshot()).toMatchObject({ reservedCount: 0, reservedPayloadBytes: 0, estimatedAssemblyBytes: 0 });
    expect(owner.canReserve("session", "replacement", 30)).toBe(true);
    owner.dispose();
  });

  it("rejects Blob and declared-size mismatches without consuming the reservation", () => {
    const owner = new CompletedFileOwner(); const token = owner.reserve("s", "t", 3);
    if (!token) throw new Error("expected reservation");
    expect(owner.retainReserved(token, { blob: new Blob(["xx"]), fileName: "x", size: 3, chunkCount: 1 })).toBeNull();
    expect(owner.getSnapshot().reservedCount).toBe(1); owner.dispose();
  });

  it("validates the assembled filename against the exact admission reservation", () => {
    const owner = new CompletedFileOwner(); const token = owner.reserve("s", "t", 1, "expected.bin");
    if (!token) throw new Error("expected reservation");
    expect(owner.retainReserved(token, { blob: new Blob(["x"]), fileName: "other.bin", size: 1, chunkCount: 1 })).toBeNull();
    expect(owner.getSnapshot().reservedCount).toBe(1); owner.dispose();
  });

  it("creates per-entry URLs only on demand, reuses them, and revokes on removal, expiry and disposal", () => {
    vi.useFakeTimers();
    const owner = new CompletedFileOwner(); const id = add(owner, "t", 1);
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:synthetic"); const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    expect(create).not.toHaveBeenCalled(); expect(id).not.toBeNull();
    if (!id) throw new Error("expected entry");
    expect(owner.createDownloadUrl(id)).toBe("blob:synthetic"); expect(owner.createDownloadUrl(id)).toBe("blob:synthetic"); expect(create).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000); expect(revoke).toHaveBeenCalledWith("blob:synthetic");
    expect(owner.createDownloadUrl(id)).toBe("blob:synthetic"); owner.remove(id); expect(revoke).toHaveBeenCalledTimes(2);
    owner.dispose();
  });

  it("clear all preserves active reservations while owner disposal clears both files and reservations", () => {
    const owner = new CompletedFileOwner(); const id = add(owner, "done", 1); const token = owner.reserve("s", "active", 2);
    if (id) owner.setBackendStatus("session", "done", "Completed");
    owner.clearAll(); expect(id).not.toBeNull(); expect(owner.getSnapshot()).toMatchObject({ items: [], reservedCount: 1, reservedPayloadBytes: 2 });
    owner.dispose(); expect(owner.getSnapshot()).toMatchObject({ items: [], reservedCount: 0 });
    expect(token).not.toBeNull();
  });

  it("does not let an obsolete URL expiry revoke a replacement entry URL", () => {
    vi.useFakeTimers(); const owner = new CompletedFileOwner();
    const first = add(owner, "first", 1); if (!first) throw new Error("expected first entry");
    vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:old").mockReturnValueOnce("blob:new");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    expect(owner.createDownloadUrl(first)).toBe("blob:old"); owner.remove(first);
    const second = add(owner, "second", 1); if (!second) throw new Error("expected replacement entry");
    expect(owner.createDownloadUrl(second)).toBe("blob:new");
    vi.advanceTimersByTime(60_000);
    expect(revoke).toHaveBeenCalledWith("blob:old"); expect(revoke).toHaveBeenCalledWith("blob:new");
    owner.dispose();
  });

  it("keeps text and link quotas separate from file slots, reserves zero-byte items, and exposes no content in snapshots", () => {
    const owner = new CompletedFileOwner();
    for (let index = 0; index < RECEIVED_FILE_LIMITS.maxFiles; index += 1) expect(add(owner, `file${index}`, 0)).not.toBeNull();
    const text = owner.reserveTextLink("session", "text", "Text", 0, 0);
    expect(text).not.toBeNull();
    expect(owner.retainTextLinkReserved(text!, { blob: new Blob([]), fileName: "", size: 0, chunkCount: 0, kind: "text", text: "" }, "Completed")).not.toBeNull();
    expect(owner.getSnapshot().items.find((item) => item.transferId === "text")).not.toHaveProperty("text");
    const link = owner.reserveTextLink("session", "link", "Link", 14, 14);
    expect(link).not.toBeNull();
    expect(owner.retainTextLinkReserved(link!, { blob: new Blob(["https://x.test"]), fileName: "", size: 14, chunkCount: 1, kind: "link", text: "https://x.test" }, "Completed")).not.toBeNull();
    expect(owner.getText(owner.getSnapshot().items.find((item) => item.transferId === "text")!.id)).toBe("");
    expect(owner.canReserve("session", "new-file", 0)).toBe(false);
    owner.dispose();
  });

  it("preserves hidden pending entries during Clear all and counts separate text/link capacity", () => {
    const owner = new CompletedFileOwner();
    const pending = owner.reserveTextLink("session", "pending", "Text", 1, 1);
    if (!pending) throw new Error("expected reservation");
    owner.retainTextLinkReserved(pending, { blob: new Blob(["x"]), fileName: "", size: 1, chunkCount: 1, kind: "text", text: "x" }, "Pending");
    owner.clearAll();
    expect(owner.getSnapshot().items).toHaveLength(1);
    expect(owner.getSnapshot()).toMatchObject({ textLinkItems: 1, canReserveAnotherFile: true });
    owner.dispose();
  });

  it("enforces text/link count and aggregate byte quotas with reservations before retention", () => {
    const countOwner = new CompletedFileOwner(); const tokens: string[] = [];
    for (let index = 0; index < 50; index += 1) {
      const token = countOwner.reserveTextLink("s", `count-${index}`, "Text", 0, 0);
      if (!token) throw new Error("expected text reservation"); tokens.push(token);
    }
    expect(countOwner.reserveTextLink("s", "count-over", "Text", 0, 0)).toBeNull();
    expect(countOwner.getSnapshot().textLinkReservedItems).toBe(50);
    countOwner.dispose();

    const bytesOwner = new CompletedFileOwner(); const byteTokens: string[] = [];
    let accepted = 0;
    for (let index = 0; index < 50; index += 1) {
      const token = bytesOwner.reserveTextLink("s", `bytes-${index}`, "Text", 30_000, 10_000);
      if (!token) break; accepted += 30_000; byteTokens.push(token);
    }
    expect(accepted).toBe(1_020_000);
    expect(bytesOwner.reserveTextLink("s", "bytes-exact", "Text", 28_576, 10_000)).not.toBeNull();
    expect(bytesOwner.getSnapshot().textLinkReservedBytes).toBe(1_048_576);
    expect(bytesOwner.reserveTextLink("s", "bytes-over", "Text", 1, 1)).toBeNull();
    bytesOwner.dispose();
  });
});
