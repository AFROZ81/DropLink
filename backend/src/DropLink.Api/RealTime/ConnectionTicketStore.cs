using System.Security.Cryptography;
using DropLink.Core.Sessions;

namespace DropLink.Api.RealTime;

public interface IConnectionTicketStore
{
    ConnectionTicketIssueResult Issue(AuthenticatedParticipant participant);
    AuthenticatedParticipant? Consume(Guid sessionId, string? ticket);
    int RevokeParticipant(Guid sessionId, Guid participantId);
    int RevokeSession(Guid sessionId);
    int CleanupExpired();
}

public enum ConnectionTicketIssueError { None, Unauthorized, CapacityReached }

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
    private readonly object _gate = new();
    private readonly Dictionary<string, TicketRecord> _byVerifier = new(StringComparer.Ordinal);
    private readonly Dictionary<ParticipantKey, string> _byParticipant = [];
    private readonly int _capacity;
    private readonly TimeProvider _timeProvider;
    private readonly ISessionManager _sessions;

    public InMemoryConnectionTicketStore(int capacity, TimeProvider timeProvider, ISessionManager sessions)
    {
        if (capacity <= 0) throw new ArgumentOutOfRangeException(nameof(capacity));
        _capacity = capacity;
        _timeProvider = timeProvider;
        _sessions = sessions;
    }

    public int Capacity => _capacity;

    public int ActiveCount
    {
        get
        {
            lock (_gate)
            {
                RemoveExpired(_timeProvider.GetUtcNow());
                return _byVerifier.Count;
            }
        }
    }

    public ConnectionTicketIssueResult Issue(AuthenticatedParticipant participant)
    {
        var random = RandomNumberGenerator.GetBytes(32);
        var verifierBytes = SHA256.HashData(random);
        try
        {
            var rawTicket = EncodeBase64Url(random);
            var verifier = Convert.ToHexString(verifierBytes);
            var key = new ParticipantKey(participant.SessionId, participant.ParticipantId);
            var now = _timeProvider.GetUtcNow();
            var expiresAt = now + TicketLifetime;
            lock (_gate)
            {
                RemoveExpired(now);
                // Validation and storage share the ticket lock with revocation. If a lifecycle
                // transition races this issuance, its subsequent revoke removes this record.
                var current = _sessions.ResolveTicketParticipant(participant.SessionId, participant.ParticipantId);
                if (current != participant) return new(ConnectionTicketIssueError.Unauthorized);
                if (_byParticipant.TryGetValue(key, out var previousVerifier))
                    Remove(previousVerifier);
                if (_byVerifier.Count >= _capacity)
                    return new(ConnectionTicketIssueError.CapacityReached);

                var record = new TicketRecord(participant.SessionId, participant.ParticipantId, verifier, expiresAt);
                _byVerifier.Add(verifier, record);
                _byParticipant.Add(key, verifier);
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
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (!_byParticipant.TryGetValue(key, out var verifier)) return 0;
            Remove(verifier);
            return 1;
        }
    }

    public int RevokeSession(Guid sessionId)
    {
        lock (_gate)
        {
            var verifiers = _byVerifier.Where(entry => entry.Value.SessionId == sessionId).Select(entry => entry.Key).ToArray();
            foreach (var verifier in verifiers) Remove(verifier);
            return verifiers.Length;
        }
    }

    public AuthenticatedParticipant? Consume(Guid sessionId, string? ticket)
    {
        if (!TryDecodeCanonicalTicket(ticket, out var ticketBytes)) return null;
        var verifierBytes = SHA256.HashData(ticketBytes);
        TicketRecord? record = null;
        try
        {
            var verifier = Convert.ToHexString(verifierBytes);
            lock (_gate)
            {
                RemoveExpired(_timeProvider.GetUtcNow());
                if (!_byVerifier.TryGetValue(verifier, out var candidate) || candidate.SessionId != sessionId)
                    return null;
                record = candidate;
                Remove(verifier);
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(ticketBytes);
            CryptographicOperations.ZeroMemory(verifierBytes);
        }

        var current = _sessions.ResolveTicketParticipant(record!.SessionId, record.ParticipantId);
        return current is { } participant && participant.SessionId == record.SessionId && participant.ParticipantId == record.ParticipantId
            ? participant
            : null;
    }

    public int CleanupExpired()
    {
        TicketRecord[] remaining;
        int removed;
        lock (_gate)
        {
            removed = RemoveExpired(_timeProvider.GetUtcNow());
            remaining = _byVerifier.Values.ToArray();
        }

        foreach (var record in remaining)
        {
            if (_sessions.ResolveTicketParticipant(record.SessionId, record.ParticipantId) is not null) continue;
            lock (_gate)
            {
                if (_byVerifier.TryGetValue(record.Verifier, out var current) && current == record)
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
        var key = new ParticipantKey(record.SessionId, record.ParticipantId);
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
    private sealed record TicketRecord(Guid SessionId, Guid ParticipantId, string Verifier, DateTimeOffset ExpiresAt)
    {
        public override string ToString() => $"{nameof(TicketRecord)} {{ SessionId = {SessionId}, ParticipantId = {ParticipantId}, ExpiresAt = {ExpiresAt} }}";
    }
}
