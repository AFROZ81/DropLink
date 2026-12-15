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
    SessionSignalingRelay signaling) : Hub<ISessionHubClient>
{
    public Task<SignalingInvocationResult> SendOffer(SdpOfferRequest? request) =>
        InvokeSignalingAsync(() => signaling.SendOfferAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted));

    public Task<SignalingInvocationResult> SendAnswer(SdpAnswerRequest? request) =>
        InvokeSignalingAsync(() => signaling.SendAnswerAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted));

    public Task<SignalingInvocationResult> SendIceCandidate(IceCandidateRequest? request) =>
        InvokeSignalingAsync(() => signaling.SendIceCandidateAsync(GetSignalingIdentity(), Context.ConnectionId, request, Context.ConnectionAborted));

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
        if (current is null ||
            !string.Equals(principal?.FindFirstValue(ClaimTypes.Role), current.Role.ToString(), StringComparison.Ordinal) ||
            !string.Equals(principal?.FindFirstValue("permission"), current.Permission.ToString(), StringComparison.Ordinal) ||
            !connections.TryRegister(sessionId, participantId, Context.ConnectionId, CreateAbortAction(Context), Context.ConnectionAborted))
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

        await base.OnConnectedAsync();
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
