namespace DropLink.Core.Sessions;

/// <summary>Shared in-process synchronization boundary for session and session-bound ticket state.</summary>
public sealed class SessionSynchronization
{
    public object Gate { get; } = new();
}

public interface ISessionSynchronizationAccessor
{
    SessionSynchronization Synchronization { get; }
}
