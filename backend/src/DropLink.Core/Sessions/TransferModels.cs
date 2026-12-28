using System.Text;

namespace DropLink.Core.Sessions;

public enum TransferKind { File, Text, Link }
public enum TransferStatus { Requested, Accepted, Transferring, Verifying, Completed, Rejected, Cancelled, Failed }
public enum TransferDecision { Accept, Reject }
public enum TransferOutcome { Succeeded, Failed }
public enum TransferError
{
    None, InvalidInput, NotFound, Unauthorized, InvalidState, Conflict, Busy, StaleRevision,
    AdmissionSequenceStale, OperationIdConflict, Expired, CapacityReached, StaleTransport
}

/// <summary>Content-free metadata. File names are normalized before this value enters session state.</summary>
public sealed record TransferMetadata(TransferKind Kind, long DeclaredBytes, string? FileName = null, string? MimeHint = null,
    int? Utf16CodeUnits = null, int? Utf8PayloadBytes = null)
{
    public const long MaximumFileBytes = 104_857_600;
    public const int MaximumTextCodeUnits = 10_000;
    public const int MaximumTextBytes = 30_000;
    public const int MaximumFileNameUtf8Bytes = 255;
    public const int MaximumMimeHintCharacters = 127;

    public static bool TryCreate(TransferKind kind, long declaredBytes, string? fileName, string? mimeHint,
        int? utf16CodeUnits, int? utf8PayloadBytes, out TransferMetadata? metadata)
    {
        metadata = null;
        if (declaredBytes < 0) return false;
        switch (kind)
        {
            case TransferKind.File:
                if (declaredBytes > MaximumFileBytes || utf16CodeUnits is not null || utf8PayloadBytes is not null ||
                    !TryNormalizeFileName(fileName, out var safeName) || !ValidMime(mimeHint)) return false;
                metadata = new(kind, declaredBytes, safeName, mimeHint);
                return true;
            case TransferKind.Text:
            case TransferKind.Link:
                if (fileName is not null || mimeHint is not null || utf16CodeUnits is not { } chars ||
                    utf8PayloadBytes is not { } bytes || chars is < 0 or > MaximumTextCodeUnits ||
                    bytes is < 0 or > MaximumTextBytes || declaredBytes != bytes || bytes < chars || bytes > chars * 3) return false;
                metadata = new(kind, declaredBytes, Utf16CodeUnits: chars, Utf8PayloadBytes: bytes);
                return true;
            default: return false;
        }
    }

    private static bool TryNormalizeFileName(string? input, out string safeName)
    {
        safeName = string.Empty;
        if (string.IsNullOrWhiteSpace(input) || input.Any(char.IsControl) || input.IndexOf('\0') >= 0 ||
            input.Contains('/') || input.Contains('\\') || input.Contains(':') || input is "." or ".." ||
            input.EndsWith(' ') || input.EndsWith('.') || HasInvalidUnicode(input)) return false;
        var normalized = input.Normalize(NormalizationForm.FormC);
        if (normalized is "." or ".." || IsReservedFileName(normalized) ||
            Encoding.UTF8.GetByteCount(normalized) > MaximumFileNameUtf8Bytes) return false;
        safeName = normalized;
        return true;
    }

    private static bool IsReservedFileName(string name)
    {
        var stem = name.Split('.', 2)[0];
        return stem.Equals("CON", StringComparison.OrdinalIgnoreCase) ||
            stem.Equals("PRN", StringComparison.OrdinalIgnoreCase) ||
            stem.Equals("AUX", StringComparison.OrdinalIgnoreCase) ||
            stem.Equals("NUL", StringComparison.OrdinalIgnoreCase) ||
            (stem.Length == 4 && (stem.StartsWith("COM", StringComparison.OrdinalIgnoreCase) ||
                stem.StartsWith("LPT", StringComparison.OrdinalIgnoreCase)) && stem[3] is >= '1' and <= '9');
    }

    private static bool HasInvalidUnicode(string value)
    {
        try { _ = new UTF8Encoding(false, true).GetByteCount(value); return false; }
        catch (EncoderFallbackException) { return true; }
    }

    private static bool ValidMime(string? value) => value is null ||
        (value.Length is > 0 and <= MaximumMimeHintCharacters && value.All(c => c is >= ' ' and <= '~'));
}

public sealed record TransferSnapshot(Guid SessionId, Guid TransferId, Guid SenderParticipantId, Guid ReceiverParticipantId,
    TransferMetadata Metadata, TransferStatus Status, DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt,
    DateTimeOffset ConsentDeadline, DateTimeOffset? AcceptedAt, DateTimeOffset? VerificationDeadline,
    DateTimeOffset? AcknowledgementDeadline, DateTimeOffset? ReconciliationDeadline,
    long ReceivedBytes, long TransferRevision, long SessionRevision, string? TerminalReason,
    bool ReceiverReportedSuccess, bool SenderReportedSuccess, long NegotiationEpoch = 0, long ReadinessGeneration = 0);

public sealed record TransferOperationResult(TransferError Error, TransferSnapshot? Transfer = null,
    long? NextAdmissionSequence = null, bool StateChanged = false, bool Replayed = false, Guid? TransferId = null,
    long? CurrentSessionRevision = null, long? NextOperationSequence = null)
{
    public bool Succeeded => Error == TransferError.None;
    public static TransferOperationResult Fail(TransferError error, long? nextSequence = null) => new(error, NextAdmissionSequence: nextSequence);
}

public sealed record CreateTransferRequest(Guid OperationId, long AdmissionSequence, long ExpectedSessionRevision,
    TransferKind Kind, long DeclaredBytes, string? FileName = null, string? MimeHint = null,
    int? Utf16CodeUnits = null, int? Utf8PayloadBytes = null);
public sealed record TransferDecisionRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, TransferDecision Decision,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferStartRequest(Guid OperationId, long OperationSequence, long ExpectedRevision,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferProgressRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, long ReceivedBytes,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferVerificationRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, long ReceivedBytes,
    long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferOutcomeRequest(Guid OperationId, long OperationSequence, long ExpectedRevision, TransferOutcome Outcome, string? ReasonCode = null,
    bool AcknowledgementConfirmed = false, long? ExpectedNegotiationEpoch = null, long? ExpectedReadinessGeneration = null);
public sealed record TransferCancelRequest(Guid OperationId, long OperationSequence, long ExpectedRevision);
public sealed record TransferCleanupEvent(Guid SessionId, Guid TransferId, TransferSnapshot Transfer,
    string ReasonCode, bool ReconciliationRequired = false, int CoalescedTransitionCount = 0);

public sealed record TransferOptions(TimeSpan ConsentLifetime, TimeSpan InactivityLifetime, TimeSpan VerificationLifetime,
    TimeSpan AcknowledgementLifetime, TimeSpan ReconciliationLifetime, TimeSpan MaximumTransferLifetime,
    TimeSpan AbsoluteSessionLifetime, TimeSpan TerminalRetention)
{
    public static TransferOptions Default { get; } = new(TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(60),
        TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(15), TimeSpan.FromSeconds(30),
        TimeSpan.FromMinutes(30), TimeSpan.FromHours(2), TimeSpan.FromSeconds(30));

    public void Validate()
    {
        if (ConsentLifetime <= TimeSpan.Zero || ConsentLifetime > TimeSpan.FromMinutes(10) ||
            InactivityLifetime <= TimeSpan.Zero || InactivityLifetime > TimeSpan.FromMinutes(15) ||
            VerificationLifetime <= TimeSpan.Zero || VerificationLifetime > TimeSpan.FromMinutes(5) ||
            AcknowledgementLifetime <= TimeSpan.Zero || AcknowledgementLifetime > TimeSpan.FromMinutes(1) ||
            ReconciliationLifetime <= TimeSpan.Zero || ReconciliationLifetime > TimeSpan.FromMinutes(5) ||
            MaximumTransferLifetime <= TimeSpan.Zero || MaximumTransferLifetime > TimeSpan.FromHours(2) ||
            AbsoluteSessionLifetime <= TimeSpan.Zero || AbsoluteSessionLifetime > TimeSpan.FromDays(1) ||
            TerminalRetention <= TimeSpan.Zero || TerminalRetention > TimeSpan.FromSeconds(30))
            throw new ArgumentOutOfRangeException(nameof(TransferOptions), "Transfer deadlines must be positive and bounded; terminal retention may not exceed 30 seconds.");
    }
}
