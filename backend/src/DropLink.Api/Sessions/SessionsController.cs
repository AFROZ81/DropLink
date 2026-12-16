using System.Security.Claims;
using DropLink.Core.Sessions;
using DropLink.Api.RealTime;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace DropLink.Api.Sessions;

[ApiController]
[Route("api/sessions")]
[Produces("application/json")]
public sealed class SessionsController(ISessionManager sessions, IConnectionTicketStore tickets, SessionNotificationPublisher? notifications = null) : ControllerBase
{
    [HttpGet("{id:guid}")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<SessionStatusResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    public ActionResult<SessionStatusResponse> GetStatus(Guid id)
    {
        Response.Headers.CacheControl = "no-store";
        if (!Guid.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out var participantId) ||
            !Guid.TryParse(User.FindFirstValue("session_id"), out var authenticatedSessionId) ||
            authenticatedSessionId != id ||
            HttpContext.Items[SessionAuthenticationDefaults.CredentialItemKey] is not string credential)
        {
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        }

        var result = sessions.ReadStatus(id, participantId, credential);
        if (!result.Succeeded || result.Session is null)
        {
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        }

        var snapshot = result.Session;
        var participant = snapshot.Creator.ParticipantId == participantId
            ? snapshot.Creator
            : snapshot.Joiner?.ParticipantId == participantId ? snapshot.Joiner : null;
        if (participant is null) return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var pendingParticipantId = participant.Role == ParticipantRole.Creator && snapshot.Status == SessionStatus.AwaitingApproval
            ? snapshot.Joiner?.ParticipantId
            : null;
        return Ok(new SessionStatusResponse(snapshot.SessionId, snapshot.Status.ToString(), participant.ParticipantId, participant.Role.ToString(), participant.Permission.ToString(), snapshot.CreatedAt, snapshot.Revision, pendingParticipantId));
    }

    [HttpPost("{id:guid}/connection-ticket")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<ConnectionTicketResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status503ServiceUnavailable)]
    public ActionResult<ConnectionTicketResponse> CreateConnectionTicket(Guid id)
    {
        Response.Headers.CacheControl = "no-store";
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var participant = sessions.Authenticate(id, credential);
        if (participant is null || participant.SessionId != id || participant.ParticipantId != participantId)
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var result = tickets.Issue(participant);
        if (result.Error == ConnectionTicketIssueError.Unauthorized)
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        if (!result.Succeeded || result.Ticket is null)
            return ProblemResult(StatusCodes.Status503ServiceUnavailable, "connection_unavailable", "A connection ticket cannot be issued right now.");

        return Ok(new ConnectionTicketResponse(result.Ticket.Value, result.Ticket.ExpiresAt));
    }

    [HttpPost("{id:guid}/approve")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    public Task<ActionResult<SessionStatusResponse>> Approve(Guid id, [FromBody] PendingParticipantRequest? request) =>
        ChangeState(id, request, approve: true);

    [HttpPost("{id:guid}/reject")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    public Task<ActionResult<SessionStatusResponse>> Reject(Guid id, [FromBody] PendingParticipantRequest? request) =>
        ChangeState(id, request, approve: false);

    [HttpPost("{id:guid}/withdraw")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    public async Task<ActionResult<SessionStatusResponse>> Withdraw(Guid id)
    {
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        var result = sessions.Withdraw(id, participantId, credential);
        if (result.Succeeded && result.Session is { } snapshot && notifications is not null)
            await notifications.PairingWithdrawnAsync(snapshot, participantId);
        return result.Succeeded ? NoContent() : LifecycleResult(result, id, participantId);
    }

    [HttpPost("{id:guid}/connected")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    public Task<ActionResult<SessionStatusResponse>> Connected(Guid id) =>
        ChangeState(id, (sessionId, participantId, credential) => sessions.Connect(sessionId, participantId, credential));

    [HttpPost("{id:guid}/close")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    public Task<ActionResult<SessionStatusResponse>> Close(Guid id) =>
        ChangeState(id, (sessionId, participantId, credential) => sessions.Close(sessionId, participantId, credential), terminal: true);

    private async Task<ActionResult<SessionStatusResponse>> ChangeState(Guid id, PendingParticipantRequest? request, bool approve)
    {
        if (request is null || request.PendingParticipantId == Guid.Empty)
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_request", "A pending participant identifier is required.");
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        var result = sessions.Approve(id, participantId, request.PendingParticipantId, credential, approve);
        if (result.Succeeded && result.Session is { } snapshot)
        {
            if (notifications is not null)
            {
                if (approve)
                    await notifications.PairingApprovedAsync(snapshot, request.PendingParticipantId);
                else
                    await notifications.PairingRejectedAsync(snapshot, request.PendingParticipantId, "creator_rejected");
            }
        }
        return LifecycleResult(result, id, participantId);
    }

    private async Task<ActionResult<SessionStatusResponse>> ChangeState(Guid id, Func<Guid, Guid, string?, SessionOperationResult> operation, bool terminal = false)
    {
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        var result = operation(id, participantId, credential);
        if (result.Succeeded && result.StateChanged && result.Session is { } snapshot)
        {
            if (notifications is not null)
            {
                if (terminal)
                    await notifications.SessionTerminatedAsync(snapshot);
                else
                    await notifications.SessionStateChangedAsync(snapshot);
            }
        }
        return LifecycleResult(result, id, participantId);
    }

    private ActionResult<SessionStatusResponse> LifecycleResult(SessionOperationResult result, Guid sessionId, Guid participantId)
    {
        if (!result.Succeeded || result.Session is null)
        {
            var status = result.Error switch
            {
                SessionError.Unauthorized => StatusCodes.Status403Forbidden,
                SessionError.NotFound => StatusCodes.Status404NotFound,
                SessionError.InvalidState or SessionError.Conflict => StatusCodes.Status409Conflict,
                _ => StatusCodes.Status400BadRequest
            };
            return ProblemResult(status, result.Error.ToString().ToLowerInvariant(), "The session operation cannot be completed.");
        }

        var snapshot = result.Session;
        var participant = snapshot.Creator.ParticipantId == participantId
            ? snapshot.Creator
            : snapshot.Joiner?.ParticipantId == participantId ? snapshot.Joiner : null;
        if (participant is null) return ProblemResult(StatusCodes.Status403Forbidden, "unauthorized", "The session operation cannot be completed.");
        var pending = participant.Role == ParticipantRole.Creator && snapshot.Status == SessionStatus.AwaitingApproval ? snapshot.Joiner?.ParticipantId : null;
        return Ok(new SessionStatusResponse(snapshot.SessionId, snapshot.Status.ToString(), participant.ParticipantId, participant.Role.ToString(), participant.Permission.ToString(), snapshot.CreatedAt, snapshot.Revision, pending));
    }

    private bool TryGetAuthenticatedActor(Guid routeSessionId, out Guid participantId, out string credential)
    {
        participantId = Guid.Empty;
        credential = string.Empty;
        if (!Guid.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out participantId) ||
            !Guid.TryParse(User.FindFirstValue("session_id"), out var authenticatedSessionId) ||
            authenticatedSessionId != routeSessionId ||
            HttpContext.Items[SessionAuthenticationDefaults.CredentialItemKey] is not string token)
        {
            return false;
        }
        credential = token;
        return true;
    }

    [HttpPost]
    [EnableRateLimiting("session-create")]
    [ProducesResponseType<CreateSessionResponse>(StatusCodes.Status201Created)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status503ServiceUnavailable)]
    public ActionResult<CreateSessionResponse> Create()
    {
        Response.Headers.CacheControl = "no-store";
        var result = sessions.Create();
        if (!result.Succeeded)
        {
            return ProblemResult(StatusCodes.Status503ServiceUnavailable, "session_unavailable", "A session cannot be created right now.");
        }

        var issued = result.IssuedCredential!;
        var response = new CreateSessionResponse(issued.SessionId, issued.ParticipantId, issued.Credential, result.PairingCode!, issued.Session.PairingCodeExpiresAt, issued.Session.Status.ToString());
        return StatusCode(StatusCodes.Status201Created, response);
    }

    [HttpPost("join")]
    [Consumes("application/json")]
    [EnableRateLimiting("session-pair")]
    [ProducesResponseType<JoinSessionResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    public async Task<ActionResult<JoinSessionResponse>> Join([FromBody] JoinSessionRequest? request)
    {
        Response.Headers.CacheControl = "no-store";
        if (request?.PairingCode is not { Length: 6 } code || code.Any(character => character is < '0' or > '9'))
        {
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_pairing_code_format", "Pairing code must contain exactly six ASCII digits.");
        }

        var result = sessions.Join(code);
        if (!result.Succeeded)
        {
            return ProblemResult(StatusCodes.Status404NotFound, "pairing_code_unavailable", "The pairing code is invalid, expired, or unavailable.");
        }

        if (notifications is not null)
            await notifications.PairingRequestedAsync(result.Session!, result.IssuedCredential!.ParticipantId);

        var issued = result.IssuedCredential!;
        var permission = result.Session!.Joiner!.Permission;
        return Ok(new JoinSessionResponse(issued.SessionId, issued.ParticipantId, issued.Credential, result.Session.Status.ToString(), permission.ToString()));
    }

    private ObjectResult ProblemResult(int status, string code, string detail)
    {
        if (status == StatusCodes.Status401Unauthorized)
        {
            Response.Headers.WWWAuthenticate = "Bearer";
        }

        var problem = new ProblemDetails
        {
            Status = status,
            Title = status == StatusCodes.Status503ServiceUnavailable ? "Session unavailable" : "Request cannot be completed.",
            Detail = detail,
            Type = "about:blank"
        };
        problem.Extensions["code"] = code;
        return StatusCode(status, problem);
    }
}
