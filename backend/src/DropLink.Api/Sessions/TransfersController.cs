using System.Security.Claims;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;

namespace DropLink.Api.Sessions;

[ApiController]
[Route("api/sessions/{id:guid}/transfers")]
[Authorize(AuthenticationSchemes = SessionAuthenticationDefaults.Scheme)]
[Produces("application/json")]
public sealed class TransfersController(ISessionManager sessions, SessionNotificationPublisher? notifications = null,
    ILogger<TransfersController>? logger = null) : ControllerBase
{
    [HttpPost]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<TransferMutationResponse>(StatusCodes.Status201Created)]
    public async Task<ActionResult<TransferMutationResponse>> Create(Guid id, [FromBody] CreateTransferHttpRequest? request)
    {
        Response.Headers.CacheControl = "no-store";
        if (request is null || !TryActor(id, out var participantId, out var credential) ||
            !TryKind(request.Kind, out var kind))
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");

        var result = sessions.AdmitTransfer(id, participantId, credential, new CreateTransferRequest(
            request.OperationId, request.AdmissionSequence, request.ExpectedSessionRevision, kind, request.DeclaredBytes,
            request.FileName, request.MimeHint, request.Utf16CodeUnits, request.Utf8PayloadBytes));
        await PublishPendingCleanupAsync();
        if (!result.Succeeded) return TransferProblem(result.Error);
        if (result.StateChanged && result.Transfer is { } created)
            await PublishSafelyAsync(() => notifications?.TransferRequestedAsync(created));
        var response = MutationResponse(result);
        if (response is null)
            return ProblemResult(result.Replayed ? StatusCodes.Status409Conflict : StatusCodes.Status503ServiceUnavailable,
                result.Replayed ? "transfer_result_expired" : "transfer_unavailable");
        return StatusCode(StatusCodes.Status201Created, response);
    }

    [HttpGet("current")]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<TransferReconciliationResponse>(StatusCodes.Status200OK)]
    public async Task<ActionResult<TransferReconciliationResponse>> Current(Guid id)
    {
        Response.Headers.CacheControl = "no-store";
        if (!TryActor(id, out var participantId, out var credential)) return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required");
        var result = sessions.ReadCurrentTransfer(id, participantId, credential);
        await PublishPendingCleanupAsync();
        if (!result.Succeeded) return TransferProblem(result.Error);
        return Ok(new TransferReconciliationResponse(result.Transfer is null ? null : TransferSnapshotResponse.From(result.Transfer),
            result.NextAdmissionSequence, result.NextOperationSequence, result.CurrentSessionRevision));
    }

    [HttpGet("{transferId:guid}")]
    [EnableRateLimiting("session-participant")]
    [ProducesResponseType<TransferReconciliationResponse>(StatusCodes.Status200OK)]
    public async Task<ActionResult<TransferReconciliationResponse>> Read(Guid id, Guid transferId)
    {
        Response.Headers.CacheControl = "no-store";
        if (!TryActor(id, out var participantId, out var credential)) return ProblemResult(StatusCodes.Status401Unauthorized, "authentication_required");
        var result = sessions.ReadTransfer(id, participantId, credential, transferId);
        await PublishPendingCleanupAsync();
        if (!result.Succeeded) return TransferProblem(result.Error);
        return Ok(new TransferReconciliationResponse(result.Transfer is null ? null : TransferSnapshotResponse.From(result.Transfer),
            result.NextAdmissionSequence, result.NextOperationSequence, result.CurrentSessionRevision));
    }

    [HttpPost("{transferId:guid}/decision")]
    [EnableRateLimiting("session-participant")]
    public async Task<ActionResult<TransferMutationResponse>> Decide(Guid id, Guid transferId, [FromBody] TransferDecisionHttpRequest? request)
    {
        if (request is null || !TryActor(id, out var participantId, out var credential) || !TryDecision(request.Decision, out var decision))
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");
        return await MutationAsync(sessions.DecideTransfer(id, participantId, credential, transferId,
            new TransferDecisionRequest(request.OperationId, request.OperationSequence, request.ExpectedRevision, decision,
                request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration)));
    }

    [HttpPost("{transferId:guid}/start")]
    [EnableRateLimiting("session-participant")]
    public async Task<ActionResult<TransferMutationResponse>> Start(Guid id, Guid transferId, [FromBody] TransferOperationHttpRequest? request)
    {
        if (request is null || !TryActor(id, out var participantId, out var credential)) return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");
        return await MutationAsync(sessions.StartTransfer(id, participantId, credential, transferId,
            new TransferStartRequest(request.OperationId, request.OperationSequence, request.ExpectedRevision,
                request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration)));
    }

    [HttpPost("{transferId:guid}/progress")]
    [EnableRateLimiting("transfer-progress-participant")]
    public async Task<ActionResult<TransferMutationResponse>> Progress(Guid id, Guid transferId, [FromBody] TransferProgressHttpRequest? request)
    {
        if (request is null || !TryActor(id, out var participantId, out var credential)) return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");
        return await MutationAsync(sessions.ReportTransferProgress(id, participantId, credential, transferId,
            new TransferProgressRequest(request.OperationId, request.OperationSequence, request.ExpectedRevision, request.ReceivedBytes,
                request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration)), progress: true);
    }

    [HttpPost("{transferId:guid}/verifying")]
    [EnableRateLimiting("session-participant")]
    public async Task<ActionResult<TransferMutationResponse>> Verify(Guid id, Guid transferId, [FromBody] TransferVerificationHttpRequest? request)
    {
        if (request is null || !TryActor(id, out var participantId, out var credential)) return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");
        return await MutationAsync(sessions.BeginTransferVerification(id, participantId, credential, transferId,
            new TransferVerificationRequest(request.OperationId, request.OperationSequence, request.ExpectedRevision, request.ReceivedBytes,
                request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration)));
    }

    [HttpPost("{transferId:guid}/outcome")]
    [EnableRateLimiting("session-participant")]
    public async Task<ActionResult<TransferMutationResponse>> Outcome(Guid id, Guid transferId, [FromBody] TransferOutcomeHttpRequest? request)
    {
        if (request is null || !TryActor(id, out var participantId, out var credential) || !TryOutcome(request.Outcome, out var outcome))
            return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");
        return await MutationAsync(sessions.ReportTransferOutcome(id, participantId, credential, transferId,
            new TransferOutcomeRequest(request.OperationId, request.OperationSequence, request.ExpectedRevision, outcome,
                request.ReasonCode, request.AcknowledgementConfirmed, request.ExpectedNegotiationEpoch, request.ExpectedReadinessGeneration)));
    }

    [HttpPost("{transferId:guid}/cancel")]
    [EnableRateLimiting("session-participant")]
    public async Task<ActionResult<TransferMutationResponse>> Cancel(Guid id, Guid transferId, [FromBody] TransferOperationHttpRequest? request)
    {
        if (request is null || !TryActor(id, out var participantId, out var credential)) return ProblemResult(StatusCodes.Status400BadRequest, "invalid_transfer_request");
        return await MutationAsync(sessions.CancelTransfer(id, participantId, credential, transferId,
            new TransferCancelRequest(request.OperationId, request.OperationSequence, request.ExpectedRevision)));
    }

    private async Task<ActionResult<TransferMutationResponse>> MutationAsync(TransferOperationResult result, bool progress = false)
    {
        Response.Headers.CacheControl = "no-store";
        await PublishPendingCleanupAsync();
        if (!result.Succeeded) return TransferProblem(result.Error);
        if (result.StateChanged && result.Transfer is { } changed)
        {
            if (progress)
                await PublishSafelyAsync(() => notifications?.TransferProgressAsync(changed));
            else
                await PublishSafelyAsync(() => notifications?.TransferStateChangedAsync(changed));
        }
        var response = MutationResponse(result);
        return response is null ? ProblemResult(StatusCodes.Status404NotFound, "transfer_unavailable") : Ok(response);
    }

    private async Task PublishPendingCleanupAsync()
    {
        await PublishSafelyAsync(() => notifications?.PublishPendingSessionCleanupEventsAsync());
        await PublishSafelyAsync(() => notifications?.PublishPendingTransferCleanupEventsAsync());
    }

    private async Task PublishSafelyAsync(Func<Task?> publish)
    {
        try
        {
            if (publish() is { } task) await task;
        }
        catch (Exception exception)
        {
            // Domain mutations are already committed. Notification delivery is best effort;
            // REST reconciliation remains authoritative.
            logger?.LogWarning("Transfer notification processing failed; exception type {ExceptionType}.", exception.GetType().Name);
        }
    }

    private static TransferMutationResponse? MutationResponse(TransferOperationResult result) => result.Transfer is { } transfer
        ? new(TransferSnapshotResponse.From(transfer), result.NextAdmissionSequence, result.NextOperationSequence, result.CurrentSessionRevision, result.Replayed)
        : null;

    private ActionResult TransferProblem(TransferError error)
    {
        var (status, code) = error switch
        {
            TransferError.InvalidInput => (StatusCodes.Status400BadRequest, "invalid_transfer_request"),
            TransferError.Unauthorized => (StatusCodes.Status403Forbidden, "transfer_forbidden"),
            TransferError.NotFound => (StatusCodes.Status404NotFound, "transfer_unavailable"),
            TransferError.CapacityReached => (StatusCodes.Status503ServiceUnavailable, "transfer_capacity_unavailable"),
            TransferError.InvalidState => (StatusCodes.Status409Conflict, "invalid_transfer_state"),
            TransferError.Conflict => (StatusCodes.Status409Conflict, "transfer_conflict"),
            TransferError.Busy => (StatusCodes.Status409Conflict, "transfer_busy"),
            TransferError.StaleRevision => (StatusCodes.Status409Conflict, "stale_transfer_revision"),
            TransferError.AdmissionSequenceStale => (StatusCodes.Status409Conflict, "stale_admission_sequence"),
            TransferError.OperationIdConflict => (StatusCodes.Status409Conflict, "transfer_operation_conflict"),
            TransferError.Expired => (StatusCodes.Status409Conflict, "transfer_expired"),
            TransferError.StaleTransport => (StatusCodes.Status409Conflict, "stale_transfer_transport"),
            _ => (StatusCodes.Status400BadRequest, "transfer_operation_rejected")
        };
        return ProblemResult(status, code);
    }

    private ObjectResult ProblemResult(int status, string code)
    {
        Response.Headers.CacheControl = "no-store";
        if (status == StatusCodes.Status401Unauthorized) Response.Headers.WWWAuthenticate = "Bearer";
        var problem = new ProblemDetails { Status = status, Title = "Transfer operation cannot be completed.", Detail = "The transfer request cannot be completed.", Type = "about:blank" };
        problem.Extensions["code"] = code;
        return StatusCode(status, problem);
    }

    private bool TryActor(Guid id, out Guid participantId, out string credential)
    {
        participantId = Guid.Empty; credential = string.Empty;
        if (!Guid.TryParse(User.FindFirstValue(ClaimTypes.NameIdentifier), out participantId) ||
            !Guid.TryParse(User.FindFirstValue("session_id"), out var authenticatedSession) || authenticatedSession != id ||
            HttpContext.Items[SessionAuthenticationDefaults.CredentialItemKey] is not string token) return false;
        credential = token; return true;
    }

    private static bool TryKind(string value, out TransferKind kind) => value switch
    {
        "File" => Set(TransferKind.File, out kind), "Text" => Set(TransferKind.Text, out kind), "Link" => Set(TransferKind.Link, out kind), _ => Set(default, out kind, false)
    };
    private static bool TryDecision(string value, out TransferDecision decision) => value switch
    {
        "Accept" => Set(TransferDecision.Accept, out decision), "Reject" => Set(TransferDecision.Reject, out decision), _ => Set(default, out decision, false)
    };
    private static bool TryOutcome(string value, out TransferOutcome outcome) => value switch
    {
        "Succeeded" => Set(TransferOutcome.Succeeded, out outcome), "Failed" => Set(TransferOutcome.Failed, out outcome), _ => Set(default, out outcome, false)
    };
    private static bool Set<T>(T value, out T target, bool valid = true) { target = value; return valid; }
}
