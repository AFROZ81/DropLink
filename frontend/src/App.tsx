import { useEffect, useRef, useState } from "react";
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
import { ThemeProvider } from "./features/theme/ThemeProvider";
import { ThemeSelector } from "./features/theme/ThemeSelector";
import { DropLinkBrand } from "./shared/branding/DropLinkBrand";
import { NetworkHint } from "./shared/ui/NetworkHint";
import { PairingFragmentConsumer } from "./features/session/pairing/pairingUrl";
import { RuntimeDiagnosticsPanel } from "./features/diagnostics/RuntimeDiagnosticsPanel";
import { configureRuntimeDiagnosticsFromSearch } from "./features/diagnostics/runtimeDiagnostics";

const pairingFragmentConsumer = new PairingFragmentConsumer();
if (typeof window !== "undefined") configureRuntimeDiagnosticsFromSearch(window.location.search);

function SessionExperience() {
  const { state, completedFileOwner, retryConnection } = useSession();
  const [initialPairing] = useState(() => state.session === null
    ? { code: pairingFragmentConsumer.consume(window.location, window.history), generation: state.generation }
    : null);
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
      {session === null ? <SessionEntry state={state} initialPairingCode={initialPairing?.generation === state.generation ? initialPairing.code : null} /> : null}
      {creatorWaiting ? <CreatorWaiting state={state} /> : null}
      {joinerWaiting ? <JoinerWaiting state={state} /> : null}
      {creatorApproval && session?.pendingParticipantId ? <PeerApproval key={session.pendingParticipantId}
        expectedParticipantId={session.pendingParticipantId} isCurrentRequest={creatorApproval}
        signalR={state.signalR} operationPending={state.pendingOperations.length > 0} /> : null}
      {session !== null && !creatorWaiting && !joinerWaiting && !creatorApproval ? <SessionStatusPanel state={state} onRetryConnection={retryConnection} /> : null}
      {(session?.status === "Connecting" || session?.status === "Connected") && session.permission === "Approved" ? <TransferPanel /> : null}
      {completedFileOwner ? <CompletedFilePanel owner={completedFileOwner} /> : null}
      <RuntimeDiagnosticsPanel />
    </>
  );
}

function App() {
  return (
    <ApplicationErrorBoundary>
      <ThemeProvider>
      <SessionProvider>
        <div className="dl-shell">
          <header className="dl-header"><DropLinkBrand /><ThemeSelector /></header>
          <NetworkHint />
          <main className="dl-main"><SessionExperience />
            <section aria-label="Service diagnostics" className="dl-health">
              <BackendHealthStatus />
            </section>
          </main>
          <footer className="dl-footer">Connect. Share. Done.</footer>
        </div>
      </SessionProvider>
      </ThemeProvider>
    </ApplicationErrorBoundary>
  );
}

export default App;

function isParticipantId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
