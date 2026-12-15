import { createContext, useContext } from "react";
import type { SessionState } from "../model/sessionState";

export interface SessionContextValue {
  state: SessionState;
  create(): Promise<boolean>;
  join(pairingCode: string): Promise<boolean>;
  refreshStatus(): Promise<boolean>;
  approvePending(expectedParticipantId: string): Promise<boolean>;
  rejectPending(expectedParticipantId: string): Promise<boolean>;
  withdraw(): Promise<boolean>;
  close(): Promise<boolean>;
  reconnectRealtime(): Promise<boolean>;
  dismissOutcome(): void;
  reset(): void;
}

export const SessionContext = createContext<SessionContextValue | null>(null);

export function useSession(): SessionContextValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must be used within SessionProvider.");
  return value;
}
