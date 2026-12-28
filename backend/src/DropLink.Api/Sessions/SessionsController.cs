using System.Security.Claims;
using System.Globalization;
using DropLink.Core.Sessions;
using DropLink.Api.RealTime;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace DropLink.Api.Sessions;

[ApiController]
[Route("api/sessions")]
[Produces("application/json")]
public sealed class SessionsController(ISessionManager sessions, IConnectionTicketStore tickets, SessionNotificationPublisher? notifications = null, TimeProvider? timeProvider = null) : ControllerBase
{
    [HttpGet("{id:guid}")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<SessionStatusResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    public async Task<ActionResult<SessionStatusResponse>> GetStatus(Guid id)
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
        if (result.StateChanged && notifications is not null)
            await notifications.TransportStateChangedAsync(snapshot);
        var participant = snapshot.Creator.ParticipantId == participantId
            ? snapshot.Creator
            : snapshot.Joiner?.ParticipantId == participantId ? snapshot.Joiner : null;
        if (participant is null) return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var pendingParticipantId = participant.Role == ParticipantRole.Creator && snapshot.Status == SessionStatus.AwaitingApproval
            ? snapshot.Joiner?.ParticipantId
            : null;
        return Ok(ToStatusResponse(snapshot, participant, pendingParticipantId));
    }

    [HttpPost("{id:guid}/connection-ticket")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<ConnectionTicketResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status503ServiceUnavailable)]
    public ActionResult<ConnectionTicketResponse> CreateConnectionTicket(Guid id, [FromQuery] string? recoveryCycleId = null)
    {
        Response.Headers.CacheControl = "no-store";
        if (recoveryCycleId is not null && !TryParseCanonicalGuid(recoveryCycleId, out _))
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_request", "The recovery cycle identifier is invalid.");
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var participant = sessions.Authenticate(id, credential);
        if (participant is null || participant.SessionId != id || participant.ParticipantId != participantId)
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var result = tickets.Issue(participant, recoveryCycleId is null ? null : Guid.ParseExact(recoveryCycleId, "D"));
        if (result.Error == ConnectionTicketIssueError.Unauthorized)
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");
        if (!result.Succeeded || result.Ticket is null)
            return ProblemResult(StatusCodes.Status503ServiceUnavailable, "connection_unavailable", "A connection ticket cannot be issued right now.");

        return Ok(new ConnectionTicketResponse(result.Ticket.Value, result.Ticket.ExpiresAt));
    }

    [HttpPost("{id:guid}/recovery")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<RecoveryOperationResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status403Forbidden)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    public async Task<ActionResult<RecoveryOperationResponse>> Recovery(Guid id, [FromBody] RecoveryOperationRequest? request)
    {
        Response.Headers.CacheControl = "no-store";
        if (request is null || !TryCreateRecoveryCommand(request, out var command))
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_request", "The recovery operation request is invalid.");
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var result = sessions.ExecuteRecoveryOperation(id, participantId, credential, command);
        if (notifications is not null)
            await notifications.PublishPendingTransferCleanupEventsAsync();
        if (result.Session is { } snapshot && notifications is not null &&
            (result.TransportStateChanged || result.Succeeded && !result.Replay))
            await notifications.TransportStateChangedAsync(snapshot);
        return RecoveryResult(result, participantId, command.RequestId);
    }

    [HttpPost("{id:guid}/recovery/readiness")]
    [Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<RecoveryOperationResponse>(StatusCodes.Status200OK)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status400BadRequest)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status401Unauthorized)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status403Forbidden)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status404NotFound)]
    [ProducesResponseType<ProblemDetails>(StatusCodes.Status409Conflict)]
    public async Task<ActionResult<RecoveryOperationResponse>> RecoveryReadiness(Guid id, [FromBody] RecoveryReadinessRequest? request)
    {
        Response.Headers.CacheControl = "no-store";
        if (request is null || !TryCreateReadinessCommand(request, out var command))
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_request", "The recovery readiness request is invalid.");
        if (!TryGetAuthenticatedActor(id, out var participantId, out var credential))
            return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required", "Valid session credentials are required.");

        var result = sessions.ExecuteRecoveryOperation(id, participantId, credential, command);
        if (notifications is not null)
            await notifications.PublishPendingTransferCleanupEventsAsync();
        if (result.Session is { } snapshot && notifications is not null &&
            (result.TransportStateChanged || result.Succeeded && !result.Replay))
            await notifications.TransportStateChangedAsync(snapshot);
        return RecoveryResult(result, participantId, command.RequestId);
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
        return Ok(ToStatusResponse(snapshot, participant, pending));
    }

    private ActionResult<RecoveryOperationResponse> RecoveryResult(RecoveryOperationResult result, Guid participantId, Guid requestId)
    {
        if (!result.Succeeded || result.Session is null)
        {
            var status = result.Error switch
            {
                SessionError.Unauthorized => StatusCodes.Status403Forbidden,
                SessionError.NotFound => StatusCodes.Status404NotFound,
                SessionError.InvalidInput => StatusCodes.Status400BadRequest,
                _ => StatusCodes.Status409Conflict
            };
            var code = result.RequestIdConflict ? "request_id_conflict" : result.Error.ToString().ToLowerInvariant();
            return ProblemResult(status, code, "The recovery operation cannot be completed.");
        }

        var snapshot = result.Session;
        var participant = snapshot.Creator.ParticipantId == participantId
            ? snapshot.Creator
            : snapshot.Joiner?.ParticipantId == participantId ? snapshot.Joiner : null;
        if (participant is null || participant.Permission != ParticipantPermission.Approved)
            return ProblemResult(StatusCodes.Status403Forbidden, "unauthorized", "The recovery operation cannot be completed.");
        var (transport, recovery) = ToTransportAndRecovery(snapshot, participant);
        return Ok(new RecoveryOperationResponse(requestId, snapshot.SessionId, snapshot.Status.ToString(), snapshot.Revision, transport, recovery, result.Replay));
    }

    private SessionStatusResponse ToStatusResponse(SessionSnapshot snapshot, ParticipantSnapshot participant, Guid? pendingParticipantId)
    {
        var transportAndRecovery = participant.Permission == ParticipantPermission.Approved
            ? ToTransportAndRecovery(snapshot, participant)
            : ((SessionTransportResponse?)null, (RecoveryCycleStatusResponse?)null);
        return new(snapshot.SessionId, snapshot.Status.ToString(), participant.ParticipantId, participant.Role.ToString(), participant.Permission.ToString(),
            snapshot.CreatedAt, snapshot.Revision, pendingParticipantId, transportAndRecovery.Item1, transportAndRecovery.Item2,
            participant.Permission == ParticipantPermission.Approved && snapshot.RecoveryRetryEligible);
    }

    private (SessionTransportResponse? Transport, RecoveryCycleStatusResponse? Recovery) ToTransportAndRecovery(SessionSnapshot snapshot, ParticipantSnapshot participant)
    {
        var currentTransport = snapshot.Transport;
        SessionTransportResponse? transport = currentTransport is not null
            ? new SessionTransportResponse(currentTransport.Status.ToString(), currentTransport.NegotiationEpoch, currentTransport.ReadinessGeneration,
                participant.Role == ParticipantRole.Creator ? currentTransport.CreatorReady : currentTransport.JoinerReady)
            : null;
        if (snapshot.Recovery is not { } cycle) return (transport, null);

        var now = timeProvider?.GetUtcNow() ?? TimeProvider.System.GetUtcNow();
        var replacementEligible = cycle.Purpose == RecoveryPurpose.Transport && cycle.Status == RecoveryCycleStatus.Active &&
            !cycle.ReplacementUsed && now >= cycle.PassiveDeadlineAt && now < cycle.DeadlineAt && currentTransport?.Status != SessionTransportStatus.Ready;
        var remaining = participant.Role == ParticipantRole.Creator
            ? cycle.CreatorTicketIssuancesRemaining
            : cycle.JoinerTicketIssuancesRemaining;
        var replacementWindowOpen = cycle.ReplacementDeadlineAt is { } replacementDeadline && now < replacementDeadline;
        var authorizedInitiator = cycle.Purpose == RecoveryPurpose.Transport && cycle.Status == RecoveryCycleStatus.Active &&
            now < cycle.DeadlineAt && (replacementEligible || replacementWindowOpen) ? ParticipantRole.Creator.ToString() : null;
        return (transport, new RecoveryCycleStatusResponse(Guid.Parse(cycle.CycleId), cycle.Purpose.ToString(), cycle.Status.ToString(), cycle.StartedAt,
            cycle.DeadlineAt, cycle.PassiveDeadlineAt, cycle.ReplacementDeadlineAt, cycle.ReplacementUsed, replacementEligible, remaining,
            cycle.CooldownUntil, snapshot.RecoveryRetryEligible, authorizedInitiator));
    }

    private static bool TryCreateRecoveryCommand(RecoveryOperationRequest request, out RecoveryOperationCommand command)
    {
        command = default!;
        if (!TryParseRequestId(request.RequestId, out var requestId) || !TryParseExpectedRevision(request.ExpectedSessionRevision, out var revision) ||
            !TryParseClientCounter(request.NegotiationEpoch, out var epoch) || !TryParseClientCounter(request.ReadinessGeneration, out var generation)) return false;
        var hasCycleId = request.RecoveryCycleId is not null;
        if (hasCycleId && !TryParseCanonicalGuid(request.RecoveryCycleId!, out _)) return false;
        var cycleId = hasCycleId ? Guid.ParseExact(request.RecoveryCycleId!, "D") : (Guid?)null;
        var kind = request.Operation switch
        {
            "startSignalROnly" => RecoveryOperationKind.StartSignalROnly,
            "startTransport" => RecoveryOperationKind.StartTransport,
            "requestReplacementNegotiation" => RecoveryOperationKind.RequestReplacementNegotiation,
            _ => (RecoveryOperationKind?)null
        };
        if (kind is null || kind == RecoveryOperationKind.RequestReplacementNegotiation && cycleId is null) return false;
        command = new(requestId, kind.Value, revision, cycleId, epoch, generation);
        return true;
    }

    private static bool TryCreateReadinessCommand(RecoveryReadinessRequest request, out RecoveryOperationCommand command)
    {
        command = default!;
        if (!TryParseRequestId(request.RequestId, out var requestId) || !TryParseExpectedRevision(request.ExpectedSessionRevision, out var revision) ||
            !TryParseClientCounter(request.NegotiationEpoch, out var epoch) || !TryParseClientCounter(request.ReadinessGeneration, out var generation) ||
            !TryParseCanonicalGuid(request.RecoveryCycleId, out var cycleId)) return false;
        var kind = request.Report switch
        {
            "transportLost" => RecoveryOperationKind.ReportTransportLoss,
            "participantReady" => RecoveryOperationKind.ReportReadiness,
            _ => (RecoveryOperationKind?)null
        };
        if (kind is null) return false;
        command = new(requestId, kind.Value, revision, cycleId, epoch, generation);
        return true;
    }

    private static bool TryParseRequestId(string? value, out Guid requestId) => TryParseCanonicalGuid(value, out requestId) && requestId != Guid.Empty;

    private static bool TryParseExpectedRevision(long? value, out long revision)
    {
        revision = value ?? -1;
        return value is >= 0 and <= 9_007_199_254_740_991;
    }

    private static bool TryParseClientCounter(string? value, out long counter)
    {
        counter = 0;
        return value is not null && long.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out counter) &&
            counter is > 0 and <= 9_007_199_254_740_991 &&
            string.Equals(counter.ToString(CultureInfo.InvariantCulture), value, StringComparison.Ordinal);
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

    private static bool TryParseCanonicalGuid(string? value, out Guid parsed)
    {
        parsed = Guid.Empty;
        return value is not null && Guid.TryParseExact(value, "D", out parsed) &&
            string.Equals(parsed.ToString("D"), value, StringComparison.Ordinal);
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
