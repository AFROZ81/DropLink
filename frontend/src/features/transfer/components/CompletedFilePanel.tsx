import { useState, useSyncExternalStore } from "react";
import type { CompletedFileOwner, CompletedFileRecord } from "../engine/completedFileOwner";
import { RECEIVED_FILE_LIMITS } from "../engine/completedFileOwner";

export function CompletedFilePanel({ owner }: { owner: CompletedFileOwner }) {
  const files = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getSnapshot);
  const [initiatingId, setInitiatingId] = useState<string | null>(null);
  const [downloadFailure, setDownloadFailure] = useState<string | null>(null);
  const [copyResult, setCopyResult] = useState<{ id: string; success: boolean } | null>(null);
  const visibleFiles = files.items.filter((item) => item.backendStatus !== "Pending");
  const pendingFiles = files.items.filter((item) => item.backendStatus === "Pending");
  const retainedFileCount = files.items.filter((item) => item.kind === "File").length + files.reservedCount;
  if (files.items.length === 0) return null;
  const download = (file: CompletedFileRecord) => {
    if (initiatingId === file.id) return;
    setInitiatingId(file.id);
    let url: string | null;
    try { url = owner.createDownloadUrl(file.id); } catch { setDownloadFailure(file.id); setInitiatingId(null); return; }
    if (!url) { setInitiatingId(null); return; }
    setDownloadFailure(null);
    let link: HTMLAnchorElement | null = null;
    try {
      link = document.createElement("a"); link.href = url; link.download = file.fileName ?? "received-file"; link.rel = "noopener";
      document.body.appendChild(link); link.click();
    } catch { setDownloadFailure(file.id); }
    finally { try { link?.remove(); } catch { /* Owner retention timer revokes the URL. */ } setInitiatingId(null); }
  };
  const copy = async (item: CompletedFileRecord) => {
    const text = owner.getText(item.id);
    if (text === null) { setCopyResult({ id: item.id, success: false }); return; }
    try {
      if (!navigator.clipboard?.writeText) throw new Error("unavailable");
      await navigator.clipboard.writeText(text);
      setCopyResult({ id: item.id, success: true });
    } catch { setCopyResult({ id: item.id, success: false }); }
  };
  return <section aria-labelledby="completed-file-heading" className="dl-transfer-card mx-auto mt-6 max-w-xl rounded-2xl border border-emerald-200 bg-white p-5 shadow-sm sm:p-6">
    <h2 id="completed-file-heading" className="text-lg font-semibold text-slate-950">Received content</h2>
    <div className="mt-2 space-y-1 text-sm text-slate-700">
      <p>{visibleFiles.length} available item{visibleFiles.length === 1 ? "" : "s"}.</p>
      <p>Files: {retainedFileCount} of {RECEIVED_FILE_LIMITS.maxFiles} slots · {formatBytes(files.retainedBytes + files.reservedPayloadBytes)} of {formatBytes(RECEIVED_FILE_LIMITS.maxRetainedBytes)} retained or reserved · up to {formatBytes(RECEIVED_FILE_LIMITS.maxFileBytes)} per file.</p>
      <p>Text and links: {files.textLinkItems + files.textLinkReservedItems} of 50 items · {formatBytes(files.textLinkRetainedBytes + files.textLinkReservedBytes)} of 1 MiB retained or reserved · up to 30,000 bytes and 10,000 text units per item.</p>
      <p className="text-xs text-slate-600">Pending items also use capacity. The file memory budget is an estimate of {formatBytes(RECEIVED_FILE_LIMITS.maxEstimatedBytes)} and incoming file assembly uses a 4× estimate. Estimated text and link memory use is {formatBytes(files.textLinkEstimatedBytes)}. Actual browser memory use is not measured.</p>
    </div>
    {pendingFiles.length > 0 ? <p className="mt-1 text-sm text-slate-600">{pendingFiles.length} pending item{pendingFiles.length === 1 ? " is" : "s are"} hidden until finalized and still counted against capacity.</p> : null}
    <ul className="mt-4 space-y-3">
      {visibleFiles.map((file) => <li key={file.id} className="rounded-lg border border-slate-200 p-4">
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{file.kind}</p>
        {file.kind === "File" ? <><p className="break-words text-sm font-medium text-slate-900">{file.fileName}</p><p className="mt-1 text-sm text-slate-700">{formatBytes(file.size)}</p></> :
          <><div className="mt-2 max-h-48 overflow-auto rounded bg-slate-50 p-3 text-sm text-slate-800"><pre className="whitespace-pre-wrap break-all font-sans">{owner.getText(file.id) ?? ""}</pre></div>
            <p className="mt-1 text-xs text-slate-600">{file.utf16CodeUnits ?? 0} UTF-16 code units · {file.size} UTF-8 bytes{file.kind === "Link" ? " · displayed as text; not opened" : ""}</p></>}
        <p role="status" className="mt-2 text-sm text-slate-700">{completionMessage(file.backendStatus, file.kind)}</p>
        {downloadFailure === file.id ? <p role="alert" className="mt-2 text-sm text-red-700">The download could not be started. Try again.</p> : null}
        {copyResult?.id === file.id ? <p role={copyResult.success ? "status" : "alert"} className={`mt-2 text-sm ${copyResult.success ? "text-emerald-800" : "text-amber-800"}`}>{copyResult.success ? "Copied." : "Copy was unavailable or denied. Select the displayed text and copy it manually."}</p> : null}
        <div className="mt-3 flex flex-wrap gap-3">
          {file.kind === "File" ? <button type="button" onClick={() => download(file)} disabled={initiatingId === file.id} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white hover:bg-blue-800 disabled:opacity-50">{initiatingId === file.id ? "Preparing download…" : "Download"}</button> :
            <button type="button" onClick={() => void copy(file)} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white hover:bg-blue-800">{file.kind === "Text" ? "Copy text" : "Copy link"}</button>}
          <button type="button" onClick={() => { owner.remove(file.id); if (downloadFailure === file.id) setDownloadFailure(null); if (initiatingId === file.id) setInitiatingId(null); if (copyResult?.id === file.id) setCopyResult(null); }} className="rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50">Remove</button>
        </div>
      </li>)}
    </ul>
    <button type="button" onClick={() => { for (const file of visibleFiles) owner.remove(file.id); setInitiatingId(null); setDownloadFailure(null); }} className="mt-4 rounded-lg border border-slate-300 px-4 py-2 font-semibold text-slate-800 hover:bg-slate-50">Clear all</button>
  </section>;
}

function completionMessage(status: CompletedFileRecord["backendStatus"], kind: CompletedFileRecord["kind"]): string {
  if (kind === "File") {
    if (status === "Completed") return "Verified locally. Backend completion confirmed.";
    if (status === "Failed") return "Verified locally. Backend reports failure; this file remains available.";
    if (status === "Pending") return "File received. Confirming transfer completion…";
    return "Verified locally. Backend completion is unconfirmed.";
  }
  const noun = kind.toLowerCase();
  if (status === "Completed") return `Validated locally. Backend ${noun} completion confirmed.`;
  if (status === "Failed") return `Validated locally. Backend reports failure; this ${noun} remains available.`;
  if (status === "Pending") return `${noun} received. Confirming transfer completion…`;
  return `Validated locally. Backend ${noun} completion is unconfirmed.`;
}
function formatBytes(bytes: number): string {
  if (bytes < 1_024) return `${bytes} byte${bytes === 1 ? "" : "s"}`;
  return bytes < 1_048_576 ? `${(bytes / 1_024).toFixed(1)} KiB` : `${(bytes / 1_048_576).toFixed(1)} MiB`;
}
