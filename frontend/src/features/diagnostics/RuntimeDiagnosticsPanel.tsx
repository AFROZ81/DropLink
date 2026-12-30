import { useState, useSyncExternalStore } from "react";
import { clearDiagnosticEvents, exportDiagnosticReport, getDiagnosticView, isRuntimeDiagnosticsEnabled, subscribeDiagnosticView } from "./runtimeDiagnostics";

export function RuntimeDiagnosticsPanel() {
  const view = useSyncExternalStore(subscribeDiagnosticView, getDiagnosticView, getDiagnosticView);
  const [open, setOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  if (!isRuntimeDiagnosticsEnabled()) return null;
  const copyReport = async () => {
    try {
      if (!navigator.clipboard?.writeText) { setCopyStatus("Clipboard access is unavailable in this browser context."); return; }
      await navigator.clipboard.writeText(exportDiagnosticReport());
      setCopyStatus("Sanitized report copied.");
    } catch { setCopyStatus("Could not copy the report. No diagnostic data was uploaded."); }
  };
  const snapshot = view.snapshot;
  const eligibility = view.eligibility;
  return <>
    <button type="button" className="fixed bottom-3 right-3 z-[90] rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs font-semibold text-[var(--text)] shadow-lg"
      aria-expanded={open} aria-controls="runtime-diagnostics-drawer" onClick={() => setOpen((current) => !current)}>
      {open ? "Close diagnostics" : "Diagnostics"}
    </button>
    {open ? <aside id="runtime-diagnostics-drawer" aria-label="Local runtime diagnostics" className="fixed inset-x-2 bottom-14 z-[90] max-h-[75vh] overflow-auto rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4 text-[var(--text)] shadow-2xl sm:inset-x-auto sm:right-3 sm:w-[min(34rem,calc(100vw-1.5rem))]">
      <header className="flex items-start justify-between gap-3">
        <div><h2 className="text-base font-semibold">Local runtime diagnostics</h2><p className="text-xs text-[var(--muted)]">Opt-in, memory-only, last {view.events.length} of 300 safe events.</p></div>
        <button type="button" className="rounded border border-[var(--border)] px-2 py-1 text-xs" onClick={() => setOpen(false)}>Close</button>
      </header>
      <section className="mt-4" aria-labelledby="diagnostic-snapshot-heading">
        <h3 id="diagnostic-snapshot-heading" className="text-sm font-semibold">Current state</h3>
        {snapshot ? <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
          <SnapshotRow label="Session" value={snapshot.sessionState} /><SnapshotRow label="Role" value={snapshot.role} />
          <SnapshotRow label="Backend transport" value={snapshot.transport} /><SnapshotRow label="SignalR" value={snapshot.signalR} />
          <SnapshotRow label="Peer generation" value={snapshot.peerGeneration} /><SnapshotRow label="Native connection" value={snapshot.connection} />
          <SnapshotRow label="ICE" value={snapshot.ice} /><SnapshotRow label="Signaling" value={snapshot.signaling} />
          <SnapshotRow label="DataChannel" value={snapshot.dataChannel} /><SnapshotRow label="Epoch" value={snapshot.epoch} />
          <SnapshotRow label="Readiness generation" value={snapshot.readinessGeneration} /><SnapshotRow label="Recovery" value={snapshot.recoveryPhase} />
          <SnapshotRow label="Recovery purpose" value={snapshot.recoveryPurpose} /><SnapshotRow label="Eligible" value={snapshot.recoveryEligible} />
          <SnapshotRow label="Local ready" value={snapshot.localReady} /><SnapshotRow label="Backend ready" value={snapshot.authoritativeReady} />
          <SnapshotRow label="Overall deadline ms" value={snapshot.deadlineRemainingMs} /><SnapshotRow label="Passive deadline ms" value={snapshot.passiveRemainingMs} />
          <SnapshotRow label="Replacement deadline ms" value={snapshot.replacementRemainingMs} />
        </dl> : <p className="mt-2 text-xs text-[var(--muted)]">No approved session snapshot is currently available.</p>}
      </section>
      <section className="mt-4" aria-labelledby="diagnostic-eligibility-heading">
        <h3 id="diagnostic-eligibility-heading" className="text-sm font-semibold">Start Sharing eligibility</h3>
        {eligibility ? <>
          <p className="mt-1 text-xs">{eligibility.available ? "Available" : "Unavailable"} · local preparation {eligibility.localPreparationEligible ? "available" : "unavailable"} · outgoing {eligibility.outgoingEligible ? "eligible" : "blocked"}</p>
          <p className="mt-1 text-xs">Queue {eligibility.queueState ?? "unknown"} · owned {eligibility.queueOwned ? "yes" : "no"} · {eligibility.queuedCount} queued of {eligibility.queueCount} · active transfer {eligibility.active ? "yes" : "no"} · pending admission {eligibility.pendingAdmission ? "yes" : "no"}</p>
          {eligibility.reasons.length ? <ul className="mt-1 list-inside list-disc text-xs">{eligibility.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul> : null}
        </> : <p className="mt-1 text-xs text-[var(--muted)]">Sharing controls are not currently rendered.</p>}
      </section>
      <section className="mt-4" aria-labelledby="diagnostic-events-heading">
        <h3 id="diagnostic-events-heading" className="text-sm font-semibold">Timeline</h3>
        <ol className="mt-2 max-h-52 space-y-2 overflow-auto text-xs">
          {view.events.length === 0 ? <li className="text-[var(--muted)]">No events recorded yet.</li> : view.events.map((event) =>
            <li key={event.sequence} className="border-l-2 border-[var(--border)] pl-2">
              <span className="font-mono text-[var(--muted)]">+{event.elapsedMs}ms #{event.sequence}</span> {event.category}/{event.name}
              {event.flow ? <span> · flow #{event.flow}</span> : null}
              {Object.keys(event.fields).length ? <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[10px]">{JSON.stringify(event.fields)}</pre> : null}
            </li>)}</ol>
      </section>
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="button" className="rounded bg-[var(--accent)] px-3 py-2 text-xs font-semibold text-white" onClick={() => void copyReport()}>Copy sanitized report</button>
        <button type="button" className="rounded border border-[var(--border)] px-3 py-2 text-xs font-semibold" onClick={() => { clearDiagnosticEvents(); setCopyStatus(""); }}>Clear events</button>
      </div>
      <p className="mt-2 min-h-4 text-xs" role="status" aria-live="polite">{copyStatus}</p>
      <p className="mt-2 text-[10px] text-[var(--muted)]">No credentials, content, filenames, identifiers or raw errors are collected. Reports stay on this device until copied.</p>
    </aside> : null}
  </>;
}

function SnapshotRow({ label, value }: { label: string; value: unknown }) {
  return <div className="min-w-0"><dt className="text-[var(--muted)]">{label}</dt><dd className="break-words font-mono">{value === null || value === undefined ? "—" : String(value)}</dd></div>;
}
