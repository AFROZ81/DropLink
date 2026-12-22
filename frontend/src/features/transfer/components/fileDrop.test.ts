import { describe, expect, it, vi } from "vitest";
import { droppedFiles, fileDropFailureMessage } from "./fileDrop";

function item(file: File | null, entry?: { isDirectory: boolean } | null) {
  return { kind: "file", getAsFile: () => file, webkitGetAsEntry: vi.fn(() => entry === undefined ? { isDirectory: false } : entry) };
}
function files(...values: File[]): File[] { return values; }

describe("droppedFiles", () => {
  it("accepts an ordered set including zero-byte files without reading their content", () => {
    const empty = new File([], "empty.bin"); const second = new File(["x"], "second.bin");
    expect(droppedFiles([item(empty), item(second)], files(empty, second))).toEqual({ files: [empty, second], failure: null });
  });
  it("accepts an individual file at exactly 100 MiB without allocating that payload", () => {
    const boundary = { name: "boundary.bin", size: 104_857_600, type: "", lastModified: 0 } as File;
    expect(droppedFiles([item(boundary)], files(boundary))).toEqual({ files: [boundary], failure: null });
  });
  it("leaves the individual size ceiling to the queue owner but rejects malformed metadata atomically", () => {
    const valid = new File(["x"], "valid.txt");
    const oversized = { name: "large.bin", size: 104_857_601, type: "", lastModified: 0 } as File;
    expect(droppedFiles([item(valid), item(oversized)], files(valid, oversized))).toMatchObject({ files: [valid, oversized], failure: null });
    const malformed = { name: "bad.bin", size: 1, type: "", lastModified: Number.NaN } as File;
    expect(droppedFiles([item(valid), item(malformed)], files(valid, malformed)).failure).toBe("invalid-file");
  });
  it("rejects directories, unsupported items, missing files and mismatched item lists", () => {
    const one = new File(["x"], "one.txt"); const two = new File(["y"], "two.txt");
    expect(droppedFiles([item(one, { isDirectory: true })], files(one)).failure).toBe("directory");
    expect(droppedFiles([{ kind: "string", getAsFile: () => null }], []).failure).toBe("unsupported");
    expect(droppedFiles([item(null)], []).failure).toBe("unsupported");
    expect(droppedFiles([item(one), item(two)], files(one)).failure).toBe("unsupported");
  });
  it("does not truncate selections at the UI count limit", () => {
    const selected = Array.from({ length: 6 }, (_, index) => new File([String(index)], `file-${index}.txt`));
    const result = droppedFiles(selected.map((file) => item(file)), selected);
    expect(result.failure).toBeNull();
    expect(result.files).toHaveLength(6);
  });
  it("provides concise safe rejection messages", () => {
    expect(fileDropFailureMessage("directory")).toMatch(/Folders cannot be shared/);
  });
});
