using System.Text;
using System.Globalization;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.SignalR;

namespace DropLink.Api.RealTime;

public sealed class SessionSignalingRelay(
    IHubContext<SessionHub> hub,
    ISessionManager sessions,
    ParticipantConnectionRegistry connections,
    TimeProvider timeProvider,
    SignalRConnectionOptions options,
    ILogger<SessionSignalingRelay> logger)
{
    private const int MaximumSdpBytes = 16 * 1024;
    private const int MaximumCandidateBytes = 2 * 1024;
    private const int MaximumMidBytes = 256;
    private const int MaximumCallsPerMinute = 120;
    private const int MaximumRecentNegotiationIdsPerSession = 64;
    private static readonly TimeSpan RateWindow = TimeSpan.FromMinutes(1);
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    private readonly object _gate = new();
    private readonly Dictionary<Guid, NegotiationState> _negotiations = [];
    private readonly Dictionary<Guid, Queue<Guid>> _recentNegotiationIds = [];
    private readonly Dictionary<Guid, HashSet<Guid>> _recentNegotiationIdSets = [];
    private readonly Dictionary<ParticipantKey, Queue<DateTimeOffset>> _calls = [];
    private readonly int _maximumSessions = options.MaximumConnections / 2;

    public int ActiveNegotiationCount
    {
        get { lock (_gate) return _negotiations.Count; }
    }

    public async Task SendOfferAsync(
        SignalingParticipantIdentity identity,
        string connectionId,
        SdpOfferRequest? request,
        CancellationToken cancellationToken)
    {
        var authorization = Authorize(identity, connectionId, allowConnected: true);
        ValidateSessionAndNegotiation(identity, request?.SessionId, request?.NegotiationId);
        ValidateNegotiationEpoch(request?.NegotiationEpoch, authorization.Context);
        EnsureRole(authorization.Context.Sender.Role, ParticipantRole.Creator);
        var sdp = ValidateSdp(request?.Sdp);
        EnsureContextCurrent(authorization.Context);
        var reservation = BeginOffer(authorization.Context, request!.NegotiationId);
        var completed = false;
        var deliveryCompleted = false;
        try
        {
            await SendAsync(
                authorization,
                "OfferReceived",
                (target, cancellationToken) => target.SendCoreAsync(
                    nameof(ISessionHubClient.OfferReceived),
                    [new SdpOfferReceived(identity.SessionId, request.NegotiationId, request.NegotiationEpoch!, identity.ParticipantId, sdp)],
                    cancellationToken),
                cancellationToken,
                () => deliveryCompleted = true);

            EnsureContextCurrent(authorization.Context);
            lock (_gate)
            {
                if (!_negotiations.TryGetValue(identity.SessionId, out var current) ||
                    !ReferenceEquals(current, reservation) || !current.OfferInFlight)
                    throw SignalFailure(SignalingErrorCodes.InvalidState);
                current.OfferInFlight = false;
                current.OfferAccepted = true;
                completed = true;
            }
        }
        finally
        {
            if (!completed) ReleaseOffer(identity.SessionId, reservation, releaseNegotiationId: !deliveryCompleted);
        }
    }

    public async Task SendAnswerAsync(
        SignalingParticipantIdentity identity,
        string connectionId,
        SdpAnswerRequest? request,
        CancellationToken cancellationToken)
    {
        var authorization = Authorize(identity, connectionId, allowConnected: true);
        ValidateSessionAndNegotiation(identity, request?.SessionId, request?.NegotiationId);
        ValidateNegotiationEpoch(request?.NegotiationEpoch, authorization.Context);
        EnsureRole(authorization.Context.Sender.Role, ParticipantRole.Joiner);
        var sdp = ValidateSdp(request?.Sdp);
        EnsureContextCurrent(authorization.Context);
        var reservation = BeginAnswer(authorization.Context, request!.NegotiationId);
        var completed = false;
        try
        {
            await SendAsync(
                authorization,
                "AnswerReceived",
                (target, sendCancellation) => target.SendCoreAsync(
                    nameof(ISessionHubClient.AnswerReceived),
                    [new SdpAnswerReceived(identity.SessionId, request.NegotiationId, request.NegotiationEpoch!, identity.ParticipantId, sdp)],
                    sendCancellation),
                cancellationToken);

            EnsureContextCurrent(authorization.Context);
            lock (_gate)
            {
                if (!_negotiations.TryGetValue(identity.SessionId, out var current) ||
                    !ReferenceEquals(current, reservation) || !current.AnswerInFlight)
                    throw SignalFailure(SignalingErrorCodes.InvalidState);
                current.AnswerInFlight = false;
                current.AnswerAccepted = true;
                completed = true;
            }
        }
        finally
        {
            if (!completed) RemoveNegotiation(identity.SessionId, reservation);
        }
    }

    public async Task SendIceCandidateAsync(
        SignalingParticipantIdentity identity,
        string connectionId,
        IceCandidateRequest? request,
        CancellationToken cancellationToken)
    {
        var authorization = Authorize(identity, connectionId, allowConnected: true);
        ValidateSessionAndNegotiation(identity, request?.SessionId, request?.NegotiationId);
        ValidateNegotiationEpoch(request?.NegotiationEpoch, authorization.Context);
        var candidate = ValidateCandidate(request);
        EnsureContextCurrent(authorization.Context);
        EnsureNegotiationActive(authorization.Context, request!.NegotiationId);

        await SendAsync(
            authorization,
            "IceCandidateReceived",
            (target, sendCancellation) => target.SendCoreAsync(
                nameof(ISessionHubClient.IceCandidateReceived),
                [new IceCandidateReceived(identity.SessionId, request.NegotiationId, request.NegotiationEpoch!, identity.ParticipantId, candidate, request.SdpMid, request.SdpMLineIndex)],
                sendCancellation),
            cancellationToken);
    }

    public async Task<ReplacementPeerReadyResult> AnnounceReplacementPeerReadyAsync(
        SignalingParticipantIdentity identity,
        string connectionId,
        ReplacementPeerReadyRequest? request,
        CancellationToken cancellationToken)
    {
        var authorization = AuthorizeParticipant(identity, connectionId, allowConnected: true);
        var negotiationId = ValidateReplacementReadiness(identity, request, authorization.Context);
        EnsureContextCurrent(authorization.Context);
        var result = connections.TryMarkReplacementPeerReady(identity.SessionId, identity.ParticipantId, connectionId,
            authorization.Context.Recipient.ParticipantId, identity.Role, request!.RecoveryCycleId,
            authorization.Context.NegotiationEpoch, authorization.Context.ReadinessGeneration, negotiationId);
        if (!result.Accepted) throw SignalFailure(SignalingErrorCodes.Unauthorized);
        EnsureContextCurrent(authorization.Context);

        if (result.BothParticipantsReady && result.CounterpartConnectionId is { } counterpartConnectionId)
        {
            if (result.NegotiationId is not { } readyNegotiationId) throw SignalFailure(SignalingErrorCodes.InvalidState);
            var notification = new ReplacementPeerReadyNotification(identity.SessionId, request.RecoveryCycleId,
                authorization.Context.NegotiationEpoch.ToString(CultureInfo.InvariantCulture),
                authorization.Context.ReadinessGeneration.ToString(CultureInfo.InvariantCulture), readyNegotiationId.ToString("D"));
            try
            {
                await hub.Clients.Client(counterpartConnectionId).SendAsync("ReplacementPeerReady", notification, cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch
            {
                // The notification only wakes the counterpart. Its next idempotent readiness
                // announcement revalidates both exact current connections and backend bindings.
            }
        }

        return new(result.BothParticipantsReady, result.BothParticipantsReady ? result.NegotiationId?.ToString("D") : null);
    }

    public void RemoveParticipant(Guid sessionId, Guid participantId)
    {
        lock (_gate) _calls.Remove(new ParticipantKey(sessionId, participantId));
    }

    public void RemoveSession(Guid sessionId)
    {
        lock (_gate)
        {
            _negotiations.Remove(sessionId);
            _recentNegotiationIds.Remove(sessionId);
            _recentNegotiationIdSets.Remove(sessionId);
            foreach (var key in _calls.Keys.Where(key => key.SessionId == sessionId).ToArray())
                _calls.Remove(key);
        }
    }

    public void MarkConnected(Guid sessionId)
    {
        NegotiationState? state;
        lock (_gate) _negotiations.TryGetValue(sessionId, out state);
        if (state is null) return;
        var context = sessions.ResolveSignalingContext(sessionId, state.CreatorParticipantId);
        if (context is null || context.Status != SessionStatus.Connected || context.NegotiationEpoch != state.NegotiationEpoch || !state.AnswerAccepted)
        {
            RemoveNegotiation(sessionId, state);
            return;
        }
        lock (_gate)
            if (_negotiations.TryGetValue(sessionId, out var current) && ReferenceEquals(current, state))
                current.ExpiresAt = context.SignalingDeadline;
    }

    public void CleanupExpiredState()
    {
        var now = timeProvider.GetUtcNow();
        lock (_gate)
        {
            foreach (var key in _calls.Keys.ToArray())
            {
                var calls = _calls[key];
                PruneCalls(calls, now);
                if (calls.Count == 0) _calls.Remove(key);
            }
        }
        RefreshNegotiations();
    }

    private AuthorizedPeer Authorize(SignalingParticipantIdentity identity, string connectionId, bool allowConnected = false)
    {
        var authorization = AuthorizeParticipant(identity, connectionId, allowConnected);
        if (!connections.TryGet(authorization.Context.SessionId, authorization.Context.Recipient.ParticipantId, out var recipientConnection) || recipientConnection is null)
            throw SignalFailure(SignalingErrorCodes.PeerUnavailable);
        return new(authorization.Context, authorization.SenderConnection, recipientConnection);
    }

    private (SignalingParticipantContext Context, ParticipantConnection SenderConnection) AuthorizeParticipant(
        SignalingParticipantIdentity identity, string connectionId, bool allowConnected)
    {
        if (identity.SessionId == Guid.Empty || identity.ParticipantId == Guid.Empty ||
            !Enum.IsDefined(identity.Role) ||
            !connections.TryGet(identity.SessionId, identity.ParticipantId, out var senderConnection) ||
            senderConnection?.ConnectionId != connectionId)
            throw SignalFailure(SignalingErrorCodes.Unauthorized);

        var member = sessions.ResolveTicketParticipant(identity.SessionId, identity.ParticipantId);
        if (member is null || member.SessionId != identity.SessionId || member.ParticipantId != identity.ParticipantId || member.Role != identity.Role)
            throw SignalFailure(SignalingErrorCodes.Unauthorized);

        if (!ConsumeCall(identity.SessionId, identity.ParticipantId, timeProvider.GetUtcNow()))
            throw SignalFailure(SignalingErrorCodes.RateLimited);

        if (member.Permission != ParticipantPermission.Approved)
            throw SignalFailure(SignalingErrorCodes.Unauthorized);

        var context = sessions.ResolveSignalingContext(identity.SessionId, identity.ParticipantId);
        if (context is null || context.Sender != member ||
            (context.Status != SessionStatus.Connecting && !(allowConnected && context.Status == SessionStatus.Connected)))
            throw SignalFailure(SignalingErrorCodes.InvalidState);
        if (context.Status == SessionStatus.Connecting && context.ConnectionDeadline is { } deadline && timeProvider.GetUtcNow() >= deadline)
            throw SignalFailure(SignalingErrorCodes.InvalidState);
        if (context.Status == SessionStatus.Connected && context.TransportStatus == SessionTransportStatus.Unavailable)
            throw SignalFailure(SignalingErrorCodes.InvalidState);
        if (context.SignalingDeadline <= timeProvider.GetUtcNow())
            throw SignalFailure(SignalingErrorCodes.InvalidState);

        return (context, senderConnection!);
    }

    private async Task SendAsync(
        AuthorizedPeer peer,
        string eventName,
        Func<IClientProxy, CancellationToken, Task> send,
        CancellationToken cancellationToken,
        Action? onDelivered = null)
    {
        if (!IsCurrent(peer)) throw SignalFailure(SignalingErrorCodes.PeerUnavailable);
        using var deliveryCancellation = CancellationTokenSource.CreateLinkedTokenSource(
            cancellationToken,
            peer.SenderConnection.Revoked,
            peer.RecipientConnection.Revoked);
        var client = hub.Clients.Client(peer.RecipientConnection.ConnectionId);
        try
        {
            deliveryCancellation.Token.ThrowIfCancellationRequested();
            await send(client, deliveryCancellation.Token);
            onDelivered?.Invoke();
            deliveryCancellation.Token.ThrowIfCancellationRequested();
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException) when (deliveryCancellation.IsCancellationRequested)
        {
            throw SignalFailure(SignalingErrorCodes.PeerUnavailable);
        }
        catch (Exception exception)
        {
            logger.LogWarning("SignalR signaling relay failed for {EventName}; exception type {ExceptionType}.", eventName, exception.GetType().Name);
            throw SignalFailure(SignalingErrorCodes.PeerUnavailable);
        }

        // SignalR send completion is not proof of browser receipt; make sure the same peer binding
        // and authorization still exist before reporting success to the invoking client.
        if (!IsCurrent(peer)) throw SignalFailure(SignalingErrorCodes.PeerUnavailable);
    }

    private bool IsCurrent(AuthorizedPeer original)
    {
        var current = sessions.ResolveSignalingContext(original.Context.SessionId, original.Context.Sender.ParticipantId);
        if (current is null || !SameSignalingAuthority(current, original.Context)) return false;
        return connections.TryGet(current.SessionId, current.Sender.ParticipantId, out var sender) &&
               sender?.ConnectionId == original.SenderConnection.ConnectionId &&
               connections.TryGet(current.SessionId, current.Recipient.ParticipantId, out var recipient) &&
               recipient?.ConnectionId == original.RecipientConnection.ConnectionId;
    }

    private bool ConsumeCall(Guid sessionId, Guid participantId, DateTimeOffset now)
    {
        lock (_gate)
        {
            var key = new ParticipantKey(sessionId, participantId);
            if (_calls.TryGetValue(key, out var existing))
            {
                PruneCalls(existing, now);
                if (existing.Count == 0) _calls.Remove(key);
            }

            if (!_calls.TryGetValue(key, out var calls))
            {
                if (_calls.Count >= options.MaximumConnections)
                {
                    foreach (var stale in _calls.Where(entry => entry.Value.Count == 0 || entry.Value.Peek() <= now - RateWindow)
                                 .Select(entry => entry.Key).ToArray())
                        _calls.Remove(stale);
                }
                if (_calls.Count >= options.MaximumConnections) return false;
                calls = new Queue<DateTimeOffset>();
                _calls.Add(key, calls);
            }

            if (calls.Count >= MaximumCallsPerMinute) return false;
            calls.Enqueue(now);
            return true;
        }
    }

    private NegotiationState BeginOffer(SignalingParticipantContext context, Guid negotiationId)
    {
        RefreshNegotiations();
        EnsureContextCurrent(context);
        lock (_gate)
        {
            var initialNegotiation = context.Status == SessionStatus.Connecting && context.TransportStatus == SessionTransportStatus.Negotiating;
            var replacementNegotiation = context.Status == SessionStatus.Connected &&
                context.TransportStatus == SessionTransportStatus.Negotiating &&
                context.RecoveryActive && context.RecoveryCycleId is not null && context.ReplacementUsed &&
                context.AuthorizedNegotiationInitiator == ParticipantRole.Creator &&
                context.NegotiationDeadline is { } replacementDeadline && replacementDeadline > timeProvider.GetUtcNow();
            if (!initialNegotiation && !replacementNegotiation)
                throw SignalFailure(SignalingErrorCodes.InvalidState);

            if (_negotiations.TryGetValue(context.SessionId, out var existing))
            {
                if (existing.NegotiationId == negotiationId && existing.NegotiationEpoch == context.NegotiationEpoch)
                    throw SignalFailure(SignalingErrorCodes.DuplicateOffer);
                throw SignalFailure(SignalingErrorCodes.NegotiationConflict);
            }
            if (_recentNegotiationIdSets.TryGetValue(context.SessionId, out var usedIds) && usedIds.Contains(negotiationId))
                throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
            if (replacementNegotiation && !connections.AreReplacementPeersReady(context.SessionId,
                    context.Sender.Role == ParticipantRole.Creator ? context.Sender.ParticipantId : context.Recipient.ParticipantId,
                    context.Sender.Role == ParticipantRole.Joiner ? context.Sender.ParticipantId : context.Recipient.ParticipantId,
                    context.RecoveryCycleId!.Value, context.NegotiationEpoch, context.ReadinessGeneration, negotiationId))
                throw SignalFailure(SignalingErrorCodes.InvalidState);
            if (_negotiations.Count >= _maximumSessions) throw SignalFailure(SignalingErrorCodes.CapacityReached);
            var deadline = initialNegotiation ? context.ConnectionDeadline : context.NegotiationDeadline;
            if (deadline is not { } currentDeadline || currentDeadline <= timeProvider.GetUtcNow())
                throw SignalFailure(SignalingErrorCodes.InvalidState);
            if (!TryRememberNegotiationId(context.SessionId, negotiationId))
                throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
            var state = new NegotiationState(negotiationId, context.NegotiationEpoch, context.Sender.ParticipantId, context.Recipient.ParticipantId, currentDeadline)
            {
                OfferInFlight = true
            };
            _negotiations.Add(context.SessionId, state);
            return state;
        }
    }

    private NegotiationState BeginAnswer(SignalingParticipantContext context, Guid negotiationId)
    {
        EnsureContextCurrent(context);
        lock (_gate)
        {
            var initialNegotiation = context.Status == SessionStatus.Connecting && context.TransportStatus == SessionTransportStatus.Negotiating;
            var replacementNegotiation = context.Status == SessionStatus.Connected &&
                context.TransportStatus == SessionTransportStatus.Negotiating &&
                context.RecoveryActive && context.RecoveryCycleId is not null && context.ReplacementUsed &&
                context.AuthorizedNegotiationInitiator == ParticipantRole.Creator &&
                context.NegotiationDeadline is { } replacementDeadline && replacementDeadline > timeProvider.GetUtcNow();
            if (!initialNegotiation && !replacementNegotiation)
                throw SignalFailure(SignalingErrorCodes.InvalidState);
            if (!_negotiations.TryGetValue(context.SessionId, out var state) || state.NegotiationId != negotiationId ||
                state.NegotiationEpoch != context.NegotiationEpoch)
                throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
            if (state.CreatorParticipantId != context.Recipient.ParticipantId ||
                state.JoinerParticipantId != context.Sender.ParticipantId)
                throw SignalFailure(SignalingErrorCodes.Unauthorized);
            if (!state.OfferAccepted)
                throw SignalFailure(SignalingErrorCodes.InvalidState);
            if (state.AnswerAccepted || state.AnswerInFlight)
                throw SignalFailure(SignalingErrorCodes.DuplicateAnswer);
            state.AnswerInFlight = true;
            return state;
        }
    }

    private void EnsureNegotiationActive(SignalingParticipantContext context, Guid negotiationId)
    {
        EnsureContextCurrent(context);
        lock (_gate)
        {
            if (!_negotiations.TryGetValue(context.SessionId, out var state) || state.NegotiationId != negotiationId ||
                state.NegotiationEpoch != context.NegotiationEpoch)
                throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
            if (!((state.CreatorParticipantId == context.Sender.ParticipantId && state.JoinerParticipantId == context.Recipient.ParticipantId) ||
                  (state.CreatorParticipantId == context.Recipient.ParticipantId && state.JoinerParticipantId == context.Sender.ParticipantId)))
                throw SignalFailure(SignalingErrorCodes.Unauthorized);
            var replacementCreatorMaySendBeforeAnswer = context.Status == SessionStatus.Connected && !state.AnswerAccepted &&
                state.CreatorParticipantId == context.Sender.ParticipantId && context.Sender.Role == ParticipantRole.Creator &&
                context.TransportStatus == SessionTransportStatus.Negotiating &&
                context.AuthorizedNegotiationInitiator == ParticipantRole.Creator &&
                context.NegotiationDeadline is { } replacementDeadline && replacementDeadline > timeProvider.GetUtcNow();
            if (!state.OfferAccepted ||
                (context.Status == SessionStatus.Connected && !state.AnswerAccepted && !replacementCreatorMaySendBeforeAnswer) ||
                context.SignalingDeadline <= timeProvider.GetUtcNow())
                throw SignalFailure(SignalingErrorCodes.InvalidState);
            if (context.Status == SessionStatus.Connected)
                state.ExpiresAt = context.SignalingDeadline;
        }
    }

    private void RefreshNegotiations()
    {
        var now = timeProvider.GetUtcNow();
        NegotiationEntry[] candidates;
        lock (_gate)
        {
            candidates = _negotiations.Select(entry => new NegotiationEntry(entry.Key, entry.Value)).ToArray();
        }

        foreach (var entry in candidates)
        {
            var context = sessions.ResolveSignalingContext(entry.SessionId, entry.State.CreatorParticipantId);
            lock (_gate)
            {
                if (!_negotiations.TryGetValue(entry.SessionId, out var current) || !ReferenceEquals(current, entry.State)) continue;
                if (context is null || context.NegotiationEpoch != current.NegotiationEpoch ||
                    (context.Status == SessionStatus.Connected &&
                     (!current.AnswerAccepted || context.TransportStatus == SessionTransportStatus.Unavailable)))
                {
                    _negotiations.Remove(entry.SessionId);
                    continue;
                }
                current.ExpiresAt = context.SignalingDeadline;
                if (current.ExpiresAt <= now) _negotiations.Remove(entry.SessionId);
            }
        }
    }

    private void RemoveNegotiation(Guid sessionId, NegotiationState expected)
    {
        lock (_gate)
            if (_negotiations.TryGetValue(sessionId, out var state) && ReferenceEquals(state, expected))
                _negotiations.Remove(sessionId);
    }

    private void ReleaseOffer(Guid sessionId, NegotiationState state, bool releaseNegotiationId)
    {
        lock (_gate)
        {
            if (_negotiations.TryGetValue(sessionId, out var current) && ReferenceEquals(current, state) && current.OfferInFlight)
                _negotiations.Remove(sessionId);
            if (releaseNegotiationId) ForgetNegotiationId(sessionId, state.NegotiationId);
        }
    }

    private bool TryRememberNegotiationId(Guid sessionId, Guid negotiationId)
    {
        if (!_recentNegotiationIds.TryGetValue(sessionId, out var ids))
        {
            if (_recentNegotiationIds.Count >= _maximumSessions) return false;
            ids = new Queue<Guid>();
            _recentNegotiationIds.Add(sessionId, ids);
            _recentNegotiationIdSets.Add(sessionId, []);
        }
        var used = _recentNegotiationIdSets[sessionId];
        if (!used.Add(negotiationId)) return false;
        if (ids.Count >= MaximumRecentNegotiationIdsPerSession)
            used.Remove(ids.Dequeue());
        ids.Enqueue(negotiationId);
        return true;
    }

    private void ForgetNegotiationId(Guid sessionId, Guid negotiationId)
    {
        if (!_recentNegotiationIds.TryGetValue(sessionId, out var ids) || !_recentNegotiationIdSets.TryGetValue(sessionId, out var used) ||
            !used.Remove(negotiationId)) return;
        var retained = ids.Where(id => id != negotiationId).ToArray();
        ids.Clear();
        foreach (var id in retained) ids.Enqueue(id);
        if (ids.Count == 0)
        {
            _recentNegotiationIds.Remove(sessionId);
            _recentNegotiationIdSets.Remove(sessionId);
        }
    }

    private static void ValidateSessionAndNegotiation(SignalingParticipantIdentity identity, Guid? sessionId, Guid? negotiationId)
    {
        if (sessionId is null || sessionId == Guid.Empty) throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        if (sessionId != identity.SessionId) throw SignalFailure(SignalingErrorCodes.Unauthorized);
        if (negotiationId is null || negotiationId == Guid.Empty) throw SignalFailure(SignalingErrorCodes.InvalidPayload);
    }

    private static void ValidateNegotiationEpoch(string? value, SignalingParticipantContext context)
    {
        if (value is null || !long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var epoch) ||
            epoch is <= 0 or > 9_007_199_254_740_991 ||
            !string.Equals(epoch.ToString(CultureInfo.InvariantCulture), value, StringComparison.Ordinal))
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        if (epoch != context.NegotiationEpoch)
            throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
    }

    private void EnsureContextCurrent(SignalingParticipantContext context)
    {
        if (!SameSignalingAuthority(sessions.ResolveSignalingContext(context.SessionId, context.Sender.ParticipantId), context))
            throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
    }

    private static bool SameSignalingAuthority(SignalingParticipantContext? current, SignalingParticipantContext expected) =>
        current is not null && current.SessionId == expected.SessionId && current.Status == expected.Status &&
        current.ConnectionDeadline == expected.ConnectionDeadline && current.SignalingDeadline == expected.SignalingDeadline &&
        current.Sender == expected.Sender && current.Recipient == expected.Recipient &&
        current.NegotiationEpoch == expected.NegotiationEpoch && current.ReadinessGeneration == expected.ReadinessGeneration &&
        current.TransportStatus == expected.TransportStatus &&
        current.AuthorizedNegotiationInitiator == expected.AuthorizedNegotiationInitiator &&
        current.NegotiationDeadline == expected.NegotiationDeadline && current.RecoveryCycleId == expected.RecoveryCycleId &&
        current.RecoveryActive == expected.RecoveryActive && current.ReplacementUsed == expected.ReplacementUsed;

    private Guid? ValidateReplacementReadiness(SignalingParticipantIdentity identity, ReplacementPeerReadyRequest? request,
        SignalingParticipantContext context)
    {
        if (request is null || request.SessionId == Guid.Empty || request.SessionId != identity.SessionId || request.RecoveryCycleId == Guid.Empty)
            throw SignalFailure(request?.SessionId != identity.SessionId ? SignalingErrorCodes.Unauthorized : SignalingErrorCodes.InvalidPayload);
        if (context.Status != SessionStatus.Connected || context.TransportStatus != SessionTransportStatus.Negotiating ||
            !context.RecoveryActive || !context.ReplacementUsed || context.RecoveryCycleId != request.RecoveryCycleId ||
            context.AuthorizedNegotiationInitiator != ParticipantRole.Creator || context.NegotiationDeadline is not { } deadline ||
            deadline <= timeProvider.GetUtcNow())
            throw SignalFailure(SignalingErrorCodes.InvalidState);
        ValidateCanonicalCounter(request.NegotiationEpoch, context.NegotiationEpoch);
        ValidateCanonicalCounter(request.ReadinessGeneration, context.ReadinessGeneration);
        if (identity.Role == ParticipantRole.Creator)
        {
            if (request.NegotiationId is null || !Guid.TryParseExact(request.NegotiationId, "D", out var negotiationId) || negotiationId == Guid.Empty ||
                !string.Equals(negotiationId.ToString("D"), request.NegotiationId, StringComparison.OrdinalIgnoreCase))
                throw SignalFailure(SignalingErrorCodes.InvalidPayload);
            return negotiationId;
        }
        if (request.NegotiationId is not null) throw SignalFailure(SignalingErrorCodes.Unauthorized);
        return null;
    }

    private static void ValidateCanonicalCounter(string? value, long expected)
    {
        if (value is null || !long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) || parsed <= 0 ||
            parsed > 9_007_199_254_740_991 || !string.Equals(parsed.ToString(CultureInfo.InvariantCulture), value, StringComparison.Ordinal))
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        if (parsed != expected) throw SignalFailure(SignalingErrorCodes.StaleNegotiation);
    }

    private static string ValidateSdp(string? sdp)
    {
        if (string.IsNullOrWhiteSpace(sdp)) throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        var bytes = GetStrictUtf8ByteCount(sdp);
        if (bytes > MaximumSdpBytes) throw SignalFailure(SignalingErrorCodes.PayloadTooLarge);
        if (!(sdp.StartsWith("v=0\r\n", StringComparison.Ordinal) || sdp.StartsWith("v=0\n", StringComparison.Ordinal)) ||
            sdp.Any(character => char.IsControl(character) && character is not ('\r' or '\n' or '\t')))
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        return sdp;
    }

    private static string ValidateCandidate(IceCandidateRequest? request)
    {
        if (request is null) throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        var candidate = request.Candidate;
        if (candidate is null) throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        if (GetStrictUtf8ByteCount(candidate) > MaximumCandidateBytes) throw SignalFailure(SignalingErrorCodes.PayloadTooLarge);
        if (candidate.Length != 0 && !IsValidIceCandidate(candidate))
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);

        if (request.SdpMid is { } mid &&
            (mid.Length == 0 || GetStrictUtf8ByteCount(mid) > MaximumMidBytes || mid.Any(char.IsControl)))
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        if (request.SdpMLineIndex is < 0 || (request.SdpMid is null && request.SdpMLineIndex is null))
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        return candidate;
    }

    private static bool IsValidIceCandidate(string candidate)
    {
        if (!candidate.StartsWith("candidate:", StringComparison.Ordinal) ||
            candidate.Any(character => character > 0x7F || char.IsControl(character)))
            return false;

        var fields = candidate.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length < 8 || !fields[0].StartsWith("candidate:", StringComparison.Ordinal) || fields[0].Length == 10 ||
            !int.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out var component) || component is < 1 or > 256 ||
            !uint.TryParse(fields[3], NumberStyles.None, CultureInfo.InvariantCulture, out var priority) || priority == 0 ||
            !ushort.TryParse(fields[5], NumberStyles.None, CultureInfo.InvariantCulture, out var port) || port == 0 ||
            !string.Equals(fields[6], "typ", StringComparison.Ordinal) ||
            !(string.Equals(fields[2], "UDP", StringComparison.OrdinalIgnoreCase) || string.Equals(fields[2], "TCP", StringComparison.OrdinalIgnoreCase)) ||
            !(fields[7] is "host" or "srflx" or "prflx" or "relay") ||
            fields.Skip(8).Any(string.IsNullOrWhiteSpace) || (fields.Length - 8) % 2 != 0)
            return false;

        return fields.Skip(4).Take(1).Any(address => address.Length > 0);
    }

    private static int GetStrictUtf8ByteCount(string value)
    {
        try
        {
            return StrictUtf8.GetByteCount(value);
        }
        catch (EncoderFallbackException)
        {
            throw SignalFailure(SignalingErrorCodes.InvalidPayload);
        }
    }

    private static void EnsureRole(ParticipantRole actual, ParticipantRole required)
    {
        if (actual != required) throw SignalFailure(SignalingErrorCodes.Unauthorized);
    }

    private static HubException SignalFailure(string code) => new(code);

    private static void PruneCalls(Queue<DateTimeOffset> calls, DateTimeOffset now)
    {
        var cutoff = now - RateWindow;
        while (calls.Count > 0 && calls.Peek() <= cutoff) calls.Dequeue();
    }

    private sealed record AuthorizedPeer(
        SignalingParticipantContext Context,
        ParticipantConnection SenderConnection,
        ParticipantConnection RecipientConnection);

    private sealed record NegotiationEntry(Guid SessionId, NegotiationState State);

    private sealed class NegotiationState(Guid negotiationId, long negotiationEpoch, Guid creatorParticipantId, Guid joinerParticipantId, DateTimeOffset expiresAt)
    {
        public Guid NegotiationId { get; } = negotiationId;
        public long NegotiationEpoch { get; } = negotiationEpoch;
        public Guid CreatorParticipantId { get; } = creatorParticipantId;
        public Guid JoinerParticipantId { get; } = joinerParticipantId;
        public DateTimeOffset ExpiresAt { get; set; } = expiresAt;
        public bool OfferInFlight { get; set; }
        public bool OfferAccepted { get; set; }
        public bool AnswerInFlight { get; set; }
        public bool AnswerAccepted { get; set; }
    }

    private readonly record struct ParticipantKey(Guid SessionId, Guid ParticipantId);
}
