using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.SignalR;
using System.Security.Claims;
using DropLink.Core.Sessions;

namespace DropLink.Api.RealTime;

public static class SessionHubAuthorization
{
    public const string Policy = "SessionHub";
    public const string AuthenticationScheme = "DropLinkSessionTicket";
}

[Authorize(Policy = SessionHubAuthorization.Policy)]
public sealed class SessionHub(
    ISessionManager sessions,
    ParticipantConnectionRegistry connections,
    SessionSignalingRelay signaling,
    SessionNotificationPublisher notifications) : Hub<ISessionHubClient>
{
    public Task<SignalingInvocationResult> SendOffer(SdpOfferRequest? request) =>
        InvokeSignalingAsync(() => signaling.SendOfferAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted));

    public Task<SignalingInvocationResult> SendAnswer(SdpAnswerRequest? request) =>
        InvokeSignalingAsync(() => signaling.SendAnswerAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted));

    public Task<SignalingInvocationResult> SendIceCandidate(IceCandidateRequest? request) =>
        InvokeSignalingAsync(() => signaling.SendIceCandidateAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted));

    public async Task<ReplacementPeerReadyResult> AnnounceReplacementPeerReady(ReplacementPeerReadyRequest? request)
    {
        try
        {
            return await signaling.AnnounceReplacementPeerReadyAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted);
        }
        catch (HubException)
        {
            return new(false);
        }
    }

    private static async Task<SignalingInvocationResult> InvokeSignalingAsync(Func<Task> operation)
    {
        try
        {
            await operation();
            return new SignalingInvocationResult(true);
        }
        catch (HubException exception)
        {
            // HubException messages are not necessarily returned verbatim when detailed errors
            // are disabled, so expected failures use this explicit stable, sanitized result.
            return new SignalingInvocationResult(false, exception.Message);
        }
    }

    public override async Task OnConnectedAsync()
    {
        var principal = Context.User;
        if (!Guid.TryParse(principal?.FindFirstValue("session_id"), out var sessionId) ||
            !Guid.TryParse(principal?.FindFirstValue(ClaimTypes.NameIdentifier), out var participantId))
        {
            Context.Abort();
            return;
        }

        var current = sessions.ResolveTicketParticipant(sessionId, participantId);
        var recoveryCycleId = AuthenticatedRecoveryCycleId(principal);
        if (current is null ||
            !string.Equals(principal?.FindFirstValue(ClaimTypes.Role), current.Role.ToString(), StringComparison.Ordinal) ||
            !string.Equals(principal?.FindFirstValue("permission"), current.Permission.ToString(), StringComparison.Ordinal) ||
            !connections.TryRegister(sessionId, participantId, Context.ConnectionId, CreateAbortAction(Context), Context.ConnectionAborted,
                recoveryCycleId, connected => { _ = sessions.SetSignalRPresence(sessionId, participantId, connected); }))
        {
            Context.Abort();
            return;
        }

        // The session can be revoked after the first membership check but before registration.
        // Recheck only after the exact binding exists so a concurrent revocation either sees and
        // aborts it, or this check removes and aborts it itself.
        var registeredParticipant = sessions.ResolveTicketParticipant(sessionId, participantId);
        if (registeredParticipant != current ||
            !connections.TryGet(sessionId, participantId, out var registeredConnection) ||
            registeredConnection?.ConnectionId != Context.ConnectionId)
        {
            if (connections.TryRemove(Context.ConnectionId, sessionId, participantId, out var removed))
                removed?.Abort();
            else
                Context.Abort();
            return;
        }

        var settlement = SettleCurrentRecoveryConnection(sessionId, participantId, principal);
        await base.OnConnectedAsync();
        if (settlement.Changed is { } changed)
            await notifications.TransportStateChangedAsync(changed);
    }

    /// <summary>
    /// Confirms this exact authenticated recovery connection after the client SignalR handshake.
    /// The method has no client-supplied cycle argument; the cycle comes from the consumed ticket.
    /// </summary>
    public async Task<bool> ConfirmRecoveryConnection()
    {
        if (!Guid.TryParse(Context.User?.FindFirstValue("session_id"), out var sessionId) ||
            !Guid.TryParse(Context.User?.FindFirstValue(ClaimTypes.NameIdentifier), out var participantId))
            return false;
        var settlement = SettleCurrentRecoveryConnection(sessionId, participantId, Context.User);
        if (settlement.Changed is not null) await notifications.TransportStateChangedAsync(settlement.Changed);
        return settlement.Valid && !Context.ConnectionAborted.IsCancellationRequested &&
            connections.TryGet(sessionId, participantId, out var current) && current?.ConnectionId == Context.ConnectionId;
    }

    private (bool Valid, SessionSnapshot? Changed) SettleCurrentRecoveryConnection(Guid sessionId, Guid participantId, ClaimsPrincipal? principal)
    {
        if (Context.ConnectionAborted.IsCancellationRequested) return (false, null);
        var recoveryCycleId = AuthenticatedRecoveryCycleId(principal);
        if (recoveryCycleId is null)
            return (false, null);

        SessionOperationResult settlement = SessionOperationResult.Fail(SessionError.Conflict);
        var stillRegistered = connections.TryExecuteRecoverySettlement(sessionId, participantId, Context.ConnectionId, recoveryCycleId.Value, connectedParticipantIds =>
        {
            var authenticated = sessions.ResolveTicketParticipant(sessionId, participantId);
            if (authenticated is null ||
                !string.Equals(principal?.FindFirstValue(ClaimTypes.Role), authenticated.Role.ToString(), StringComparison.Ordinal) ||
                !string.Equals(principal?.FindFirstValue("permission"), authenticated.Permission.ToString(), StringComparison.Ordinal))
                return false;

            settlement = sessions.SettleSignalRRecoveryConnection(authenticated, recoveryCycleId.Value, connectedParticipantIds);
            return settlement.Succeeded;
        }, out var settled);

        var changed = stillRegistered && settled && settlement.StateChanged && settlement.Session is
            { Recovery: { Purpose: RecoveryPurpose.Transport, Status: RecoveryCycleStatus.Active } } snapshot
                ? snapshot
                : null;
        return (stillRegistered && settled, changed);
    }

    private Guid? AuthenticatedRecoveryCycleId(ClaimsPrincipal? principal)
    {
        var authenticatedCycle = Context.GetHttpContext()?.Items[SessionTicketTransport.RecoveryCycleItemKey];
        if (authenticatedCycle is Guid cycleId) return cycleId;
        return Guid.TryParse(principal?.FindFirstValue("recovery_cycle_id"), out cycleId) ? cycleId : null;
    }

    private static Action CreateAbortAction(HubCallerContext context)
    {
        var aborted = 0;
        return () =>
        {
            if (Interlocked.Exchange(ref aborted, 1) == 0)
                context.Abort();
        };
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        if (Guid.TryParse(Context.User?.FindFirstValue("session_id"), out var sessionId) &&
            Guid.TryParse(Context.User?.FindFirstValue(ClaimTypes.NameIdentifier), out var participantId))
            connections.Remove(Context.ConnectionId, sessionId, participantId);

        await base.OnDisconnectedAsync(exception);
    }

    private SignalingParticipantIdentity GetSignalingIdentity()
    {
        var principal = Context.User;
        if (!Guid.TryParse(principal?.FindFirstValue("session_id"), out var sessionId) ||
            !Guid.TryParse(principal?.FindFirstValue(ClaimTypes.NameIdentifier), out var participantId) ||
            !Enum.TryParse<ParticipantRole>(principal?.FindFirstValue(ClaimTypes.Role), ignoreCase: false, out var role) ||
            !Enum.IsDefined(role))
            throw new HubException(SignalingErrorCodes.Unauthorized);

        return new SignalingParticipantIdentity(sessionId, participantId, role);
    }
}
