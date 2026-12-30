import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { FileQueueSnapshot } from "../model/fileQueueState";
import { FileQueuePanel } from "./FileQueuePanel";
import { configureRuntimeDiagnostics, exportDiagnosticReport } from "../../diagnostics/runtimeDiagnostics";

afterEach(() => configureRuntimeDiagnostics(false));

const item = (id: string, fileName: string, status: "Queued" | "Active" | "Completed" | "Rejected" | "Cancelled" | "Failed" | "Skipped" = "Queued") =>
  ({ id, fileName, size: 1_048_576, mimeHint: null, status });
function queue(overrides: Partial<FileQueueSnapshot> = {}): FileQueueSnapshot {
  return { status: "Empty", items: [], itemCount: 0, totalDeclaredBytes: 0, completedCount: 0, unsuccessfulCount: 0, queuedCount: 0,
    activeItemId: null, pendingAdmissionItemId: null, uncertainItemId: null, stopAdvancement: false, pauseReason: null, ...overrides };
}
function renderQueue(snapshot: FileQueueSnapshot, overrides: Record<string, unknown> = {}) {
  const actions = { beginSelection: vi.fn(() => ({ sessionId: "session", participantId: "participant", generation: 1 })),
    addFiles: vi.fn((files: readonly File[]) => ({ kind: "added" as const, itemIds: files.map(() => "new-item"), skippedDuplicates: 0 })),
    remove: vi.fn((itemId: string) => itemId.length > 0),
    start: vi.fn(async () => true), continueQueue: vi.fn(async () => true), cancelRemaining: vi.fn(() => true),
    discard: vi.fn(() => true), clear: vi.fn(() => true), reconcile: vi.fn(async () => false), disabled: false, preparationDisabled: false,
    activeTransferStatus: null, ...overrides };
  const view = render(<FileQueuePanel snapshot={snapshot} {...actions} />);
  return { ...view, actions };
}
function selectionFeedback() { return screen.getByRole("status", { name: "File selection feedback" }); }

describe("FileQueuePanel", () => {
  it("records picker timing and aggregate selection while excluding the selected filename", () => {
    configureRuntimeDiagnostics(true);
    const fileName = "private-local-file-name.txt";
    renderQueue(queue({ status: "Ready" }));
    const picker = screen.getByLabelText("Choose files");
    fireEvent.click(picker);
    fireEvent.change(picker, { target: { files: [new File(["synthetic"], fileName)] } });
    const report = exportDiagnosticReport();
    expect(report).toContain("picker_opened");
    expect(report).toContain("picker_result");
    expect(report).toContain("elapsedMs");
    expect(report).toContain("queueCount");
    expect(report).not.toContain(fileName);
    expect(report).not.toContain("synthetic");
    expect(report).not.toContain('"sessionId"');
  });

  it("visibly renders duplicate-only feedback for sighted users", () => {
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    renderQueue(ready, { addFiles: vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 1 })) });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toBeVisible();
    expect(selectionFeedback()).toHaveClass("dl-queue-feedback");
    expect(selectionFeedback()).not.toHaveClass("dl-queue-live");
    expect(selectionFeedback()).toHaveTextContent("Duplicate file skipped");
    expect(selectionFeedback()).toHaveTextContent("This file is already in your queue. No additional copy was added.");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("renders Empty limits and hands complete native selections to the provider without initiating", () => {
    const { actions } = renderQueue(queue());
    const picker = screen.getByLabelText("Choose files");
    expect(picker).toHaveAttribute("multiple");
    expect(screen.getByText(/Up to 5 files · 250.0 MiB combined · 100.0 MiB each/)).toBeInTheDocument();
    fireEvent.change(picker, { target: { files: [new File([], "same.txt"), new File([], "same.txt")] } });
    expect(actions.addFiles.mock.calls[0]?.[0]).toHaveLength(2);
    expect(actions.start).not.toHaveBeenCalled();
    expect((picker as HTMLInputElement).value).toBe("");
  });

  it("captures logical session ownership when the native picker opens and submits that binding on return", () => {
    const { actions } = renderQueue(queue());
    const picker = screen.getByLabelText("Choose files");
    fireEvent.click(picker);
    fireEvent.change(picker, { target: { files: [new File(["x"], "picked.bin")] } });
    expect(actions.beginSelection).toHaveBeenCalledOnce();
    expect(actions.addFiles).toHaveBeenCalledWith([expect.any(File)], { sessionId: "session", participantId: "participant", generation: 1 });
  });

  it("visibly announces mixed duplicate success and duplicate-only outcomes with accurate counts", () => {
    const mixed = { addFiles: vi.fn(() => ({ kind: "added" as const, itemIds: ["unique-a", "unique-b"], skippedDuplicates: 1 })) };
    const ready = queue({ status: "Ready", items: [item("existing", "existing.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    const view = renderQueue(ready, mixed);
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "one.bin")] } });
    expect(selectionFeedback()).toHaveTextContent("Files added");
    expect(selectionFeedback()).toHaveTextContent("Added 2 files; skipped 1 probable duplicate.");
    view.unmount();

    const duplicates = { addFiles: vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 2 })) };
    renderQueue(ready, duplicates);
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toHaveTextContent("Duplicate files skipped");
    expect(selectionFeedback()).toHaveTextContent("2 probable duplicate files were skipped because they are already selected.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps feedback through ordinary rerenders and replaces it for repeated duplicate selections", () => {
    const addFiles = vi.fn()
      .mockReturnValueOnce({ kind: "duplicates-only" as const, skippedDuplicates: 1 })
      .mockReturnValueOnce({ kind: "duplicates-only" as const, skippedDuplicates: 3 });
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    const view = renderQueue(ready, { addFiles });
    const picker = screen.getByLabelText("Choose files");
    fireEvent.change(picker, { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toHaveTextContent("Duplicate file skipped");
    view.rerender(<FileQueuePanel snapshot={ready} beginSelection={() => ({ sessionId: "session", participantId: "participant", generation: 1 })}
      preparationDisabled={false} addFiles={addFiles} remove={() => true} start={async () => true}
      continueQueue={async () => true} cancelRemaining={() => true} discard={() => true} clear={() => true}
      reconcile={async () => false} disabled={false} activeTransferStatus={null} />);
    expect(selectionFeedback()).toBeVisible();
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toHaveTextContent("Duplicate files skipped");
    expect(selectionFeedback()).toHaveTextContent("3 probable duplicate files were skipped because they are already selected.");
  });

  it("dismisses visible duplicate feedback", () => {
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    renderQueue(ready, { addFiles: vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 1 })) });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss file selection feedback" }));
    expect(screen.queryByRole("status", { name: "File selection feedback" })).toBeNull();
  });

  it("uses identical duplicate feedback for native selection and a valid drop", () => {
    const dropped = new File(["x"], "drop.bin", { lastModified: 123 });
    const addFiles = vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 1 }));
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    renderQueue(ready, { addFiles });
    fireEvent.drop(screen.getByTestId("file-dropzone"), { dataTransfer: {
      types: ["Files"], items: [{ kind: "file", getAsFile: () => dropped, webkitGetAsEntry: () => ({ isDirectory: false }) }], files: [dropped],
    } });
    expect(addFiles).toHaveBeenCalledWith([dropped], { sessionId: "session", participantId: "participant", generation: 1 });
    expect(selectionFeedback()).toHaveTextContent("Duplicate file skipped");
    expect(selectionFeedback()).toHaveTextContent("This file is already in your queue. No additional copy was added.");
  });

  it("clears duplicate feedback after a rejected mixed selection and announces only the rejection", () => {
    const addFiles = vi.fn()
      .mockReturnValueOnce({ kind: "duplicates-only" as const, skippedDuplicates: 1 })
      .mockReturnValueOnce({ kind: "rejected" as const, reason: "file_too_large" as const });
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    renderQueue(ready, { addFiles });
    const picker = screen.getByLabelText("Choose files");
    fireEvent.change(picker, { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toHaveTextContent("Duplicate file skipped");
    fireEvent.change(picker, { target: { files: [new File([], "same.bin"), new File([], "large.bin")] } });
    expect(screen.getByRole("alert")).toHaveTextContent("A file exceeds 100.0 MiB. Nothing was added.");
    expect(screen.queryByRole("status", { name: "File selection feedback" })).toBeNull();
    expect(screen.queryByText(/probable duplicate/)).toBeNull();
  });

  it("clears duplicate feedback when the batch is cleared", () => {
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    const { rerender } = renderQueue(ready, { addFiles: vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 1 })) });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toHaveTextContent("Duplicate file skipped");
    rerender(<FileQueuePanel snapshot={queue()} beginSelection={() => ({ sessionId: "session", participantId: "participant", generation: 1 })}
      preparationDisabled={false} addFiles={() => ({ kind: "duplicates-only", skippedDuplicates: 1 })}
      remove={() => false} start={async () => false} continueQueue={async () => false} cancelRemaining={() => false}
      discard={() => false} clear={() => true} reconcile={async () => false} disabled={false} activeTransferStatus={null} />);
    expect(screen.queryByRole("status", { name: "File selection feedback" })).toBeNull();
    expect(screen.getByText("No files selected.")).toBeInTheDocument();
  });

  it("clears duplicate feedback when a queued item is removed", () => {
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    renderQueue(ready, { addFiles: vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 1 })) });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    expect(selectionFeedback()).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Remove file 1, same.bin, from sharing queue" }));
    expect(screen.queryByRole("status", { name: "File selection feedback" })).toBeNull();
  });

  it("clears duplicate feedback after a queue action and session invalidation", () => {
    const ready = queue({ status: "Ready", items: [item("existing", "same.bin")], itemCount: 1, queuedCount: 1, totalDeclaredBytes: 1_048_576 });
    const view = renderQueue(ready, { addFiles: vi.fn(() => ({ kind: "duplicates-only" as const, skippedDuplicates: 1 })) });
    fireEvent.change(screen.getByLabelText("Choose files"), { target: { files: [new File([], "same.bin")] } });
    fireEvent.click(screen.getByRole("button", { name: "Start sharing" }));
    expect(screen.queryByRole("status", { name: "File selection feedback" })).toBeNull();
    view.rerender(<FileQueuePanel snapshot={queue({ status: "Invalidated" })}
      beginSelection={() => ({ sessionId: "session", participantId: "participant", generation: 1 })}
      preparationDisabled={false} addFiles={() => ({ kind: "duplicates-only", skippedDuplicates: 1 })}
      remove={() => false} start={async () => false} continueQueue={async () => false} cancelRemaining={() => false}
      discard={() => false} clear={() => false} reconcile={async () => false} disabled={false} activeTransferStatus={null} />);
    expect(screen.getByText("File queue cleared when the session ended.")).toBeInTheDocument();
    expect(screen.queryByText(/probable duplicate/)).toBeNull();
  });

  it("renders Ready order, distinct duplicate-name identities, exact removal names and explicit Start", () => {
    const snapshot = queue({ status: "Ready", items: [item("id-a", "same.txt"), item("id-b", "same.txt")], itemCount: 2,
      totalDeclaredBytes: 2_097_152, queuedCount: 2 });
    const { actions } = renderQueue(snapshot);
    expect(screen.getByText("2 files · 2.0 MiB")).toBeInTheDocument();
    expect(screen.getAllByText("same.txt")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Remove file 1, same.txt, from sharing queue" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove file 2, same.txt, from sharing queue" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove file 2, same.txt, from sharing queue" }));
    expect(actions.remove).toHaveBeenCalledWith("id-b");
    fireEvent.click(screen.getByRole("button", { name: "Start sharing" }));
    expect(actions.start).toHaveBeenCalledOnce();
    expect(actions.addFiles).not.toHaveBeenCalled();
  });

  it("shows Starting and Running without duplicate starts or false delivery claims", () => {
    const starting = queue({ status: "Starting", items: [item("active", "large report with a long filename.pdf", "Queued")], itemCount: 1,
      totalDeclaredBytes: 1_048_576, queuedCount: 1, pendingAdmissionItemId: "active" });
    const firstView = renderQueue(starting);
    expect(screen.getByText("Requesting receiver approval for the next file.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start sharing" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel remaining files" })).toBeInTheDocument();
    expect(screen.getByText("large report with a long filename.pdf")).toHaveClass("dl-queue-item__name");
    firstView.unmount();

    const running = queue({ status: "Running", items: [item("active", "same.txt", "Active"), item("later", "same.txt")], itemCount: 2,
      totalDeclaredBytes: 2_097_152, queuedCount: 1, activeItemId: "active" });
    const view = renderQueue(running, { activeTransferStatus: "Transferring" });
    expect(screen.getByText(/Transfer active/)).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")[0]?.textContent).not.toContain("Delivered");
    fireEvent.click(screen.getByRole("button", { name: "Cancel remaining files" }));
    expect(view.actions.cancelRemaining).toHaveBeenCalledOnce();
    expect(screen.queryByLabelText("Choose files")).toBeNull();
  });

  it("offers explicit Continue after a resolved unsuccessful result and keeps the remaining item queued", () => {
    const snapshot = queue({ status: "Paused", items: [item("failed", "first.bin", "Failed"), item("later", "next.bin")], itemCount: 2,
      totalDeclaredBytes: 2_097_152, unsuccessfulCount: 1, queuedCount: 1, pauseReason: "failed" });
    const { actions } = renderQueue(snapshot);
    expect(screen.getAllByText("The active file failed. It will not be retried automatically.")).toHaveLength(2);
    expect(screen.getAllByRole("listitem")[0]?.textContent).toContain("Failed");
    expect(screen.getByRole("button", { name: "Continue sharing" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue sharing" }));
    expect(actions.continueQueue).toHaveBeenCalledOnce();
  });

  it("keeps Uncertain unresolved with only reconciliation and discard actions", () => {
    const snapshot = queue({ status: "Uncertain", items: [item("uncertain", "one.bin", "Active"), item("later", "two.bin")], itemCount: 2,
      totalDeclaredBytes: 2_097_152, queuedCount: 1, activeItemId: "uncertain", uncertainItemId: "uncertain" });
    const { actions } = renderQueue(snapshot);
    expect(screen.getByRole("alert")).toHaveTextContent("It is not marked delivered.");
    expect(screen.getByText(/Outcome uncertain/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue sharing" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconcile outcome" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard queue" }));
    expect(actions.reconcile).toHaveBeenCalledOnce();
    expect(actions.discard).toHaveBeenCalledOnce();
  });

  it("reports mixed Finished outcomes accurately and offers Clear batch", () => {
    const snapshot = queue({ status: "Finished", items: [item("done", "done.bin", "Completed"), item("no", "no.bin", "Rejected"), item("bad", "bad.bin", "Failed")],
      itemCount: 3, totalDeclaredBytes: 3_145_728, completedCount: 1, unsuccessfulCount: 2 });
    const { actions } = renderQueue(snapshot);
    expect(screen.getByText("Queue finished: 1 delivered and 2 unsuccessful.")).toBeInTheDocument();
    expect(screen.getByText("Delivered")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear batch" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear batch" }));
    expect(actions.clear).toHaveBeenCalledOnce();
  });

  it("keeps pending controls disabled and never offers Clear while an active transfer remains", () => {
    const snapshot = queue({ status: "Cancelled", items: [item("active", "active.bin", "Active"), item("cancelled", "later.bin", "Cancelled")],
      itemCount: 2, totalDeclaredBytes: 2_097_152, unsuccessfulCount: 1, activeItemId: "active", stopAdvancement: true });
    renderQueue(snapshot, { disabled: true });
    expect(screen.getByText(/The active transfer is still separate/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear batch" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel remaining files" })).toBeNull();
  });

  it("keeps Cancel remaining available while an admission or transfer mutation is busy", () => {
    const pending = queue({ status: "Starting", items: [item("pending", "first.bin")], itemCount: 1, totalDeclaredBytes: 1_048_576,
      queuedCount: 1, pendingAdmissionItemId: "pending" });
    renderQueue(pending, { disabled: true });
    expect(screen.getByRole("button", { name: "Cancel remaining files" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Start sharing" })).toBeNull();
  });
});
