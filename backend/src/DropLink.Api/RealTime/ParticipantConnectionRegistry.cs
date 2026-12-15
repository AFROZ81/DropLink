namespace DropLink.Api.RealTime;

public sealed record ParticipantConnection(
    Guid SessionId,
    Guid ParticipantId,
    string ConnectionId,
    Action Abort,
    CancellationToken Revoked = default);

public sealed class ParticipantConnectionRegistry
{
    private readonly object _gate = new();
    private readonly Dictionary<ParticipantKey, ParticipantConnection> _byParticipant = [];
    private readonly Dictionary<string, ParticipantKey> _byConnection = new(StringComparer.Ordinal);
    private readonly int _capacity;

    public ParticipantConnectionRegistry(int capacity)
    {
        if (capacity <= 0) throw new ArgumentOutOfRangeException(nameof(capacity));
        _capacity = capacity;
    }

    public bool TryRegister(Guid sessionId, Guid participantId, string connectionId)
        => TryRegister(sessionId, participantId, connectionId, static () => { });

    public bool TryRegister(Guid sessionId, Guid participantId, string connectionId, Action abort, CancellationToken revoked = default)
    {
        if (sessionId == Guid.Empty || participantId == Guid.Empty || string.IsNullOrWhiteSpace(connectionId) || abort is null) return false;
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (_byParticipant.ContainsKey(key) || _byConnection.ContainsKey(connectionId) || _byConnection.Count >= _capacity)
                return false;
            _byParticipant.Add(key, new ParticipantConnection(sessionId, participantId, connectionId, abort, revoked));
            _byConnection.Add(connectionId, key);
            return true;
        }
    }

    public bool Remove(string connectionId, Guid sessionId, Guid participantId)
        => TryRemove(connectionId, sessionId, participantId, out _);

    public bool TryRemove(string connectionId, Guid sessionId, Guid participantId, out ParticipantConnection? connection)
    {
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (!_byConnection.TryGetValue(connectionId, out var registeredKey) || registeredKey != key ||
                !_byParticipant.TryGetValue(key, out var registeredConnection) || registeredConnection.ConnectionId != connectionId)
            {
                connection = null;
                return false;
            }
            _byConnection.Remove(connectionId);
            _byParticipant.Remove(key);
            connection = registeredConnection;
            return true;
        }
    }

    public bool TryGet(Guid sessionId, Guid participantId, out ParticipantConnection? connection)
    {
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (_byParticipant.TryGetValue(key, out var registeredConnection) &&
                _byConnection.TryGetValue(registeredConnection.ConnectionId, out var registeredKey) && registeredKey == key)
            {
                connection = registeredConnection;
                return true;
            }
            connection = null;
            return false;
        }
    }

    public IReadOnlyList<ParticipantConnection> Snapshot()
    {
        lock (_gate)
            return _byConnection.Values
                .Select(key => _byParticipant[key])
                .ToArray();
    }

    private readonly record struct ParticipantKey(Guid SessionId, Guid ParticipantId);
}
