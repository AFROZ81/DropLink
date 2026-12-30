using DropLink.Core.Sessions;

namespace DropLink.Api.RealTime;

public sealed record ParticipantConnection(
    Guid SessionId,
    Guid ParticipantId,
    string ConnectionId,
    Action Abort,
    CancellationToken Revoked = default,
    Guid? RecoveryCycleId = null,
    Action<bool>? PresenceChanged = null)
{
    internal bool RecoverySettlementAttempted { get; set; }
    internal bool RecoverySettlementConfirmed { get; set; }
    internal ReplacementPeerReadiness? ReplacementReadiness { get; set; }
}

internal sealed record ReplacementPeerReadiness(Guid CycleId, long NegotiationEpoch, long ReadinessGeneration, Guid? NegotiationId);
internal sealed record ReplacementPeerReadinessResult(bool Accepted, bool BothParticipantsReady, string? CounterpartConnectionId, Guid? NegotiationId);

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
        => TryRegister(sessionId, participantId, connectionId, abort, revoked, null);

    public bool TryRegister(Guid sessionId, Guid participantId, string connectionId, Action abort,
        CancellationToken revoked, Guid? recoveryCycleId)
        => TryRegister(sessionId, participantId, connectionId, abort, revoked, recoveryCycleId, null);

    public bool TryRegister(Guid sessionId, Guid participantId, string connectionId, Action abort,
        CancellationToken revoked, Guid? recoveryCycleId, Action<bool>? presenceChanged)
    {
        if (sessionId == Guid.Empty || participantId == Guid.Empty || string.IsNullOrWhiteSpace(connectionId) || abort is null) return false;
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (_byParticipant.ContainsKey(key) || _byConnection.ContainsKey(connectionId) || _byConnection.Count >= _capacity)
                return false;
            _byParticipant.Add(key, new ParticipantConnection(sessionId, participantId, connectionId, abort, revoked, recoveryCycleId, presenceChanged));
            _byConnection.Add(connectionId, key);
            // Registration ownership and presence transition share this lock. A stale disconnect
            // cannot report absence after a newer connection has become current.
            presenceChanged?.Invoke(true);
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
            registeredConnection.PresenceChanged?.Invoke(false);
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

    internal ReplacementPeerReadinessResult TryMarkReplacementPeerReady(Guid sessionId, Guid participantId, string connectionId,
        Guid counterpartParticipantId, ParticipantRole role, Guid cycleId, long negotiationEpoch, long readinessGeneration, Guid? negotiationId)
    {
        lock (_gate)
        {
            var senderKey = new ParticipantKey(sessionId, participantId);
            var counterpartKey = new ParticipantKey(sessionId, counterpartParticipantId);
            if (!_byConnection.TryGetValue(connectionId, out var registeredKey) || registeredKey != senderKey ||
                !_byParticipant.TryGetValue(senderKey, out var sender) || sender.ConnectionId != connectionId || sender.Revoked.IsCancellationRequested)
                return new(false, false, null, null);

            var hasCounterpart = _byParticipant.TryGetValue(counterpartKey, out var counterpart) && !counterpart.Revoked.IsCancellationRequested &&
                _byConnection.TryGetValue(counterpart.ConnectionId, out var registeredCounterpartKey) && registeredCounterpartKey == counterpartKey;

            var senderBasis = sender.ReplacementReadiness is { } prior && prior.CycleId == cycleId &&
                prior.NegotiationEpoch == negotiationEpoch && prior.ReadinessGeneration == readinessGeneration ? prior : null;
            if ((role == ParticipantRole.Creator && negotiationId is null) || (role == ParticipantRole.Joiner && negotiationId is not null) ||
                (senderBasis?.NegotiationId is { } existingId && negotiationId is { } requestedId && existingId != requestedId))
                return new(false, false, null, null);

            if (!hasCounterpart || counterpart is null)
            {
                var pendingNegotiationId = role == ParticipantRole.Creator ? negotiationId : senderBasis?.NegotiationId;
                sender.ReplacementReadiness = new ReplacementPeerReadiness(cycleId, negotiationEpoch, readinessGeneration, pendingNegotiationId);
                return new(true, false, null, pendingNegotiationId);
            }

            var counterpartBasis = counterpart.ReplacementReadiness is { } counterpartPrior && counterpartPrior.CycleId == cycleId &&
                counterpartPrior.NegotiationEpoch == negotiationEpoch && counterpartPrior.ReadinessGeneration == readinessGeneration
                ? counterpartPrior : null;
            var effectiveNegotiationId = role == ParticipantRole.Creator ? negotiationId : senderBasis?.NegotiationId ?? counterpartBasis?.NegotiationId;
            if (counterpartBasis?.NegotiationId is { } counterpartNegotiationId && effectiveNegotiationId is { } selectedId &&
                counterpartNegotiationId != selectedId)
                return new(false, false, null, null);

            sender.ReplacementReadiness = new ReplacementPeerReadiness(cycleId, negotiationEpoch, readinessGeneration, effectiveNegotiationId);
            if (counterpartBasis is not null && counterpartBasis.NegotiationId is null && effectiveNegotiationId is { } negotiatedId)
                counterpart.ReplacementReadiness = counterpartBasis with { NegotiationId = negotiatedId };
            var counterpartReady = counterpart.ReplacementReadiness is { } currentCounterpart && currentCounterpart.CycleId == cycleId &&
                currentCounterpart.NegotiationEpoch == negotiationEpoch && currentCounterpart.ReadinessGeneration == readinessGeneration &&
                currentCounterpart.NegotiationId == effectiveNegotiationId && effectiveNegotiationId is not null;
            return new(true, counterpartReady, counterpartReady ? counterpart.ConnectionId : null, effectiveNegotiationId);
        }
    }

    public bool AreReplacementPeersReady(Guid sessionId, Guid creatorParticipantId, Guid joinerParticipantId,
        Guid cycleId, long negotiationEpoch, long readinessGeneration, Guid negotiationId)
    {
        lock (_gate)
        {
            var creatorKey = new ParticipantKey(sessionId, creatorParticipantId);
            var joinerKey = new ParticipantKey(sessionId, joinerParticipantId);
            return _byParticipant.TryGetValue(creatorKey, out var creator) && !creator.Revoked.IsCancellationRequested &&
                   creator.ReplacementReadiness == new ReplacementPeerReadiness(cycleId, negotiationEpoch, readinessGeneration, negotiationId) &&
                   _byConnection.TryGetValue(creator.ConnectionId, out var registeredCreatorKey) && registeredCreatorKey == creatorKey &&
                   _byParticipant.TryGetValue(joinerKey, out var joiner) && !joiner.Revoked.IsCancellationRequested &&
                   joiner.ReplacementReadiness == new ReplacementPeerReadiness(cycleId, negotiationEpoch, readinessGeneration, negotiationId) &&
                   _byConnection.TryGetValue(joiner.ConnectionId, out var registeredJoinerKey) && registeredJoinerKey == joinerKey;
        }
    }

    public IReadOnlyList<ParticipantConnection> Snapshot()
    {
        lock (_gate)
            return _byConnection.Values
                .Select(key => _byParticipant[key])
                .ToArray();
    }

    public bool TryExecuteRecoverySettlement(Guid sessionId, Guid participantId, string connectionId, Guid cycleId,
        Func<IReadOnlyCollection<Guid>, bool> operation, out bool confirmed)
    {
        ArgumentNullException.ThrowIfNull(operation);
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (!_byConnection.TryGetValue(connectionId, out var registeredKey) || registeredKey != key ||
                !_byParticipant.TryGetValue(key, out var current) || current.ConnectionId != connectionId ||
                current.Revoked.IsCancellationRequested || current.RecoveryCycleId != cycleId)
            {
                confirmed = false;
                return false;
            }

            if (current.RecoverySettlementAttempted)
            {
                confirmed = current.RecoverySettlementConfirmed;
                return true;
            }

            current.RecoverySettlementAttempted = true;
            var connectedParticipants = _byParticipant
                .Where(entry => entry.Key.SessionId == sessionId && !entry.Value.Revoked.IsCancellationRequested)
                .Select(entry => entry.Key.ParticipantId)
                .ToArray();
            try
            {
                current.RecoverySettlementConfirmed = operation(connectedParticipants);
                confirmed = current.RecoverySettlementConfirmed;
                return true;
            }
            catch
            {
                current.RecoverySettlementConfirmed = false;
                confirmed = false;
                throw;
            }
        }
    }

    private readonly record struct ParticipantKey(Guid SessionId, Guid ParticipantId);
}
