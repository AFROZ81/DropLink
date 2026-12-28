import { describe, expect, it, vi } from "vitest";
import { FILE_QUEUE_LIMITS, type FileQueueBinding } from "../model/fileQueueState";
import { FileQueueOwner } from "./fileQueueOwner";

const binding: FileQueueBinding = Object.freeze({
  sessionId: "11111111-1111-4111-8111-111111111111",
  participantId: "33333333-3333-4333-8333-333333333333",
  generation: 4,
});
const staleBinding = { ...binding, generation: 3 };

function file(name = "item.bin", size = 1, type = "", lastModified = 1): File {
  const value = new File([], name, { type, lastModified });
  if (size !== 0) Object.defineProperty(value, "size", { value: size });
  return value;
}
function malformedFile(name: string, size: number, type: string): File {
  return Object.freeze({ name, size, type }) as File;
}
function ownedReference(owner: FileQueueOwner, itemId: string): File | null | undefined {
  return (owner as unknown as { items: Array<{ id: string; file: File | null }> }).items.find((item) => item.id === itemId)?.file;
}
function add(owner: FileQueueOwner, ...files: File[]): readonly string[] {
  const result = owner.add(files, binding);
  if (result.kind !== "added") throw new Error(`synthetic selection rejected: ${result.kind === "rejected" ? result.reason : "duplicates-only"}`);
  return result.itemIds;
}

describe("FileQueueOwner", () => {
  it("starts empty and exposes immutable snapshots without File objects or session credentials", () => {
    const owner = new FileQueueOwner(binding);
    const snapshot = owner.getSnapshot();
    expect(snapshot).toMatchObject({ status: "Empty", itemCount: 0, totalDeclaredBytes: 0, completedCount: 0, unsuccessfulCount: 0 });
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot).not.toHaveProperty("binding");
    expect(snapshot.items).toEqual([]);
  });

  it("atomically adds one or many files while preserving insertion order", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("first.bin", 2), file("second.bin", 3));
    expect(owner.getSnapshot()).toMatchObject({ status: "Ready", itemCount: 2, totalDeclaredBytes: 5, queuedCount: 2 });
    expect(owner.getSnapshot().items.map((item) => [item.id, item.fileName, item.size])).toEqual([[ids[0], "first.bin", 2], [ids[1], "second.bin", 3]]);
    expect(owner.getSnapshot().items[0]).not.toHaveProperty("file");
  });

  it("skips zero-byte duplicates within a selection and counts only unique items", () => {
    const owner = new FileQueueOwner(binding);
    const duplicate = file("same.bin", 0, "", 100);
    const result = owner.add([duplicate, duplicate, duplicate, file("other.bin", 0, "", 101)], binding);
    expect(result).toMatchObject({ kind: "added", skippedDuplicates: 2 });
    if (result.kind !== "added") throw new Error("expected unique files to be added");
    expect(result.itemIds).toHaveLength(2);
    expect(owner.add([file("sixth.bin")], binding)).toMatchObject({ kind: "added" });
    expect(owner.add([file("seventh.bin")], binding)).toMatchObject({ kind: "added" });
    expect(owner.add([file("eighth.bin")], binding)).toMatchObject({ kind: "added" });
    expect(owner.add([file("ninth.bin")], binding)).toEqual({ kind: "rejected", reason: "too_many_items" });
    expect(owner.getSnapshot().itemCount).toBe(FILE_QUEUE_LIMITS.maxItems);
  });

  it("filters duplicates against the existing queue and preserves first-unique input order", () => {
    const owner = new FileQueueOwner(binding);
    const existing = file("existing.bin", 2, "", 100);
    const existingId = add(owner, existing)[0];
    const first = file("same-name.bin", 3, "", 200);
    const laterDifferentSize = file("same-name.bin", 4, "", 200);
    const laterDifferentTime = file("same-name.bin", 3, "", 201);
    const result = owner.add([existing, first, file("same-name.bin", 3, "", 200), laterDifferentSize, laterDifferentTime], binding);
    expect(result).toMatchObject({ kind: "added", skippedDuplicates: 2 });
    expect(owner.getSnapshot().items.map((item) => [item.id, item.fileName, item.size])).toEqual([
      [existingId, "existing.bin", 2],
      [expect.any(String), "same-name.bin", 3],
      [expect.any(String), "same-name.bin", 4],
      [expect.any(String), "same-name.bin", 3],
    ]);
  });

  it("deduplicates before count and aggregate capacity checks", () => {
    const countOwner = new FileQueueOwner(binding);
    const first = file("first.bin", 1, "", 100);
    add(countOwner, first, file("two.bin"), file("three.bin"), file("four.bin"));
    expect(countOwner.add([first, file("fifth.bin")], binding)).toMatchObject({ kind: "added", skippedDuplicates: 1 });
    expect(countOwner.getSnapshot().itemCount).toBe(FILE_QUEUE_LIMITS.maxItems);

    const byteOwner = new FileQueueOwner(binding);
    const largeExisting = file("large.bin", 104_857_600, "", 300);
    add(byteOwner, largeExisting);
    const byteResult = byteOwner.add([largeExisting, file("second-large.bin", 104_857_600, "", 301),
      file("aggregate-edge.bin", 52_428_800, "", 302)], binding);
    expect(byteResult).toMatchObject({ kind: "added", skippedDuplicates: 1 });
    expect(byteOwner.getSnapshot().totalDeclaredBytes).toBe(FILE_QUEUE_LIMITS.maxAggregateBytes);
  });

  it("returns duplicates-only for a full queue without mutation, publication or identity allocation", () => {
    const owner = new FileQueueOwner(binding);
    const files = Array.from({ length: FILE_QUEUE_LIMITS.maxItems }, (_, index) => file(`full-${index}.bin`, 0, "", index + 1));
    add(owner, ...files);
    const before = owner.getSnapshot();
    const listener = vi.fn(); owner.subscribe(listener);
    const uuid = vi.spyOn(crypto, "randomUUID");
    expect(owner.add([files[0]!, files[0]!, files[1]!], binding)).toEqual({ kind: "duplicates-only", skippedDuplicates: 3 });
    expect(owner.getSnapshot()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    expect(uuid).not.toHaveBeenCalled();
    uuid.mockRestore();
  });

  it("rejects mixed duplicate and oversized or malformed unique files atomically", () => {
    const owner = new FileQueueOwner(binding);
    const existing = file("existing.bin", 9, "", 100);
    const [existingId] = add(owner, existing);
    const before = owner.getSnapshot();
    expect(owner.add([existing, file("large.bin", 104_857_601, "", 200)], binding))
      .toEqual({ kind: "rejected", reason: "file_too_large" });
    expect(owner.add([existing, file("good.bin", 1, "", 201), malformedFile("bad.bin", 1, "")], binding))
      .toEqual({ kind: "rejected", reason: "invalid_metadata" });
    expect(owner.getSnapshot()).toBe(before);
    expect(owner.getSnapshot().items.map((item) => item.id)).toEqual([existingId]);
  });

  it("accepts exact individual and aggregate boundaries without allocating file contents", () => {
    const owner = new FileQueueOwner(binding);
    const selected = [file("a.bin", 104_857_600), file("b.bin", 104_857_600), file("c.bin", 52_428_800)];
    expect(selected.reduce((sum, item) => sum + item.size, 0)).toBe(FILE_QUEUE_LIMITS.maxAggregateBytes);
    expect(owner.add(selected, binding).kind).toBe("added");
    expect(owner.getSnapshot().totalDeclaredBytes).toBe(262_144_000);
  });

  it("rejects individual or aggregate overflow by one byte without changing existing items", () => {
    const owner = new FileQueueOwner(binding);
    const initialId = add(owner, file("existing.bin", 7))[0];
    expect(owner.add([file("too-large.bin", 104_857_601)], binding)).toEqual({ kind: "rejected", reason: "file_too_large" });
    expect(owner.add([file("a.bin", 104_857_600), file("b.bin", 104_857_600), file("c.bin", 52_428_801)], binding))
      .toEqual({ kind: "rejected", reason: "aggregate_too_large" });
    expect(owner.getSnapshot()).toMatchObject({ itemCount: 1, totalDeclaredBytes: 7, items: [{ id: initialId, fileName: "existing.bin" }] });
  });

  it("rejects over-count and mixed invalid selections atomically", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("retained.bin", 4));
    expect(owner.add([file("a.bin"), file("b.bin"), file("c.bin"), file("d.bin"), file("e.bin")], binding))
      .toEqual({ kind: "rejected", reason: "too_many_items" });
    expect(owner.add([file("good.bin"), file("CON.txt")], binding)).toEqual({ kind: "rejected", reason: "invalid_metadata" });
    expect(owner.getSnapshot()).toMatchObject({ itemCount: 1, totalDeclaredBytes: 4, items: [{ id: ids[0], fileName: "retained.bin" }] });
  });

  it("reuses filename and MIME validation and normalizes accepted names", () => {
    const owner = new FileQueueOwner(binding);
    expect(owner.add([file("bad/name.bin")], binding)).toEqual({ kind: "rejected", reason: "invalid_metadata" });
    expect(owner.add([malformedFile("item.bin", 1, "x\ninvalid")], binding)).toEqual({ kind: "rejected", reason: "invalid_metadata" });
    expect(owner.add([file("cafe\u0301.bin", 0, "application/octet-stream")], binding).kind).toBe("added");
    expect(owner.getSnapshot().items[0]).toMatchObject({ fileName: "caf\u00e9.bin", mimeHint: "application/octet-stream", size: 0 });
    expect(owner.getSnapshot().items[0]).not.toHaveProperty("lastModified");
  });

  it("removes only by exact identity and returns the batch to Empty when its final ready item is removed", () => {
    const owner = new FileQueueOwner(binding);
    const original = file("remove.bin", 1, "", 77);
    const [id] = add(owner, original);
    expect(owner.remove("unknown", binding)).toBe(false);
    expect(owner.remove(id!, staleBinding)).toBe(false);
    expect(owner.remove(id!, binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Empty", itemCount: 0, totalDeclaredBytes: 0 });
    expect(owner.add([original], binding)).toMatchObject({ kind: "added", skippedDuplicates: 0 });
  });

  it("rejects stale-generation operations and invalidates all references", () => {
    const owner = new FileQueueOwner(binding);
    expect(owner.add([file()], staleBinding)).toEqual({ kind: "rejected", reason: "stale_binding" });
    const [id] = add(owner, file("session.bin"));
    expect(owner.invalidate(staleBinding)).toBe(false);
    expect(owner.invalidate(binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Invalidated", itemCount: 0, totalDeclaredBytes: 0, stopAdvancement: true });
    expect(owner.remove(id!, binding)).toBe(false);
    expect(owner.add([file()], binding)).toEqual({ kind: "rejected", reason: "invalid_state" });
  });

  it("starts fresh duplicate history for a replacement session generation", () => {
    const original = file("same.bin", 2, "", 500);
    const owner = new FileQueueOwner(binding);
    add(owner, original);
    expect(owner.invalidate(binding)).toBe(true);
    const nextBinding = { ...binding, generation: binding.generation + 1 };
    const nextOwner = new FileQueueOwner(nextBinding);
    expect(nextOwner.add([original], nextBinding)).toMatchObject({ kind: "added", skippedDuplicates: 0 });
  });

  it("starts explicitly, exposes one eligible item, and rejects a second pending admission", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("one.bin"), file("two.bin"));
    const first = owner.beginAdmission(binding);
    expect(first).toMatchObject({ itemId: ids[0], fileName: "one.bin", size: 1 });
    expect(first?.file).toBeInstanceOf(File);
    expect(owner.getSnapshot()).toMatchObject({ status: "Starting", pendingAdmissionItemId: ids[0], activeItemId: null });
    expect(owner.beginAdmission(binding)).toBeNull();
    expect(owner.remove(ids[0]!, binding)).toBe(false);
    expect(owner.add([file("late.bin")], binding)).toEqual({ kind: "rejected", reason: "invalid_state" });
  });

  it("binds admission by exact item and transfer identities only", () => {
    const owner = new FileQueueOwner(binding);
    const [id] = add(owner, file("same.bin", 1));
    owner.beginAdmission(binding);
    expect(owner.confirmAdmission("other-item", "transfer-1", binding)).toBe(false);
    expect(owner.confirmAdmission(id!, "", binding)).toBe(false);
    expect(owner.confirmAdmission(id!, "transfer-1", staleBinding)).toBe(false);
    expect(owner.confirmAdmission(id!, "transfer-1", binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Running", activeItemId: id, pendingAdmissionItemId: null });
    expect(owner.resolveActive(id!, "different-transfer", "Completed", binding)).toBe(false);
  });

  it("does not advance implicitly and requires exact completion before the next item is eligible", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("same.bin", 1, "", 10), file("same.bin", 1, "", 11));
    owner.beginAdmission(binding);
    owner.confirmAdmission(ids[0]!, "transfer-first", binding);
    expect(owner.markActiveUncertain(ids[0]!, "wrong-transfer", binding)).toBe(false);
    expect(owner.resolveActive(ids[0]!, "transfer-first", "Completed", staleBinding)).toBe(false);
    expect(owner.resolveActive(ids[0]!, "transfer-first", "Completed", binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Running", activeItemId: null, completedCount: 1, queuedCount: 1 });
    expect(owner.beginAdmission(binding)).toMatchObject({ itemId: ids[1], fileName: "same.bin" });
    expect(owner.getSnapshot().completedCount).toBe(1);
  });

  it.each(["Rejected", "Cancelled", "Failed"] as const)("pauses after %s and explicit continuation does not retry the resolved item", (outcome) => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("unsuccessful.bin"), file("remaining.bin"));
    owner.beginAdmission(binding);
    owner.confirmAdmission(ids[0]!, "transfer-failed", binding);
    expect(owner.resolveActive(ids[0]!, "transfer-failed", outcome, binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Paused", unsuccessfulCount: 1, queuedCount: 1, activeItemId: null });
    expect(owner.continueAfterResolvedOutcome(binding)).toBe(true);
    expect(owner.beginAdmission(binding)).toMatchObject({ itemId: ids[1] });
  });

  it("keeps unresolved admission uncertain until reconciled absent or bound to the exact transfer", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("ambiguous.bin"), file("later.bin"));
    owner.beginAdmission(binding);
    expect(owner.markAdmissionUncertain(ids[0]!, binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Uncertain", uncertainItemId: ids[0], completedCount: 0 });
    expect(owner.beginAdmission(binding)).toBeNull();
    expect(owner.resolveAdmissionAbsent(ids[0]!, binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Paused", uncertainItemId: null, queuedCount: 2 });

    expect(owner.continueAfterResolvedOutcome(binding)).toBe(true);
    const second = owner.beginAdmission(binding);
    expect(second?.itemId).toBe(ids[0]);
    expect(owner.markAdmissionUncertain(ids[0]!, binding)).toBe(true);
    expect(owner.confirmAdmission(ids[0]!, "exact-transfer", binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Running", activeItemId: ids[0], uncertainItemId: null });
  });

  it("retains truthful completed and unsuccessful counts after File references are resolved", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("one.bin", 0), file("two.bin", 2));
    owner.beginAdmission(binding);
    owner.confirmAdmission(ids[0]!, "transfer-1", binding);
    owner.resolveActive(ids[0]!, "transfer-1", "Completed", binding);
    owner.beginAdmission(binding);
    owner.confirmAdmission(ids[1]!, "transfer-2", binding);
    owner.resolveActive(ids[1]!, "transfer-2", "Failed", binding);
    expect(owner.getSnapshot()).toMatchObject({ status: "Paused", itemCount: 2, totalDeclaredBytes: 2, completedCount: 1, unsuccessfulCount: 1 });
    expect(owner.getSnapshot().items.map((item) => item.status)).toEqual(["Completed", "Failed"]);
  });

  it("allows explicit clearing after the interrupted active item is resolved and no files remain queued", () => {
    const owner = new FileQueueOwner(binding);
    const [itemId] = add(owner, file("interrupted.bin"));
    owner.beginAdmission(binding);
    owner.confirmAdmission(itemId!, "interrupted-transfer", binding);
    owner.pauseForTransportInterruption(binding);
    owner.resolveActive(itemId!, "interrupted-transfer", "Failed", binding);
    expect(owner.getSnapshot()).toMatchObject({ status: "Paused", queuedCount: 0, activeItemId: null, uncertainItemId: null });
    expect(owner.clearResolvedBatch(binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Empty", itemCount: 0 });
  });

  it("keeps the batch size bound through completion and permits another batch only after explicit clear", () => {
    const owner = new FileQueueOwner(binding);
    const finishedFile = file("finished.bin", 104_857_600, "", 500);
    const ids = add(owner, finishedFile);
    owner.beginAdmission(binding);
    owner.confirmAdmission(ids[0]!, "finished-transfer", binding);
    owner.resolveActive(ids[0]!, "finished-transfer", "Completed", binding);
    expect(owner.getSnapshot()).toMatchObject({ status: "Finished", itemCount: 1, totalDeclaredBytes: 104_857_600 });
    expect(owner.add([file("another.bin")], binding)).toEqual({ kind: "rejected", reason: "invalid_state" });
    expect(owner.clearResolvedBatch(binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Empty", itemCount: 0, totalDeclaredBytes: 0 });
    expect(owner.add([finishedFile], binding)).toMatchObject({ kind: "added", skippedDuplicates: 0 });
  });

  it("latches cancellation immediately and never offers remaining items after the active outcome", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("active.bin"), file("remaining.bin"));
    owner.beginAdmission(binding);
    owner.confirmAdmission(ids[0]!, "active-transfer", binding);
    expect(owner.cancelRemaining(binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Cancelled", stopAdvancement: true, activeItemId: ids[0], unsuccessfulCount: 1 });
    expect(owner.resolveActive(ids[0]!, "active-transfer", "Completed", binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Cancelled", completedCount: 1, unsuccessfulCount: 1 });
    expect(owner.beginAdmission(binding)).toBeNull();
  });

  it("honors cancel-remaining while admission is in flight and resolves an ambiguous admission conservatively", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("pending.bin"), file("later.bin"));
    owner.beginAdmission(binding);
    expect(owner.cancelRemaining(binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ stopAdvancement: true, pendingAdmissionItemId: ids[0], items: [
      { id: ids[0], status: "Queued" }, { id: ids[1], status: "Cancelled" },
    ] });
    expect(owner.markAdmissionUncertain(ids[0]!, binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Uncertain", uncertainItemId: ids[0], stopAdvancement: true });
    expect(owner.confirmAdmission(ids[0]!, "pending-transfer", binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Cancelled", activeItemId: ids[0], stopAdvancement: true });
    expect(owner.beginAdmission(binding)).toBeNull();
  });

  it("allows discarding an uncertain batch without claiming the unknown item completed", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("unknown.bin"), file("discarded.bin"));
    owner.beginAdmission(binding);
    owner.markAdmissionUncertain(ids[0]!, binding);
    expect(owner.discard(binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Cancelled", stopAdvancement: true, completedCount: 0, uncertainItemId: ids[0] });
    expect(owner.getSnapshot().items.map((item) => item.status)).toEqual(["Queued", "Skipped"]);
    expect(owner.resolveAdmissionAbsent(ids[0]!, binding)).toBe(true);
    expect(owner.getSnapshot()).toMatchObject({ status: "Cancelled", completedCount: 0, uncertainItemId: null });
  });

  it("releases the active queue reference after an exact terminal result and invalidates queued references on dispose", () => {
    const owner = new FileQueueOwner(binding);
    const ids = add(owner, file("done.bin"), file("pending.bin"));
    const first = owner.beginAdmission(binding);
    expect(first?.file.name).toBe("done.bin");
    expect(ownedReference(owner, ids[0]!)).toBe(first?.file);
    owner.confirmAdmission(ids[0]!, "done-transfer", binding);
    owner.resolveActive(ids[0]!, "done-transfer", "Completed", binding);
    expect(ownedReference(owner, ids[0]!)).toBeNull();
    const second = owner.beginAdmission(binding);
    expect(second?.file.name).toBe("pending.bin");
    const listener = vi.fn(); owner.subscribe(listener);
    owner.dispose();
    expect(owner.getSnapshot()).toMatchObject({ status: "Invalidated", itemCount: 0, totalDeclaredBytes: 0 });
    expect(ownedReference(owner, ids[1]!)).toBeUndefined();
    expect(owner.beginAdmission(binding)).toBeNull();
    expect(listener).toHaveBeenCalledOnce();
  });
});
