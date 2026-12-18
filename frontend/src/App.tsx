import { useEffect, useRef } from "react";
import BackendHealthStatus from "./features/backendHealth/BackendHealthStatus";
import { CreatorWaiting } from "./features/session/pairing/CreatorWaiting";
import { JoinerWaiting } from "./features/session/pairing/JoinerWaiting";
import { PeerApproval } from "./features/session/pairing/PeerApproval";
import { SessionEntry } from "./features/session/pairing/SessionEntry";
import { SessionProvider } from "./features/session/state/SessionProvider";
import { useSession } from "./features/session/state/useSession";
import { SessionStatusPanel } from "./features/session/components/SessionStatusPanel";
import { ApplicationErrorBoundary } from "./ApplicationErrorBoundary";
import { TransferPanel } from "./features/transfer/components/TransferPanel";
import { CompletedFilePanel } from "./features/transfer/components/CompletedFilePanel";

function SessionExperience() {
  const { state, completedFileOwner } = useSession();
  const session = state.session;
  const viewKey = session
    ? `${session.sessionId}:${session.status}:${session.pendingParticipantId ?? ""}:${session.reconciliationRequired}`
    : `entry:${state.outcome ?? "none"}`;
  const previousView = useRef(viewKey);
  useEffect(() => {
    if (previousView.current === viewKey) return;
    previousView.current = viewKey;
    const frame = window.requestAnimationFrame(() => {
      document.querySelector<HTMLElement>("[data-session-focus]")?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [viewKey]);

  const creatorWaiting = session?.status === "WaitingForPeer" && session.role === "Creator" && !session.reconciliationRequired;
  const joinerWaiting = session?.status === "AwaitingApproval" && session.role === "Joiner" && !session.reconciliationRequired;
  const creatorApproval = session?.status === "AwaitingApproval" && session.role === "Creator" &&
    !session.reconciliationRequired && isParticipantId(session.pendingParticipantId);

  return (
    <>
      {session === null ? <SessionEntry state={state} /> : null}
      {creatorWaiting ? <CreatorWaiting state={state} /> : null}
      {joinerWaiting ? <JoinerWaiting state={state} /> : null}
      {creatorApproval && session?.pendingParticipantId ? <PeerApproval key={session.pendingParticipantId}
        expectedParticipantId={session.pendingParticipantId} isCurrentRequest={creatorApproval}
        signalR={state.signalR} operationPending={state.pendingOperations.length > 0} /> : null}
      {session !== null && !creatorWaiting && !joinerWaiting && !creatorApproval ? <SessionStatusPanel state={state} /> : null}
      {session?.status === "Connected" && session.permission === "Approved" ? <TransferPanel /> : null}
      {completedFileOwner ? <CompletedFilePanel owner={completedFileOwner} /> : null}
    </>
  );
}

function App() {
  return (
    <ApplicationErrorBoundary>
      <SessionProvider>
        <main className="min-h-screen px-4 py-8 sm:px-8 sm:py-12">
          <div className="mx-auto w-full max-w-5xl">
            <header className="mb-8 text-center sm:mb-10">
              <p className="text-sm font-semibold uppercase tracking-[0.18em] text-blue-700">Secure cross-device sharing</p>
              <h1 className="mt-3 text-4xl font-bold tracking-tight text-slate-950 sm:text-5xl">DropLink</h1>
              <p className="mt-2 text-lg font-medium text-slate-700 sm:text-xl">Connect. Share. Done.</p>
            </header>
            <SessionExperience />
            <section aria-label="Service diagnostics" className="mx-auto mt-8 max-w-xl">
              <BackendHealthStatus />
            </section>
            <p className="mt-8 text-center text-xs text-slate-500">DropLink is under active development.</p>
          </div>
        </main>
      </SessionProvider>
    </ApplicationErrorBoundary>
  );
}

export default App;

function isParticipantId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
