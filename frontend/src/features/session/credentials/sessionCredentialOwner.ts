export interface ParticipantCredentialBinding {
  sessionId: string;
  participantId: string;
  credential: string;
}

/** Private, process-memory credential holder; never place this instance in React state. */
export class SessionCredentialOwner {
  #binding: ParticipantCredentialBinding | null = null;

  set(binding: ParticipantCredentialBinding): void {
    this.clear();
    this.#binding = { ...binding };
  }

  async use<T>(sessionId: string, participantId: string, action: (credential: string) => Promise<T>): Promise<T | null> {
    const binding = this.#binding;
    if (!binding || binding.sessionId !== sessionId || binding.participantId !== participantId) return null;
    return action(binding.credential);
  }

  hasBinding(sessionId: string, participantId: string): boolean {
    return this.#binding?.sessionId === sessionId && this.#binding.participantId === participantId;
  }

  clear(): void {
    if (this.#binding) this.#binding = null;
  }
}
