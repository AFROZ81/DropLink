using System.Security.Cryptography;
using DropLink.Core.Sessions;

namespace DropLink.Api.RealTime;

public interface IConnectionTicketStore
{
    ConnectionTicketIssueResult Issue(AuthenticatedParticipant participant, Guid? recoveryCycleId = null);
    AuthenticatedParticipant? Consume(Guid sessionId, string? ticket);
    ConsumedConnectionTicket? ConsumeForConnection(Guid sessionId, string? ticket);
    int RevokeParticipant(Guid sessionId, Guid participantId);
    int RevokeSession(Guid sessionId);
    int CleanupExpired();
}

public sealed record ConsumedConnectionTicket(AuthenticatedParticipant Participant, Guid? RecoveryCycleId);

public enum ConnectionTicketIssueError { None, Unauthorized, CapacityReached, Unavailable }

public sealed record ConnectionTicket(string Value, DateTimeOffset ExpiresAt)
{
    public override string ToString() => $"{nameof(ConnectionTicket)} {{ ExpiresAt = {ExpiresAt} }}";
}

public sealed record ConnectionTicketIssueResult(ConnectionTicketIssueError Error, ConnectionTicket? Ticket = null)
{
    public bool Succeeded => Error == ConnectionTicketIssueError.None;
}

public sealed class InMemoryConnectionTicketStore : IConnectionTicketStore
{
    private static readonly TimeSpan TicketLifetime = TimeSpan.FromSeconds(30);
    private readonly Dictionary<string, TicketRecord> _byVerifier = new(StringComparer.Ordinal);
    private readonly Dictionary<ParticipantKey, string> _byParticipant = [];
    private readonly int _capacity;
    private readonly TimeProvider _timeProvider;
    private readonly ISessionManager _sessions;
    private readonly SessionSynchronization _synchronization;

    public InMemoryConnectionTicketStore(int capacity, TimeProvider timeProvider, ISessionManager sessions, SessionSynchronization? synchronization = null)
    {
        if (capacity <= 0) throw new ArgumentOutOfRangeException(nameof(capacity));
        _capacity = capacity;
        _timeProvider = timeProvider;
        _sessions = sessions;
        _synchronization = synchronization ?? (sessions as ISessionSynchronizationAccessor)?.Synchronization ?? new SessionSynchronization();
    }

    public int Capacity => _capacity;

    public int ActiveCount
    {
        get
        {
            lock (_synchronization.Gate)
            {
                RemoveExpired(_timeProvider.GetUtcNow());
                return _byVerifier.Count;
            }
        }
    }

    public ConnectionTicketIssueResult Issue(AuthenticatedParticipant participant, Guid? recoveryCycleId = null)
    {
        var random = RandomNumberGenerator.GetBytes(32);
        var verifierBytes = SHA256.HashData(random);
        try
        {
            var rawTicket = EncodeBase64Url(random);
            var verifier = Convert.ToHexString(verifierBytes);
            var key = new ParticipantKey(participant.SessionId, participant.ParticipantId);
            DateTimeOffset expiresAt;
            lock (_synchronization.Gate)
            {
                var now = _timeProvider.GetUtcNow();
                RemoveExpired(now);
                var current = _sessions.ResolveTicketParticipant(participant.SessionId, participant.ParticipantId);
                if (current != participant) return new(ConnectionTicketIssueError.Unauthorized);
                var authorization = _sessions.GetConnectionTicketAuthorization(participant, recoveryCycleId);
                if (authorization is null) return new(ConnectionTicketIssueError.Unavailable);

                expiresAt = now + TicketLifetime;
                if (authorization.AuthorizationDeadline is { } authorizationDeadline && authorizationDeadline < expiresAt)
                    expiresAt = authorizationDeadline;
                if (expiresAt <= now) return new(ConnectionTicketIssueError.Unavailable);

                var hasPrevious = _byParticipant.TryGetValue(key, out var previousVerifier);
                if (!hasPrevious && _byVerifier.Count >= _capacity)
                    return new(ConnectionTicketIssueError.CapacityReached);
                if (_byVerifier.ContainsKey(verifier)) return new(ConnectionTicketIssueError.Unavailable);

                var record = new TicketRecord(participant, verifier, expiresAt, authorization.RecoveryCycleId);
                _byVerifier.EnsureCapacity(_byVerifier.Count + 1);
                if (!hasPrevious) _byParticipant.EnsureCapacity(_byParticipant.Count + 1);

                // All ordinary rejection paths have been checked and storage capacity prepared.
                // The shared gate keeps this budget commit and the ticket replacement indivisible
                // to other session/ticket operations.
                if (authorization.RecoveryCycleId is { } cycleId && !_sessions.TryUseRecoveryTicketBudget(participant, cycleId))
                    return new(ConnectionTicketIssueError.Unavailable);

                _byVerifier.Add(verifier, record);
                if (hasPrevious) _byParticipant[key] = verifier;
                else _byParticipant.Add(key, verifier);
                if (hasPrevious) Remove(previousVerifier!);
            }

            return new(ConnectionTicketIssueError.None, new(rawTicket, expiresAt));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(random);
            CryptographicOperations.ZeroMemory(verifierBytes);
        }
    }

    public int RevokeParticipant(Guid sessionId, Guid participantId)
    {
        lock (_synchronization.Gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (!_byParticipant.TryGetValue(key, out var verifier)) return 0;
            Remove(verifier);
            return 1;
        }
    }

    public int RevokeSession(Guid sessionId)
    {
        lock (_synchronization.Gate)
        {
            var verifiers = _byVerifier.Where(entry => entry.Value.Participant.SessionId == sessionId).Select(entry => entry.Key).ToArray();
            foreach (var verifier in verifiers) Remove(verifier);
            return verifiers.Length;
        }
    }

    public AuthenticatedParticipant? Consume(Guid sessionId, string? ticket)
        => ConsumeForConnection(sessionId, ticket)?.Participant;

    public ConsumedConnectionTicket? ConsumeForConnection(Guid sessionId, string? ticket)
    {
        if (!TryDecodeCanonicalTicket(ticket, out var ticketBytes)) return null;
        var verifierBytes = SHA256.HashData(ticketBytes);
        TicketRecord? record = null;
        try
        {
            var verifier = Convert.ToHexString(verifierBytes);
            lock (_synchronization.Gate)
            {
                RemoveExpired(_timeProvider.GetUtcNow());
                if (!_byVerifier.TryGetValue(verifier, out var candidate) || candidate.Participant.SessionId != sessionId)
                    return null;
                if (!_sessions.TryConsumeConnectionTicketAuthorization(candidate.Participant, candidate.RecoveryCycleId))
                {
                    Remove(verifier);
                    return null;
                }
                record = candidate;
                Remove(verifier);
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(ticketBytes);
            CryptographicOperations.ZeroMemory(verifierBytes);
        }

        return new ConsumedConnectionTicket(record!.Participant, record.RecoveryCycleId);
    }

    public int CleanupExpired()
    {
        TicketRecord[] remaining;
        int removed;
        lock (_synchronization.Gate)
        {
            removed = RemoveExpired(_timeProvider.GetUtcNow());
            remaining = _byVerifier.Values.ToArray();
        }

        foreach (var record in remaining)
        {
            lock (_synchronization.Gate)
            {
                if (_byVerifier.TryGetValue(record.Verifier, out var current) && current == record &&
                    !_sessions.IsConnectionTicketAuthorizationCurrent(record.Participant, record.RecoveryCycleId))
                {
                    Remove(record.Verifier);
                    removed++;
                }
            }
        }
        return removed;
    }

    private int RemoveExpired(DateTimeOffset now)
    {
        var expired = _byVerifier.Where(entry => entry.Value.ExpiresAt <= now).Select(entry => entry.Key).ToArray();
        foreach (var verifier in expired) Remove(verifier);
        return expired.Length;
    }

    private void Remove(string verifier)
    {
        if (!_byVerifier.Remove(verifier, out var record)) return;
        var key = new ParticipantKey(record.Participant.SessionId, record.Participant.ParticipantId);
        if (_byParticipant.TryGetValue(key, out var indexedVerifier) && indexedVerifier == verifier)
            _byParticipant.Remove(key);
    }

    private static string EncodeBase64Url(byte[] value) =>
        Convert.ToBase64String(value).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static bool TryDecodeCanonicalTicket(string? ticket, out byte[] bytes)
    {
        bytes = [];
        if (ticket is null || ticket.Length != 43 || ticket.Any(character => !(char.IsAsciiLetterOrDigit(character) || character is '-' or '_')))
            return false;
        try
        {
            bytes = Convert.FromBase64String(ticket.Replace('-', '+').Replace('_', '/') + "=");
            if (bytes.Length == 32 && string.Equals(EncodeBase64Url(bytes), ticket, StringComparison.Ordinal)) return true;
            CryptographicOperations.ZeroMemory(bytes);
            bytes = [];
            return false;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private readonly record struct ParticipantKey(Guid SessionId, Guid ParticipantId);
    private sealed record TicketRecord(AuthenticatedParticipant Participant, string Verifier, DateTimeOffset ExpiresAt, Guid? RecoveryCycleId)
    {
        public override string ToString() => $"{nameof(TicketRecord)} {{ SessionId = {Participant.SessionId}, ParticipantId = {Participant.ParticipantId}, ExpiresAt = {ExpiresAt} }}";
    }
}
