using DropLink.Core.Sessions;
using Microsoft.AspNetCore.SignalR;
using SessionOptions = DropLink.Core.Sessions.SessionOptions;

namespace DropLink.Api.RealTime;

public sealed class SessionNotificationPublisher(
    IHubContext<SessionHub> hub,
    ParticipantConnectionRegistry connections,
    IConnectionTicketStore tickets,
    ISessionManager sessions,
    SessionSignalingRelay signaling,
    ILogger<SessionNotificationPublisher> logger,
    SessionOptions? sessionOptions = null,
    TimeProvider? timeProvider = null)
{
    private static readonly TimeSpan TerminalDeliveryLimit = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan ProgressNotificationInterval = TimeSpan.FromSeconds(4);
    private readonly object _transferGate = new();
    private readonly Dictionary<Guid, TransferDeliveryState> _transferStates = [];
    private readonly int _maximumTrackedSessions = sessionOptions?.MaximumSessions ?? SessionOptions.Default.MaximumSessions;
    private readonly TimeProvider _timeProvider = timeProvider ?? TimeProvider.System;

    public Task PairingRequestedAsync(SessionSnapshot session, Guid pendingParticipantId) =>
        NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.PairingRequested),
            new PairingRequestedNotification(session.SessionId, pendingParticipantId, session.Revision));

    public async Task PairingApprovedAsync(SessionSnapshot session, Guid approvedParticipantId)
    {
        var state = StateNotification(session);
        await NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.SessionStateChanged), state);
        await NotifyActiveAsync(session, approvedParticipantId, nameof(ISessionHubClient.PairingApproved),
            new PairingApprovedNotification(session.SessionId, approvedParticipantId, session.Status.ToString(), session.Revision));
        await NotifyActiveAsync(session, approvedParticipantId, nameof(ISessionHubClient.SessionStateChanged), state);
        await TransportStateChangedAsync(session);
    }

    public async Task PairingRejectedAsync(SessionSnapshot session, Guid rejectedParticipantId, string reason)
    {
        signaling.RemoveParticipant(session.SessionId, rejectedParticipantId);
        await RevokeAndNotifyParticipantAsync(session.SessionId, rejectedParticipantId, nameof(ISessionHubClient.PairingRejected),
            new PairingRejectedNotification(session.SessionId, rejectedParticipantId, reason, session.Status.ToString(), session.Revision));
        await NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.SessionStateChanged), StateNotification(session));
    }

    public async Task PairingWithdrawnAsync(SessionSnapshot session, Guid withdrawnParticipantId)
    {
        signaling.RemoveParticipant(session.SessionId, withdrawnParticipantId);
        var notification = new PairingWithdrawnNotification(session.SessionId, withdrawnParticipantId, session.Status.ToString(), session.Revision);
        await RevokeAndNotifyParticipantAsync(session.SessionId, withdrawnParticipantId, nameof(ISessionHubClient.PairingWithdrawn), notification);
        await NotifyActiveAsync(session, session.Creator.ParticipantId, nameof(ISessionHubClient.PairingWithdrawn), notification);
    }

    public async Task SessionStateChangedAsync(SessionSnapshot session)
    {
        if (session.Status == SessionStatus.Connected)
            signaling.MarkConnected(session.SessionId);
        var notification = StateNotification(session);
        foreach (var participantId in ParticipantIds(session))
            await NotifyActiveAsync(session, participantId, nameof(ISessionHubClient.SessionStateChanged), notification);
        await TransportStateChangedAsync(session);
    }

    public async Task TransportStateChangedAsync(SessionSnapshot session)
    {
        if (session.Status is SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed || session.Transport is not { } transport) return;
        if (transport.Status == SessionTransportStatus.Ready)
            signaling.MarkConnected(session.SessionId);
        var now = _timeProvider.GetUtcNow();
        var authorizedInitiator = session.Status == SessionStatus.Connecting && transport.Status == SessionTransportStatus.Negotiating
            ? ParticipantRole.Creator.ToString()
            : session.Recovery is
            { Purpose: RecoveryPurpose.Transport, Status: RecoveryCycleStatus.Active, ReplacementUsed: true,
              ReplacementDeadlineAt: { } replacementDeadline } && now < replacementDeadline &&
            transport.Status == SessionTransportStatus.Negotiating
                ? ParticipantRole.Creator.ToString()
                : null;
        var notification = new TransportStateChangedNotification(session.SessionId, session.Revision,
            transport.NegotiationEpoch, transport.ReadinessGeneration, transport.Status.ToString(), authorizedInitiator);
        foreach (var participantId in ParticipantIds(session))
            await NotifyTransportActiveAsync(session, participantId, notification);
    }

    public async Task SessionTerminatedAsync(SessionSnapshot session)
    {
        ClearTransferTracking(session.SessionId);
        signaling.RemoveSession(session.SessionId);
        tickets.RevokeSession(session.SessionId);
        var notification = new SessionTerminatedNotification(session.SessionId, session.Status.ToString(), session.Revision);
        foreach (var participantId in ParticipantIds(session))
            await RevokeAndNotifyParticipantAsync(session.SessionId, participantId, nameof(ISessionHubClient.SessionTerminated), notification);
    }

    public async Task CleanupTransitionAsync(SessionCleanupEvent transition)
    {
        if (transition.RemovedParticipantId is { } removedParticipantId)
        {
            signaling.RemoveParticipant(transition.Session.SessionId, removedParticipantId);
            await RevokeAndNotifyParticipantAsync(transition.Session.SessionId, removedParticipantId, nameof(ISessionHubClient.PairingRejected),
                new PairingRejectedNotification(transition.Session.SessionId, removedParticipantId, transition.Reason, transition.Session.Status.ToString(), transition.Session.Revision));
        }

        if (transition.Session.Status is SessionStatus.Closed or SessionStatus.Expired or SessionStatus.Failed)
            await SessionTerminatedAsync(transition.Session);
        else
        {
            await NotifyActiveAsync(transition.Session, transition.Session.Creator.ParticipantId, nameof(ISessionHubClient.SessionStateChanged), StateNotification(transition.Session));
            if (transition.Reason == "recovery_transport_deadline")
                await TransportStateChangedAsync(transition.Session);
        }
    }

    public async Task TransferRequestedAsync(TransferSnapshot transfer)
    {
        if (!TryRecordTransfer(transfer, allowReplacement: true)) return;
        var metadata = transfer.Metadata;
        var notification = new TransferRequestedNotification(transfer.SessionId, transfer.TransferId,
            transfer.SessionRevision, transfer.TransferRevision, metadata.Kind.ToString(), metadata.DeclaredBytes,
            metadata.FileName, metadata.MimeHint, metadata.Utf16CodeUnits, metadata.Utf8PayloadBytes);
        await NotifyTransferParticipantAsync(transfer, transfer.ReceiverParticipantId,
            nameof(ISessionHubClient.TransferRequested), notification);
    }

    public async Task TransferStateChangedAsync(TransferSnapshot transfer, bool reconciliationRequired = false,
        int coalescedTransitionCount = 0)
    {
        if (!TryRecordTransfer(transfer, allowReplacement: false)) return;
        var notification = StateNotification(transfer, reconciliationRequired, coalescedTransitionCount);
        foreach (var participantId in TransferParticipantIds(transfer))
            await NotifyTransferParticipantAsync(transfer, participantId,
                nameof(ISessionHubClient.TransferStateChanged), notification);
    }

    public async Task TransferCleanupAsync(TransferCleanupEvent transition)
    {
        var snapshot = transition.Transfer;
        var creator = sessions.ResolveTicketParticipant(snapshot.SessionId, snapshot.SenderParticipantId);
        var receiver = sessions.ResolveTicketParticipant(snapshot.SessionId, snapshot.ReceiverParticipantId);
        if (creator is null && receiver is null)
        {
            ClearTransferTracking(snapshot.SessionId, snapshot.TransferId);
            return;
        }

        await TransferStateChangedAsync(snapshot, transition.ReconciliationRequired,
            transition.CoalescedTransitionCount);
    }

    public async Task TransferProgressAsync(TransferSnapshot transfer)
    {
        var now = _timeProvider.GetTimestamp();
        TransferProgressNotification? immediate = null;
        lock (_transferGate)
        {
            if (!_transferStates.TryGetValue(transfer.SessionId, out var state) ||
                state.TransferId != transfer.TransferId || state.Status != TransferStatus.Transferring ||
                transfer.Status != TransferStatus.Transferring || transfer.TransferRevision <= state.TransferRevision)
                return;

            state.TransferRevision = transfer.TransferRevision;
            var notification = ProgressNotification(transfer);
            if (state.LastProgressTimestamp is not { } last ||
                _timeProvider.GetElapsedTime(last, now) >= ProgressNotificationInterval)
            {
                state.LastProgressTimestamp = now;
                state.PendingProgress = null;
                immediate = notification;
            }
            else
            {
                // One latest-value slot per session; newer reports replace the pending value.
                state.PendingProgress = notification;
            }
        }

        if (immediate is not null)
            await SendProgressAsync(transfer, immediate);
    }

    public async Task FlushPendingTransferProgressAsync()
    {
        var now = _timeProvider.GetTimestamp();
        List<(Guid SessionId, Guid TransferId, Guid SenderId, Guid ReceiverId, TransferProgressNotification Notification)> due = [];
        lock (_transferGate)
        {
            foreach (var pair in _transferStates)
            {
                var state = pair.Value;
                if (state.PendingProgress is not { } pending || state.Status != TransferStatus.Transferring ||
                    state.LastProgressTimestamp is not { } last ||
                    _timeProvider.GetElapsedTime(last, now) < ProgressNotificationInterval)
                    continue;

                state.PendingProgress = null;
                state.LastProgressTimestamp = now;
                due.Add((pair.Key, state.TransferId, state.SenderParticipantId, state.ReceiverParticipantId, pending));
            }
        }

        foreach (var item in due)
        {
            if (!IsCurrentProgress(item.SessionId, item.TransferId, item.Notification.TransferRevision)) continue;
            await NotifyTransferParticipantsAsync(item.Notification,
                [item.SenderId, item.ReceiverId]);
        }
    }

    public async Task PublishPendingTransferCleanupEventsAsync()
    {
        foreach (var transition in sessions.CleanupExpiredTransfersWithEvents())
            await TransferCleanupAsync(transition);
    }

    public async Task PublishPendingSessionCleanupEventsAsync()
    {
        foreach (var transition in sessions.CleanupExpiredSessionsWithEvents())
            await CleanupTransitionAsync(transition);
    }

    public Task RevokeStaleConnectionsAsync()
    {
        // Operation-level deadline enforcement can sweep a session before the periodic cleanup
        // service observes its transition. Reconcile the bounded registry against current state.
        foreach (var connection in connections.Snapshot())
        {
            if (sessions.ResolveTicketParticipant(connection.SessionId, connection.ParticipantId) is not null ||
                !connections.TryRemove(connection.ConnectionId, connection.SessionId, connection.ParticipantId, out var removed) ||
                removed is null)
                continue;

            tickets.RevokeParticipant(connection.SessionId, connection.ParticipantId);
            signaling.RemoveParticipant(connection.SessionId, connection.ParticipantId);
            try { removed.Abort(); }
            catch (Exception exception)
            {
                logger.LogWarning("Stale SignalR connection abort failed; exception type {ExceptionType}.", exception.GetType().Name);
            }
        }
        return Task.CompletedTask;
    }

    private async Task NotifyActiveAsync(SessionSnapshot session, Guid participantId, string eventName, object payload)
    {
        if (sessions.ResolveTicketParticipant(session.SessionId, participantId) is not { } current ||
            current.SessionId != session.SessionId || current.ParticipantId != participantId ||
            !connections.TryGet(session.SessionId, participantId, out var connection) || connection is null)
            return;

        // Recheck after resolving the registry binding; connection identity is routing data, not authority.
        if (sessions.ResolveTicketParticipant(session.SessionId, participantId) != current ||
            !connections.TryGet(session.SessionId, participantId, out var currentConnection) ||
            currentConnection?.ConnectionId != connection.ConnectionId)
            return;

        await SendSafelyAsync(connection, eventName, payload);
    }

    private async Task NotifyTransportActiveAsync(SessionSnapshot snapshot, Guid participantId,
        TransportStateChangedNotification notification)
    {
        var context = sessions.ResolveSignalingContext(snapshot.SessionId, participantId);
        if (context is null || context.Sender.Permission != ParticipantPermission.Approved ||
            context.Revision != notification.Revision || context.NegotiationEpoch.ToString(System.Globalization.CultureInfo.InvariantCulture) != notification.NegotiationEpoch ||
            context.ReadinessGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture) != notification.ReadinessGeneration ||
            context.TransportStatus.ToString() != notification.State ||
            (context.AuthorizedNegotiationInitiator?.ToString() != notification.AuthorizedNegotiationInitiator))
            return;
        if (!connections.TryGet(snapshot.SessionId, participantId, out var connection) || connection is null)
            return;

        // Recheck authority and the exact connection binding before network delivery. A newer
        // transport revision supersedes this notification; clients can also reconcile via REST.
        if (sessions.ResolveSignalingContext(snapshot.SessionId, participantId) != context ||
            !connections.TryGet(snapshot.SessionId, participantId, out var currentConnection) ||
            currentConnection?.ConnectionId != connection.ConnectionId)
            return;
        await SendSafelyAsync(connection, nameof(ISessionHubClient.TransportStateChanged), notification);
    }

    private async Task NotifyTransferParticipantAsync(TransferSnapshot transfer, Guid participantId,
        string eventName, object payload)
    {
        var membership = sessions.ResolveTicketParticipant(transfer.SessionId, participantId);
        if (membership is not { Permission: ParticipantPermission.Approved } ||
            membership.SessionId != transfer.SessionId || membership.ParticipantId != participantId ||
            !ContainsParticipant(transfer, participantId) ||
            !connections.TryGet(transfer.SessionId, participantId, out var connection) || connection is null)
            return;

        if (!IsCurrentTransferRevision(transfer.SessionId, transfer.TransferId, transfer.TransferRevision) ||
            sessions.ResolveTicketParticipant(transfer.SessionId, participantId) != membership ||
            !connections.TryGet(transfer.SessionId, participantId, out var currentConnection) ||
            currentConnection?.ConnectionId != connection.ConnectionId)
            return;

        await SendSafelyAsync(connection, eventName, payload);
    }

    private async Task SendProgressAsync(TransferSnapshot transfer, TransferProgressNotification notification)
    {
        if (!IsCurrentProgress(transfer.SessionId, transfer.TransferId, notification.TransferRevision)) return;
        await NotifyTransferParticipantsAsync(notification, TransferParticipantIds(transfer));
    }

    private async Task NotifyTransferParticipantsAsync(TransferProgressNotification notification,
        IEnumerable<Guid> participantIds)
    {
        foreach (var participantId in participantIds)
        {
            var membership = sessions.ResolveTicketParticipant(notification.SessionId, participantId);
            if (membership is not { Permission: ParticipantPermission.Approved } ||
                membership.SessionId != notification.SessionId || membership.ParticipantId != participantId ||
                !connections.TryGet(notification.SessionId, participantId, out var connection) || connection is null)
                continue;

            if (!IsCurrentProgress(notification.SessionId, notification.TransferId, notification.TransferRevision) ||
                sessions.ResolveTicketParticipant(notification.SessionId, participantId) != membership ||
                !connections.TryGet(notification.SessionId, participantId, out var currentConnection) ||
                currentConnection?.ConnectionId != connection.ConnectionId)
                continue;
            await SendSafelyAsync(connection, nameof(ISessionHubClient.TransferProgress), notification);
        }
    }

    private bool TryRecordTransfer(TransferSnapshot transfer, bool allowReplacement)
    {
        lock (_transferGate)
        {
            if (_transferStates.TryGetValue(transfer.SessionId, out var existing))
            {
                if (existing.TransferId == transfer.TransferId)
                {
                    if (transfer.TransferRevision <= existing.TransferRevision) return false;
                }
                else if (!allowReplacement || existing.Status is not (TransferStatus.Completed or TransferStatus.Rejected or TransferStatus.Cancelled or TransferStatus.Failed))
                {
                    return false;
                }
            }
            else if (_transferStates.Count >= _maximumTrackedSessions)
            {
                var terminal = _transferStates.FirstOrDefault(entry => IsTerminal(entry.Value.Status));
                if (terminal.Equals(default(KeyValuePair<Guid, TransferDeliveryState>)))
                {
                    logger.LogWarning("Transfer notification tracking capacity reached; REST reconciliation remains available.");
                    return false;
                }
                _transferStates.Remove(terminal.Key);
            }

            _transferStates[transfer.SessionId] = new TransferDeliveryState(transfer.TransferId,
                transfer.SenderParticipantId, transfer.ReceiverParticipantId,
                transfer.TransferRevision, transfer.Status,
                IsTerminal(transfer.Status) ? null : _transferStates.GetValueOrDefault(transfer.SessionId)?.LastProgressTimestamp,
                null);
            return true;
        }
    }

    private bool IsCurrentTransferRevision(Guid sessionId, Guid transferId, long revision)
    {
        lock (_transferGate)
            return _transferStates.TryGetValue(sessionId, out var state) && state.TransferId == transferId &&
                state.TransferRevision == revision;
    }

    private bool IsCurrentProgress(Guid sessionId, Guid transferId, long revision)
    {
        lock (_transferGate)
            return _transferStates.TryGetValue(sessionId, out var state) && state.TransferId == transferId &&
                state.TransferRevision == revision && state.Status == TransferStatus.Transferring;
    }

    private void ClearTransferTracking(Guid sessionId, Guid? transferId = null)
    {
        lock (_transferGate)
        {
            if (_transferStates.TryGetValue(sessionId, out var state) &&
                (transferId is null || state.TransferId == transferId.Value))
                _transferStates.Remove(sessionId);
        }
    }

    private static TransferStateChangedNotification StateNotification(TransferSnapshot transfer,
        bool reconciliationRequired = false, int coalescedTransitionCount = 0) =>
        new(transfer.SessionId, transfer.TransferId, transfer.SessionRevision, transfer.TransferRevision,
            transfer.Status.ToString(), transfer.TerminalReason, transfer.ReceiverReportedSuccess,
            transfer.SenderReportedSuccess, reconciliationRequired, coalescedTransitionCount);

    private static TransferProgressNotification ProgressNotification(TransferSnapshot transfer) =>
        new(transfer.SessionId, transfer.TransferId, transfer.SessionRevision, transfer.TransferRevision,
            transfer.ReceivedBytes, transfer.Metadata.DeclaredBytes);

    private static IEnumerable<Guid> TransferParticipantIds(TransferSnapshot transfer)
    {
        yield return transfer.SenderParticipantId;
        if (transfer.ReceiverParticipantId != transfer.SenderParticipantId)
            yield return transfer.ReceiverParticipantId;
    }

    private static bool ContainsParticipant(TransferSnapshot transfer, Guid participantId) =>
        transfer.SenderParticipantId == participantId || transfer.ReceiverParticipantId == participantId;

    private static bool IsTerminal(TransferStatus status) => status is TransferStatus.Completed or
        TransferStatus.Rejected or TransferStatus.Cancelled or TransferStatus.Failed;

    private sealed class TransferDeliveryState(Guid transferId, Guid senderParticipantId, Guid receiverParticipantId,
        long transferRevision,
        TransferStatus status, long? lastProgressTimestamp, TransferProgressNotification? pendingProgress)
    {
        public Guid TransferId { get; } = transferId;
        public Guid SenderParticipantId { get; } = senderParticipantId;
        public Guid ReceiverParticipantId { get; } = receiverParticipantId;
        public long TransferRevision { get; set; } = transferRevision;
        public TransferStatus Status { get; set; } = status;
        public long? LastProgressTimestamp { get; set; } = lastProgressTimestamp;
        public TransferProgressNotification? PendingProgress { get; set; } = pendingProgress;
    }

    private async Task RevokeAndNotifyParticipantAsync(Guid sessionId, Guid participantId, string eventName, object payload)
    {
        tickets.RevokeParticipant(sessionId, participantId);
        if (!connections.TryGet(sessionId, participantId, out var current) || current is null ||
            !connections.TryRemove(current.ConnectionId, sessionId, participantId, out var connection) || connection is null)
            return;

        // Removing the exact registry binding closes the authorization path before network work.
        // The terminal event is best effort; the connection is always aborted afterward.
        try
        {
            await SendRevocationSafelyAsync(connection, eventName, payload);
        }
        finally
        {
            try { connection.Abort(); }
            catch (Exception exception)
            {
                logger.LogWarning("SignalR connection abort failed for {EventName}; exception type {ExceptionType}.", eventName, exception.GetType().Name);
            }
        }
    }

    private async Task SendRevocationSafelyAsync(ParticipantConnection connection, string eventName, object payload)
    {
        Task? delivery = null;
        using var timeout = new CancellationTokenSource(TerminalDeliveryLimit);
        using var sendCancellation = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, connection.Revoked);
        try
        {
            delivery = hub.Clients.Client(connection.ConnectionId).SendCoreAsync(eventName, [payload], sendCancellation.Token);
            await delivery.WaitAsync(TerminalDeliveryLimit);
        }
        catch (TimeoutException)
        {
            sendCancellation.Cancel();
            if (delivery is { IsCompleted: false } pending)
                _ = pending.ContinueWith(static task => _ = task.Exception, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            logger.LogWarning("SignalR terminal notification timed out for {EventName}.", eventName);
        }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested)
        {
            if (delivery is { IsCompleted: false } pending)
                _ = pending.ContinueWith(static task => _ = task.Exception, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            logger.LogWarning("SignalR terminal notification timed out for {EventName}.", eventName);
        }
        catch (Exception exception)
        {
            logger.LogWarning("SignalR terminal notification failed for {EventName}; exception type {ExceptionType}.", eventName, exception.GetType().Name);
        }
    }

    private async Task SendSafelyAsync(ParticipantConnection connection, string eventName, object payload)
    {
        try
        {
            await hub.Clients.Client(connection.ConnectionId).SendCoreAsync(eventName, [payload], connection.Revoked);
        }
        catch (Exception exception)
        {
            logger.LogWarning("SignalR notification delivery failed for {EventName}; exception type {ExceptionType}.",
                eventName, exception.GetType().Name);
        }
    }

    private static SessionStateChangedNotification StateNotification(SessionSnapshot session) =>
        new(session.SessionId, session.Status.ToString(), session.Revision);

    private static IEnumerable<Guid> ParticipantIds(SessionSnapshot session)
    {
        yield return session.Creator.ParticipantId;
        if (session.Joiner is { } joiner && joiner.ParticipantId != session.Creator.ParticipantId)
            yield return joiner.ParticipantId;
    }
}
