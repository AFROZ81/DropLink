import { afterEach, describe, expect, it, vi } from "vitest";
import { FileSender, type FileSenderOptions } from "./fileSender";
import type { TransferControlMessage } from "../protocol/transferControlMessages";
import { planTransferSizing } from "../protocol/transferProtocolConstants";

const id = { sessionId: "11111111-1111-4111-8111-111111111111", transferId: "22222222-2222-4222-8222-222222222222", participantId: "33333333-3333-4333-8333-333333333333", generation: 1 };
afterEach(() => vi.useRealTimers());
function setup(bytes: number[]) {
  const file = new File([new Uint8Array(bytes)], "sample.bin");
  const controls: TransferControlMessage[] = []; const frames: number[][] = [];
  let resolveReady!: (ready: boolean) => void;
  const ready = new Promise<boolean>((resolve) => { resolveReady = resolve; });
  const options: FileSenderOptions = { identity: id, file, fileName: file.name, expectedBytes: file.size, getLimit: () => ({ kind: "finite" as const, bytes: 16_440 }),
    isAccepted: () => true, isAuthorized: () => true, start: async () => true,
    prepareReceiverReadiness: () => ({ markStartSent: () => resolveReady(true), wait: () => ready, dispose: () => undefined }),
    sendControl: async (m: TransferControlMessage) => { controls.push(m); return { sent: true as const }; },
    sendFrame: async (f: { payload: Uint8Array }) => { frames.push([...f.payload]); return { sent: true as const }; } };
  return { file, controls, frames, options };
}
describe("FileSender", () => {
  it("sends zero-byte file with start/end controls and no frames", async () => {
    const test = setup([]); const sender = new FileSender(test.options);
    expect(await sender.send()).toMatchObject({ sent: true, chunks: 0, bytes: 0 });
    expect(test.controls.map((m) => m.type)).toEqual(["start", "end"]); expect(test.frames).toEqual([]);
  });
  it("sends zero-byte text with no positive local progress", async () => {
    const test = setup([]); const onLocalProgress = vi.fn();
    const options: FileSenderOptions = { ...test.options, kind: "text", onLocalProgress };
    expect(await new FileSender(options).send()).toMatchObject({ sent: true, bytes: 0, chunks: 0 });
    expect(test.controls.map((message) => message.type)).toEqual(["start", "end"]);
    expect(test.frames).toEqual([]); expect(onLocalProgress).not.toHaveBeenCalled();
  });
  it("sends UTF-8 text as binary frames after receiver readiness without putting content in controls", async () => {
    const value = "  hello\n🌍\uFEFF"; const bytes = [...new TextEncoder().encode(value)]; const test = setup(bytes);
    const options: FileSenderOptions = { ...test.options, kind: "text" };
    expect(await new FileSender(options).send()).toMatchObject({ sent: true, bytes: bytes.length });
    expect(test.controls[0]).toMatchObject({ type: "start", kind: "text", expectedBytes: bytes.length });
    expect(JSON.stringify(test.controls)).not.toContain(value);
    expect(test.frames.flat()).toEqual(bytes);
  });
  it("does not send UTF-8 text chunks before a matching receiver-ready result", async () => {
    const test = setup([...new TextEncoder().encode("payload")]); let release!: (ready: boolean) => void;
    const gate = new Promise<boolean>((resolve) => { release = resolve; });
    const options: FileSenderOptions = { ...test.options, kind: "link", prepareReceiverReadiness: () => ({ markStartSent: () => undefined, wait: () => gate, dispose: () => undefined }) };
    const sending = new FileSender(options).send();
    await vi.waitFor(() => expect(test.controls.map((message) => message.type)).toEqual(["start"]));
    expect(test.frames).toHaveLength(0);
    release(true);
    expect(await sending).toMatchObject({ sent: true }); expect(test.frames.flat()).toEqual([...new TextEncoder().encode("payload")]);
  });
  it("sends a single chunk and stops on native send failure without retry", async () => {
    const test = setup([9]); const sender = new FileSender(test.options);
    expect(await sender.send()).toMatchObject({ sent: true, chunks: 1, bytes: 1 }); expect(test.frames).toEqual([[9]]);
    const failed = setup([9]); let attempts = 0;
    const failedOptions: FileSenderOptions = { ...failed.options, sendFrame: async () => { attempts += 1; return { sent: false as const, failure: "native_send_failed" as const }; } };
    expect(await new FileSender(failedOptions).send()).toMatchObject({ sent: false }); expect(attempts).toBe(1);
  });
  it("reads and awaits sequential chunks including a partial final chunk", async () => {
    const test = setup(Array.from({ length: 250 }, (_, index) => index % 256));
    const options: FileSenderOptions = { ...test.options, getLimit: () => ({ kind: "finite", bytes: 184 }) };
    const reads: number[] = []; const slice = test.file.slice.bind(test.file);
    vi.spyOn(test.file, "slice").mockImplementation((start?: number, end?: number) => { reads.push((end ?? 0) - (start ?? 0)); return slice(start, end); });
    const sender = new FileSender(options);
    expect(await sender.send()).toMatchObject({ sent: true, chunks: 2, bytes: 250 });
    expect(reads).toEqual([128, 122]); expect(test.frames.map((part) => part.length)).toEqual([128, 122]);
    expect(test.controls.at(-1)).toMatchObject({ type: "end", chunkCount: 2, totalBytes: 250 });
  });
  it("does not send later chunks or end when Blob reading fails", async () => {
    const test = setup(Array.from({ length: 250 }, (_, index) => index % 256));
    const options: FileSenderOptions = { ...test.options, getLimit: () => ({ kind: "finite", bytes: 184 }) };
    const slice = test.file.slice.bind(test.file);
    let reads = 0;
    vi.spyOn(test.file, "slice").mockImplementation((start?: number, end?: number) => {
      reads += 1;
      if (reads === 2) return { arrayBuffer: () => Promise.reject(new Error("synthetic read failure")) } as Blob;
      return slice(start, end);
    });
    const result = await new FileSender(options).send();
    expect(result).toMatchObject({ sent: false, failure: "file_read_failed" });
    expect(reads).toBe(2);
    expect(test.frames).toHaveLength(1);
    expect(test.frames[0]).toHaveLength(128);
    expect(test.controls.map((message) => message.type)).toEqual(["start"]);
  });
  it("does not send a slice that resolves after cancellation", async () => {
    const test = setup([1]); let resolve!: (value: ArrayBuffer) => void;
    vi.spyOn(test.file, "slice").mockReturnValue({ arrayBuffer: () => new Promise<ArrayBuffer>((r) => { resolve = r; }) } as Blob);
    const sender = new FileSender(test.options); const pending = sender.send();
    await vi.waitFor(() => expect(resolve).toBeDefined()); sender.cancel(); resolve(new Uint8Array([1]).buffer);
    expect(await pending).toMatchObject({ sent: false }); expect(test.frames).toHaveLength(0);
  });
  it("rejects infeasible chunk plans before starting", async () => {
    const test = setup([1]); const start = vi.fn(async () => true);
    const options: FileSenderOptions = { ...test.options, getLimit: () => ({ kind: "finite", bytes: 56 }), start };
    expect((await new FileSender(options).send()).sent).toBe(false); expect(start).not.toHaveBeenCalled();
  });
  it("does not send content without authoritative acceptance", async () => {
    const test = setup([1]); const options: FileSenderOptions = { ...test.options, isAccepted: () => false };
    expect((await new FileSender(options).send()).failure).toBe("not_authorized"); expect(test.controls).toHaveLength(0); expect(test.frames).toHaveLength(0);
  });
  it("does not read chunks or send the zero-byte end marker before receiver readiness", async () => {
    for (const bytes of [0, 1]) {
      const test = setup(bytes === 0 ? [] : [1]);
      let resolveReady!: (ready: boolean) => void;
      const readiness = new Promise<boolean>((resolve) => { resolveReady = resolve; });
      const options: FileSenderOptions = { ...test.options,
        prepareReceiverReadiness: () => ({ markStartSent: () => undefined, wait: () => readiness, dispose: () => undefined }) };
      const sender = new FileSender(options);
      let reads = 0;
      vi.spyOn(test.file, "slice").mockImplementation(() => { reads += 1; return new Blob([new Uint8Array([1])]); });
      const sending = sender.send();
      await vi.waitFor(() => expect(test.controls.map((message) => message.type)).toEqual(["start"]));
      expect(test.frames).toHaveLength(0);
      expect(reads).toBe(0);
      resolveReady(true);
      expect(await sending).toMatchObject({ sent: true });
    }
  });
  it("bounds a stalled start-control send by the readiness deadline", async () => {
    vi.useFakeTimers();
    const test = setup([1]);
    const read = vi.spyOn(test.file, "slice");
    let readinessTimeout: ReturnType<typeof setTimeout> | null = null;
    let aborted = false;
    const options: FileSenderOptions = { ...test.options,
      prepareReceiverReadiness: () => ({ markStartSent: () => undefined,
        wait: () => new Promise<boolean>((resolve) => { readinessTimeout = setTimeout(() => resolve(false), 15_000); }),
        dispose: () => { if (readinessTimeout) clearTimeout(readinessTimeout); } }),
      sendControl: async (message, signal) => {
        if (message.type !== "start") return { sent: true };
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ sent: false, failure: "cancelled" }), { once: true }));
      } };
    const sender = new FileSender(options);
    const sending = sender.send();
    await vi.waitFor(() => expect(readinessTimeout).not.toBeNull());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await sending).toMatchObject({ sent: false, failure: "deadline_exceeded" });
    expect(aborted).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(test.frames).toHaveLength(0);
    expect(test.controls.some((message) => message.type === "end")).toBe(false);
  });
  it("plans the inclusive 100 MiB limit without allocating the file", () => {
    expect(planTransferSizing({ kind: "finite", bytes: 16_440 }, 104_857_600, 100)).toMatchObject({ supported: true, requiredChunkCount: 6_400 });
    expect(planTransferSizing({ kind: "finite", bytes: 8_000 }, 104_857_600, 100)).toEqual({ supported: false, failure: "chunk_count_exceeded" });
  });
});
