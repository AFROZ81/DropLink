using DropLink.Core.Sessions;

namespace DropLink.Api.Sessions;

public sealed record CreateTransferHttpRequest(Guid OperationId, long AdmissionSequence, long ExpectedSessionRevision,
    string Kind, long DeclaredBytes, string? FileName = null, string? MimeHint = null,
    int? Utf16CodeUnits = null, int? Utf8PayloadBytes = null);
public sealed record TransferDecisionHttpRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, string Decision,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferOperationHttpRequest(Guid OperationId, long OperationSequence, long ExpectedRevision,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferProgressHttpRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, long ReceivedBytes,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferVerificationHttpRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, long ReceivedBytes,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferOutcomeHttpRequest(Guid OperationId, long OperationSequence, long ExpectedRevision,
    string Outcome, string? ReasonCode = null, bool AcknowledgementConfirmed = false,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);

public sealed record TransferSnapshotResponse(Guid SessionId, Guid TransferId, Guid SenderParticipantId, Guid ReceiverParticipantId,
    TransferMetadata Metadata, string Status, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt,
    DateTimeOffset ConsentDeadline, DateTimeOffset? AcceptedAt, DateTimeOffset? VerificationDeadline,
    DateTimeOffset? AcknowledgementDeadline, DateTimeOffset? ReconciliationDeadline,
    long ReceivedBytes, long TransferRevision, long SessionRevision, string? TerminalReason,
    bool ReceiverReportedSuccess, bool SenderReportedSuccess, long NegotiationEpoch, long ReadinessGeneration)
{
    internal static TransferSnapshotResponse From(TransferSnapshot value) => new(value.SessionId, value.TransferId,
        value.SenderParticipantId, value.ReceiverParticipantId, value.Metadata, value.Status.ToString(), value.CreatedAt,
        value.UpdatedAt, value.ConsentDeadline, value.AcceptedAt, value.VerificationDeadline,
        value.AcknowledgementDeadline, value.ReconciliationDeadline, value.ReceivedBytes, value.TransferRevision,
        value.SessionRevision, value.TerminalReason, value.ReceiverReportedSuccess, value.SenderReportedSuccess,
        value.NegotiationEpoch, value.ReadinessGeneration);
}

public sealed record TransferReconciliationResponse(TransferSnapshotResponse? Transfer, long? NextAdmissionSequence,
    long? NextOperationSequence, long? SessionRevision);
public sealed record TransferMutationResponse(TransferSnapshotResponse Transfer, long? NextAdmissionSequence,
    long? NextOperationSequence, long? SessionRevision, bool Replayed);
