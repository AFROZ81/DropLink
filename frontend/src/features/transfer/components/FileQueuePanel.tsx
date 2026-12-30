import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { FILE_QUEUE_LIMITS, type FileQueueAddResult, type FileQueueBinding, type FileQueueItemSnapshot, type FileQueueSnapshot } from "../model/fileQueueState";
import { droppedFiles, fileDropFailureMessage } from "./fileDrop";
import { createDiagnosticFlow, recordDiagnosticEvent } from "../../diagnostics/runtimeDiagnostics";

interface FileQueuePanelProps {
  snapshot: FileQueueSnapshot;
  beginSelection(): FileQueueBinding | null;
  addFiles(files: readonly File[], expectedOwner: FileQueueBinding | null): FileQueueAddResult;
  remove(itemId: string): boolean;
  start(): Promise<boolean>;
  continueQueue(): Promise<boolean>;
  cancelRemaining(): boolean;
  discard(): boolean;
  clear(): boolean;
  reconcile(): Promise<boolean>;
  disabled: boolean;
  preparationDisabled: boolean;
  activeTransferStatus: string | null;
}

interface QueueFeedback {
  readonly title: string;
  readonly message: string;
}

export function FileQueuePanel({ snapshot, addFiles, remove, start, continueQueue, cancelRemaining, discard, clear, reconcile,
  beginSelection, disabled, preparationDisabled, activeTransferStatus }: FileQueuePanelProps) {
  const input = useRef<HTMLInputElement>(null);
  const pickerOwner = useRef<FileQueueBinding | null>(null);
  const pickerStartedAt = useRef<number | null>(null);
  const pickerDiagnosticFlow = useRef<number | null>(null);
  const dragDepth = useRef(0);
  const [dragActive, setDragActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<QueueFeedback | null>(null);
  const canStage = snapshot.status === "Empty" || snapshot.status === "Ready";
  const canAdd = !preparationDisabled && canStage;
  const visibleFeedback = feedback && snapshot.status !== "Empty" && snapshot.status !== "Invalidated" ? feedback : null;

  const processFiles = (files: readonly File[], expectedOwner: FileQueueBinding | null, flow: number | null = null) => {
    const result = addFiles(files, expectedOwner);
    recordDiagnosticEvent("file_queue_add_result", { result: result.kind === "added" ? "added" : result.kind === "duplicates-only" ? "duplicates_only" : "rejected",
      queueCount: files.length }, flow);
    if (result.kind === "added") {
      setError(null);
      setFeedback({ title: "Files added", message: addedFilesMessage(result.itemIds.length, result.skippedDuplicates) });
    } else if (result.kind === "duplicates-only") {
      setError(null);
      setFeedback(duplicateFilesFeedback(result.skippedDuplicates));
    } else {
      setFeedback(null);
      setError(addFailureMessage(result));
    }
  };
  const handleSelection = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.currentTarget.files ?? []);
    const expectedOwner = pickerOwner.current;
    const flow = pickerDiagnosticFlow.current;
    const elapsedMs = pickerStartedAt.current === null ? null : Math.max(0, Math.trunc(safePerformanceNow() - pickerStartedAt.current));
    pickerOwner.current = null;
    pickerStartedAt.current = null;
    pickerDiagnosticFlow.current = null;
    recordDiagnosticEvent("picker_result", { queueCount: files.length, elapsedMs, result: files.length > 0 ? "accepted" : "not_started" }, flow);
    setFeedback(null);
    if (files.length > 0) processFiles(files, expectedOwner, flow);
    event.currentTarget.value = "";
  };
  const isFileDrag = (event: DragEvent<HTMLDivElement>) => event.dataTransfer.types.includes("Files") ||
    Array.from(event.dataTransfer.items).some((item) => item.kind === "file");
  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    if (canAdd) setDragActive(true);
  };
  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = canAdd ? "copy" : "none";
    if (canAdd) setDragActive(true);
  };
  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(event)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  };
  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    if (!canAdd) return;
    const expectedOwner = beginSelection();
    if (!expectedOwner) return;
    const flow = createDiagnosticFlow();
    recordDiagnosticEvent("file_drop_received", { queueCount: event.dataTransfer.files.length }, flow);
    const result = droppedFiles(event.dataTransfer.items, event.dataTransfer.files);
    if (result.failure) { setFeedback(null); setError(fileDropFailureMessage(result.failure)); return; }
    if (result.files) processFiles(result.files, expectedOwner, flow);
  };

  const canClear = (snapshot.status === "Finished" || snapshot.status === "Cancelled" || snapshot.status === "Paused" && snapshot.queuedCount === 0) &&
    snapshot.activeItemId === null && snapshot.pendingAdmissionItemId === null && snapshot.uncertainItemId === null;
  const canStop = !snapshot.stopAdvancement && snapshot.status !== "Finished" && snapshot.status !== "Cancelled" &&
    snapshot.status !== "Invalidated" && snapshot.status !== "Uncertain" && (snapshot.queuedCount > 0 || snapshot.pendingAdmissionItemId !== null);

  return <section className="dl-queue-panel" aria-labelledby="file-queue-heading" data-queue-status={snapshot.status}>
    <div className="dl-queue-panel__heading">
      <div>
        <h3 id="file-queue-heading">File sharing queue</h3>
        <p>{snapshot.itemCount} {snapshot.itemCount === 1 ? "file" : "files"} · {formatSize(snapshot.totalDeclaredBytes)}</p>
      </div>
      {snapshot.itemCount > 0 ? <dl className="dl-queue-counts" aria-label="Queue outcomes">
        <div><dt>Delivered</dt><dd>{snapshot.completedCount}</dd></div>
        <div><dt>Unsuccessful</dt><dd>{snapshot.unsuccessfulCount}</dd></div>
        <div><dt>Remaining</dt><dd>{snapshot.queuedCount + (snapshot.activeItemId ? 1 : 0)}</dd></div>
      </dl> : null}
    </div>

    {visibleFeedback ? <div className="dl-queue-feedback" role="status" aria-live="polite" aria-atomic="true" aria-label="File selection feedback">
      <div className="dl-queue-feedback__copy">
        <strong className="dl-queue-feedback__title">{visibleFeedback.title}</strong>
        <p className="dl-queue-feedback__message">{visibleFeedback.message}</p>
      </div>
      <button type="button" className="dl-queue-feedback__dismiss" aria-label="Dismiss file selection feedback" onClick={() => setFeedback(null)}>
        <span aria-hidden="true">×</span>
      </button>
    </div> : null}

    <p className="dl-queue-live" role="status" aria-live="polite" aria-atomic="true">{queueAnnouncement(snapshot)}</p>

    {canStage ? <div className={`dl-file-dropzone dl-queue-dropzone${dragActive ? " is-active" : ""}${canAdd ? "" : " is-disabled"}`} data-testid="file-dropzone"
      data-drag-active={dragActive ? "true" : "false"} onDragEnter={handleDragEnter} onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
      <p id="transfer-file-help" className="text-sm text-[var(--muted)]">Choose several files or drop them here. Selection does not start sharing.</p>
      <label htmlFor="transfer-files">Choose files</label>
      <input ref={input} id="transfer-files" type="file" multiple aria-describedby={`transfer-file-help${error ? " transfer-file-error" : ""}`}
        disabled={!canAdd} onClick={() => {
          pickerOwner.current = beginSelection();
          pickerStartedAt.current = safePerformanceNow();
          pickerDiagnosticFlow.current = createDiagnosticFlow();
          recordDiagnosticEvent("picker_opened", { result: "started" }, pickerDiagnosticFlow.current);
        }} onChange={handleSelection} className="block w-full text-sm" />
      <p className="dl-queue-limits">Up to {FILE_QUEUE_LIMITS.maxItems} files · {formatSize(FILE_QUEUE_LIMITS.maxAggregateBytes)} combined · {formatSize(FILE_QUEUE_LIMITS.maxFileBytes)} each.</p>
      <p className="dl-queue-limits">Each file needs separate receiver approval. Receiver storage limits may be lower than this selection limit.</p>
      {error ? <p id="transfer-file-error" role="alert">{error}</p> : null}
    </div> : null}

    {snapshot.items.length > 0 ? <ol className="dl-queue-list" aria-label="Selected files in sharing order">
      {snapshot.items.map((item, index) => <QueueItem key={item.id} item={item} index={index} snapshot={snapshot}
        canRemove={snapshot.status === "Ready" || snapshot.status === "Paused"} remove={(itemId) => { setFeedback(null); return remove(itemId); }}
        activeTransferStatus={activeTransferStatus} />)}
    </ol> : null}

    {snapshot.status === "Paused" ? <p className="dl-queue-message">{pauseMessage(snapshot.pauseReason)}</p> : null}
    {snapshot.status === "Uncertain" ? <p className="dl-queue-message" role="alert">The exact outcome for this file could not be confirmed. It is not marked delivered. Reconcile its status or discard the remaining queue.</p> : null}
    {snapshot.status === "Cancelled" ? <p className="dl-queue-message">{snapshot.activeItemId ? "Remaining files are cancelled. The active transfer is still separate; use its Cancel transfer action above if you want to stop it." :
      snapshot.uncertainItemId && snapshot.pendingAdmissionItemId ? "Queue file references were discarded, but this admission has no exact transfer ID to reconcile. Its outcome remains unconfirmed and outgoing actions stay guarded until the session is reset or invalidated." :
        snapshot.uncertainItemId ? "Queue ownership was discarded, but the unresolved transfer outcome is still unconfirmed." : "The remaining files were cancelled."}</p> : null}
    {snapshot.status === "Finished" ? <p className="dl-queue-message">Queue finished: {snapshot.completedCount} delivered and {snapshot.unsuccessfulCount} unsuccessful.</p> : null}

    <div className="dl-queue-actions">
      {snapshot.status === "Ready" ? <button type="button" className="dl-button dl-button--primary" disabled={disabled || snapshot.queuedCount === 0}
        onClick={() => {
          const flow = createDiagnosticFlow();
          recordDiagnosticEvent("sharing_click_received", { result: "accepted" }, flow);
          recordDiagnosticEvent("sharing_click_handler_entered", { result: "started" }, flow);
          recordDiagnosticEvent("queue_start_invoked", { queueState: snapshot.status, queuedCount: snapshot.queuedCount }, flow);
          setFeedback(null);
          void start().then((started) => recordDiagnosticEvent("admission_result", { result: started ? "started" : "not_started" }, flow),
            () => recordDiagnosticEvent("admission_result", { result: "failed", errorCode: "unknown" }, flow));
        }}>Start sharing</button> : null}
      {snapshot.status === "Starting" ? <span className="dl-queue-action-note">Starting the next file request…</span> : null}
      {snapshot.status === "Paused" && snapshot.queuedCount > 0 && snapshot.activeItemId === null && snapshot.pendingAdmissionItemId === null ? <button type="button" className="dl-button dl-button--primary" disabled={disabled}
        onClick={() => { setFeedback(null); void continueQueue(); }}>Continue sharing</button> : null}
      {snapshot.status === "Paused" && snapshot.activeItemId !== null ? <button type="button" className="dl-button" disabled={disabled}
        onClick={() => { setFeedback(null); void reconcile(); }}>Reconcile active transfer</button> : null}
      {canStop ? <button type="button" className="dl-button" onClick={() => { setFeedback(null); cancelRemaining(); }}>
        Cancel remaining files</button> : null}
      {snapshot.status === "Uncertain" ? <>
        <button type="button" className="dl-button" disabled={disabled} onClick={() => { setFeedback(null); void reconcile(); }}>Reconcile outcome</button>
        <button type="button" className="dl-button" onClick={() => { setFeedback(null); discard(); }}>Discard queue</button>
      </> : null}
      {snapshot.status === "Cancelled" && snapshot.uncertainItemId && snapshot.activeItemId ?
        <button type="button" className="dl-button" disabled={disabled} onClick={() => { setFeedback(null); void reconcile(); }}>Reconcile unresolved transfer</button> : null}
      {canClear ? <button type="button" className="dl-button" onClick={() => { setFeedback(null); setError(null); clear(); }}>Clear batch</button> : null}
    </div>
  </section>;
}

function QueueItem({ item, index, snapshot, canRemove, remove, activeTransferStatus }: { item: FileQueueItemSnapshot; index: number;
  snapshot: FileQueueSnapshot; canRemove: boolean; remove(itemId: string): boolean; activeTransferStatus: string | null }) {
  const uncertain = snapshot.uncertainItemId === item.id;
  const admissionPending = snapshot.status === "Starting" && snapshot.pendingAdmissionItemId === item.id;
  const label = uncertain ? "Outcome uncertain" : admissionPending ? "Requesting receiver approval" : item.status === "Completed" ? "Delivered" : item.status === "Active" ? activeTransferLabel(activeTransferStatus) :
    item.status === "Queued" ? "Queued" : item.status === "Rejected" ? "Receiver declined" : item.status === "Cancelled" ? "Cancelled" :
      item.status === "Failed" ? "Failed" : "Not sent";
  return <li className={`dl-queue-item dl-queue-item--${uncertain ? "uncertain" : item.status.toLowerCase()}`}>
    <span className="dl-queue-item__order" aria-hidden="true">{index + 1}</span>
    <div className="dl-queue-item__details">
      <span className="dl-queue-item__name" title={item.fileName}>{item.fileName}</span>
      <span className="dl-queue-item__meta">{formatSize(item.size)} · {label}</span>
    </div>
    {canRemove && item.status === "Queued" && !uncertain ? <button type="button" className="dl-button dl-queue-remove"
      aria-label={`Remove file ${index + 1}, ${item.fileName}, from sharing queue`} onClick={() => remove(item.id)}>Remove</button> : null}
  </li>;
}

function queueAnnouncement(snapshot: FileQueueSnapshot): string {
  switch (snapshot.status) {
    case "Empty": return "No files selected.";
    case "Ready": return snapshot.itemCount === 0 ? "No files selected." : `${snapshot.itemCount} files selected. Start sharing when ready.`;
    case "Starting": return "Requesting receiver approval for the next file.";
    case "Running": return "A file transfer is active. Later files wait for confirmed completion.";
    case "Paused": return pauseMessage(snapshot.pauseReason);
    case "Uncertain": return "A file outcome is uncertain. No next file will start.";
    case "Finished": return `File queue finished. ${snapshot.completedCount} delivered; ${snapshot.unsuccessfulCount} unsuccessful.`;
    case "Cancelled": return "Remaining file sharing is cancelled.";
    case "Invalidated": return "File queue cleared when the session ended.";
  }
}

function pauseMessage(reason: FileQueueSnapshot["pauseReason"]): string {
  switch (reason) {
    case "contention": return "Another transfer is active. This file remains queued; continue when the outgoing transfer slot is available.";
    case "transport_unavailable": return "The local peer connection is not ready. This file remains queued.";
    case "transport_interrupted": return "The peer connection was interrupted. The active transfer must be reconciled; remaining files stay queued and will not restart automatically.";
    case "rejected": return "The receiver declined this file. It will not be retried automatically.";
    case "cancelled": return "The active file was cancelled. It will not be retried automatically.";
    case "failed": return "The active file failed. It will not be retried automatically.";
    case "capacity_exhausted": return "The receiver could not reserve space for this file. Receiver capacity is not known in advance.";
    case "admission_rejected": return "The file request was not admitted. The file remains queued; continue to explicitly try again.";
    default: return "Sharing is paused. Review the current transfer before continuing.";
  }
}

function activeTransferLabel(status: string | null): string {
  if (status === "Requested") return "Waiting for receiver approval";
  if (status === "Verifying") return "Finalizing transfer";
  return "Transfer active";
}

function addedFilesMessage(added: number, duplicates: number): string {
  const addition = `Added ${added} ${added === 1 ? "file" : "files"}`;
  return duplicates === 0 ? `${addition} to the queue.` : `${addition}; skipped ${duplicates} probable ${duplicates === 1 ? "duplicate" : "duplicates"}.`;
}

function duplicateFilesFeedback(duplicates: number): QueueFeedback {
  return duplicates === 1
    ? { title: "Duplicate file skipped", message: "This file is already in your queue. No additional copy was added." }
    : { title: "Duplicate files skipped", message: `${duplicates} probable duplicate files were skipped because they are already selected.` };
}

function addFailureMessage(result: Extract<FileQueueAddResult, { kind: "rejected" }>): string {
  switch (result.reason) {
    case "too_many_items": return `A batch can contain up to ${FILE_QUEUE_LIMITS.maxItems} files. Nothing was added.`;
    case "aggregate_too_large": return `The combined selection exceeds ${formatSize(FILE_QUEUE_LIMITS.maxAggregateBytes)}. Nothing was added.`;
    case "file_too_large": return `A file exceeds ${formatSize(FILE_QUEUE_LIMITS.maxFileBytes)}. Nothing was added.`;
    case "empty_selection": return "Choose at least one file.";
    case "invalid_metadata": return "One or more files have unsupported names or metadata. Nothing was added.";
    case "invalid_state": return "Files cannot be added after sharing starts. Nothing was added.";
    case "stale_binding": return "The session is no longer ready for file selection.";
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MiB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KiB`;
  return `${bytes.toLocaleString()} bytes`;
}

function safePerformanceNow(): number { try { return typeof performance !== "undefined" ? performance.now() : 0; } catch { return 0; } }
