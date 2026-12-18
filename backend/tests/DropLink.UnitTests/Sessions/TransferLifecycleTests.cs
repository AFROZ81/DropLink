using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Xunit;

namespace DropLink.UnitTests.Sessions;

public sealed class TransferLifecycleTests
{
    private static readonly DateTimeOffset Start = new(2026, 8, 1, 0, 0, 0, TimeSpan.Zero);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Either_approved_participant_can_admit_one_content_free_transfer(bool joinerSends)
    {
        var f = Connected(); var sender = joinerSends ? f.Joiner : f.Creator;
        var result = f.Manager.AdmitTransfer(sender.SessionId, sender.ParticipantId, sender.Credential,
            Admission(1, f.Status.Revision));
        Assert.True(result.Succeeded); Assert.Equal(TransferStatus.Requested, result.Transfer!.Status);
        Assert.Equal(sender.ParticipantId, result.Transfer.SenderParticipantId);
        Assert.Equal(joinerSends ? f.Creator.ParticipantId : f.Joiner.ParticipantId, result.Transfer.ReceiverParticipantId);
        Assert.Equal(1, result.Transfer.TransferRevision); Assert.Equal(f.Status.Revision + 1, result.Transfer.SessionRevision);
        Assert.DoesNotContain(f.Creator.Credential, result.Transfer.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Concurrent_admission_requests_reserve_exactly_one_slot()
    {
        var f = Connected(); using var start = new ManualResetEventSlim(false);
        var creatorTask = Task.Run(() => { start.Wait(); return f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, Admission(1, f.Status.Revision)); });
        var joinerTask = Task.Run(() => { start.Wait(); return f.Manager.AdmitTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, Admission(1, f.Status.Revision)); });
        start.Set(); var results = await Task.WhenAll(creatorTask, joinerTask);
        Assert.Single(results, result => result.Succeeded);
        Assert.Single(results, result => result.Error == TransferError.Busy);
        Assert.NotNull(f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer);
    }

    [Fact]
    public void Admission_duplicate_replays_outcome_and_conflicting_reuse_is_rejected()
    {
        var f = Connected(); var request = Admission(1, f.Status.Revision);
        var first = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, request);
        var duplicate = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, request);
        Assert.True(duplicate.Succeeded); Assert.True(duplicate.Replayed); Assert.False(duplicate.StateChanged);
        Assert.Equal(first.TransferId, duplicate.TransferId); Assert.Equal(first.Transfer!.TransferRevision, duplicate.Transfer!.TransferRevision);
        var conflict = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            request with { DeclaredBytes = 5 });
        Assert.Equal(TransferError.OperationIdConflict, conflict.Error);
    }

    [Fact]
    public void Admission_sequence_overflow_is_rejected_without_wrapping_or_mutating_cursor()
    {
        var f = Connected();
        var result = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(long.MaxValue, f.Status.Revision));
        Assert.Equal(TransferError.CapacityReached, result.Error);
        Assert.Equal(1, f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).NextAdmissionSequence);
    }

    [Fact]
    public void Stale_admission_revision_consumes_sequence_and_requires_reconciliation()
    {
        var f = Connected();
        var stale = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(1, f.Status.Revision - 1));
        Assert.Equal(TransferError.StaleRevision, stale.Error); Assert.Equal(2, stale.NextAdmissionSequence);
        var current = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
        var admitted = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(2, current.CurrentSessionRevision!.Value));
        Assert.True(admitted.Succeeded);
    }

    [Fact]
    public void Operation_replay_is_idempotent_and_conflicting_identity_reuse_is_rejected()
    {
        var f = Connected(); var admitted = AdmitFile(f, 1); var id = admitted.TransferId!.Value;
        var operationId = Guid.NewGuid(); var firstRequest = new TransferDecisionRequest(operationId, 1, admitted.Transfer!.TransferRevision, TransferDecision.Accept);
        var first = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, firstRequest);
        var replay = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, firstRequest);
        Assert.True(replay.Replayed); Assert.False(replay.StateChanged);
        Assert.Equal(first.Transfer!.TransferRevision, replay.Transfer!.TransferRevision);
        var changedPayload = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            firstRequest with { Decision = TransferDecision.Reject });
        Assert.Equal(TransferError.OperationIdConflict, changedPayload.Error);
        var reusedOldSequence = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            firstRequest with { OperationId = Guid.NewGuid() });
        Assert.Equal(TransferError.OperationIdConflict, reusedOldSequence.Error);
        var reusedIdentity = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            firstRequest with { OperationSequence = 2 });
        Assert.Equal(TransferError.OperationIdConflict, reusedIdentity.Error);
    }

    [Fact]
    public void Busy_attempt_consumes_sequence_and_old_replay_never_creates_a_new_transfer()
    {
        var f = Connected(); var firstRequest = Admission(1, f.Status.Revision);
        var first = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, firstRequest);
        var busy = f.Manager.AdmitTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, Admission(1, f.Status.Revision));
        Assert.Equal(TransferError.Busy, busy.Error); Assert.Equal(2, busy.NextAdmissionSequence);
        var rejected = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, first.TransferId!.Value,
            new(Guid.NewGuid(), 1, first.Transfer!.TransferRevision, TransferDecision.Reject));
        Assert.True(rejected.Succeeded); f.Clock.Advance(TimeSpan.FromSeconds(31));
        var current = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
        Assert.Null(current.Transfer); Assert.Equal(2, current.NextAdmissionSequence);
        var replay = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, firstRequest);
        Assert.True(replay.Replayed); Assert.Equal(first.TransferId, replay.TransferId); Assert.Null(replay.Transfer);
        var nextAdmission = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(2, current.CurrentSessionRevision!.Value));
        Assert.True(nextAdmission.Succeeded);
        Assert.Equal(TransferError.AdmissionSequenceStale,
            f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, firstRequest).Error);
        var stale = f.Manager.AdmitTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, Admission(1, 0));
        Assert.Equal(TransferError.AdmissionSequenceStale, stale.Error);
    }

    [Fact]
    public void Invalid_and_cross_session_credentials_cannot_admit_or_consume_sequence()
    {
        var f = Connected(); var invalid = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, "bad", Admission(1, f.Status.Revision));
        Assert.Equal(TransferError.Unauthorized, invalid.Error);
        var second = Connected();
        var crossSession = f.Manager.AdmitTransfer(f.Creator.SessionId, second.Creator.ParticipantId, second.Creator.Credential, Admission(1, f.Status.Revision));
        Assert.Equal(TransferError.Unauthorized, crossSession.Error);
        Assert.Equal(1, f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).NextAdmissionSequence);
    }

    [Fact]
    public void Pending_joiner_cannot_admit_and_wrong_session_or_transfer_ids_are_rejected()
    {
        var clock = new FakeClock(Start); var manager = new InMemorySessionManager(SessionOptions.Default, clock, new Codes(), new CryptographicCredentialService());
        var created = manager.Create(); var pending = manager.Join(created.PairingCode);
        Assert.Equal(TransferError.Unauthorized,
            manager.AdmitTransfer(pending.Session!.SessionId, pending.IssuedCredential!.ParticipantId, pending.IssuedCredential.Credential, Admission(1, 0)).Error);
        var f = Connected(); var admitted = AdmitFile(f, 1);
        Assert.Equal(TransferError.Unauthorized,
            f.Manager.ReadCurrentTransfer(admitted.Transfer!.SessionId, Guid.NewGuid(), f.Creator.Credential).Error);
        Assert.Equal(TransferError.NotFound,
            f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, Guid.NewGuid(), new(Guid.NewGuid(), 1, admitted.Transfer.TransferRevision)).Error);
    }

    [Fact]
    public void Metadata_enforces_size_unicode_filename_and_kind_boundaries()
    {
        Assert.True(TransferMetadata.TryCreate(TransferKind.File, TransferMetadata.MaximumFileBytes, "résumé.bin", "application/octet-stream", null, null, out var file));
        Assert.Equal("résumé.bin", file!.FileName);
        Assert.True(TransferMetadata.TryCreate(TransferKind.File, 0, "empty", null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, TransferMetadata.MaximumFileBytes + 1, "x", null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, 1, "../secret", null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, 1, "CON.txt", null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, 1, "alternate:stream", null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, 1, "bad\uD800", null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, 1, new string('x', 256), null, null, null, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.File, 1, "x", new string('a', 128), null, null, out _));
        Assert.True(TransferMetadata.TryCreate(TransferKind.Text, 30_000, null, null, 10_000, 30_000, out _));
        Assert.True(TransferMetadata.TryCreate(TransferKind.Link, 0, null, null, 0, 0, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.Text, 30_001, null, null, 10_000, 30_001, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.Text, 2, null, null, 1, 3, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.Text, 1, null, null, 2, 1, out _));
        Assert.False(TransferMetadata.TryCreate(TransferKind.Link, 4, null, null, 1, 4, out _));
    }

    [Fact]
    public void Receiver_consent_sender_start_receiver_progress_and_verification_are_enforced()
    {
        var f = Connected(); var admitted = AdmitFile(f, 4); var id = admitted.TransferId!.Value; var t = admitted.Transfer!;
        Assert.Equal(TransferError.Unauthorized, f.Manager.DecideTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, new(Guid.NewGuid(), 1, t.TransferRevision, TransferDecision.Accept)).Error);
        var accepted = Decide(f, admitted, TransferDecision.Accept); Assert.Equal(TransferStatus.Accepted, accepted.Transfer!.Status);
        Assert.Equal(TransferError.Unauthorized, f.Manager.StartTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 1, accepted.Transfer.TransferRevision)).Error);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, new(Guid.NewGuid(), 1, accepted.Transfer.TransferRevision));
        Assert.Equal(TransferStatus.Transferring, started.Transfer!.Status);
        Assert.Equal(TransferError.Unauthorized, f.Manager.ReportTransferProgress(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, new(Guid.NewGuid(), 1, started.Transfer.TransferRevision, 2)).Error);
        var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 2, started.Transfer.TransferRevision, 2));
        Assert.Equal(2, progress.Transfer!.ReceivedBytes); var revision = progress.Transfer.TransferRevision;
        f.Clock.Advance(TimeSpan.FromSeconds(4));
        var duplicateBytes = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 3, revision, 2));
        Assert.False(duplicateBytes.StateChanged); Assert.Equal(revision, duplicateBytes.Transfer!.TransferRevision);
        Assert.Equal(TransferError.InvalidInput, f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 4, revision, 1)).Error);
        Assert.Equal(TransferError.InvalidInput, f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 4, revision, 3)).Error);
        var allBytes = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 4, revision, 4));
        var verifying = f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 5, allBytes.Transfer!.TransferRevision, 4));
        Assert.Equal(TransferStatus.Verifying, verifying.Transfer!.Status);
    }

    [Fact]
    public void Duplicate_progress_does_not_reset_transfer_inactivity_deadline()
    {
        var f = Connected(); var admitted = AdmitFile(f, 10); var accepted = Decide(f, admitted, TransferDecision.Accept);
        var id = admitted.TransferId!.Value;
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id,
            new(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision));
        f.Clock.Advance(TimeSpan.FromSeconds(30));
        var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            new(Guid.NewGuid(), 2, started.Transfer!.TransferRevision, 1));
        f.Clock.Advance(TimeSpan.FromSeconds(59));
        var duplicate = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            new(Guid.NewGuid(), 3, progress.Transfer!.TransferRevision, 1));
        Assert.False(duplicate.StateChanged);
        f.Clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal("transfer_inactivity", f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!.TerminalReason);
    }

    [Fact]
    public void Zero_byte_transfer_completes_only_after_both_distinct_reports()
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var id = admitted.TransferId!.Value;
        var accepted = Decide(f, admitted, TransferDecision.Accept);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, new(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision));
        var verifying = f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, new(Guid.NewGuid(), 2, started.Transfer!.TransferRevision, 0));
        var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            new(Guid.NewGuid(), 3, verifying.Transfer!.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Verifying, receiver.Transfer!.Status); Assert.True(receiver.Transfer.ReceiverReportedSuccess); Assert.False(receiver.Transfer.SenderReportedSuccess);
        var duplicate = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            new(Guid.NewGuid(), 4, receiver.Transfer.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.False(duplicate.StateChanged); Assert.Equal(receiver.Transfer.TransferRevision, duplicate.Transfer!.TransferRevision);
        var sender = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id,
            new(Guid.NewGuid(), 2, receiver.Transfer.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Completed, sender.Transfer!.Status);
    }

    [Fact]
    public void Success_reports_may_arrive_in_either_order_and_failure_cannot_be_overwritten()
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var t = ToVerifying(f, admitted);
        var sender = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, t.TransferId!.Value,
            new(Guid.NewGuid(), 2, t.Transfer!.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Verifying, sender.Transfer!.Status);
        var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, t.TransferId.Value,
            new(Guid.NewGuid(), 3, sender.Transfer.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Completed, receiver.Transfer!.Status);
        var f2 = Connected(); var second = AdmitFile(f2, 0);
        var failed = f2.Manager.ReportTransferOutcome(f2.Joiner.SessionId, f2.Joiner.ParticipantId, f2.Joiner.Credential, second.TransferId!.Value,
            new(Guid.NewGuid(), 1, second.Transfer!.TransferRevision, TransferOutcome.Failed, "assembly_failed"));
        Assert.Equal(TransferStatus.Failed, failed.Transfer!.Status);
        Assert.Equal(TransferError.InvalidState, f2.Manager.CancelTransfer(f2.Creator.SessionId, f2.Creator.ParticipantId, f2.Creator.Credential, second.TransferId.Value, new(Guid.NewGuid(), 1, failed.Transfer.TransferRevision)).Error);
    }

    [Fact]
    public void Parent_session_close_atomically_fails_transfer_and_queues_exact_cleanup_event()
    {
        var f = Connected(); var admitted = AdmitFile(f, 1);
        var closed = f.Manager.Close(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
        Assert.Equal(SessionStatus.Closed, closed.Session!.Status);
        var events = f.Manager.CleanupExpiredTransfersWithEvents();
        var transferEvent = Assert.Single(events); Assert.Equal(admitted.TransferId, transferEvent.TransferId);
        Assert.Equal(TransferStatus.Failed, transferEvent.Transfer.Status); Assert.Equal("session_terminated", transferEvent.ReasonCode);
    }

    [Fact]
    public void Recent_terminal_snapshot_is_retained_during_a_new_transfer_and_expires_at_30_seconds()
    {
        var f = Connected(); var first = AdmitFile(f, 1);
        var rejected = Decide(f, first, TransferDecision.Reject);
        var second = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(2, rejected.Transfer!.SessionRevision));
        Assert.True(second.Succeeded);
        Assert.Equal(TransferStatus.Rejected,
            f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, first.TransferId!.Value).Transfer!.Status);
        Assert.Equal(second.TransferId, f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).TransferId);
        f.Clock.Advance(TimeSpan.FromSeconds(30));
        Assert.Equal(TransferError.NotFound,
            f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, first.TransferId.Value).Error);
        Assert.NotNull(f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer);
    }

    [Fact]
    public void Transfer_timeout_event_overflow_is_bounded_and_explicitly_requires_reconciliation()
    {
        var f = Connected(); var sequence = 1L; var revision = f.Status.Revision;
        for (var index = 0; index < 3; index++)
        {
            Assert.True(f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                Admission(sequence, revision)).Succeeded);
            f.Clock.Advance(TimeSpan.FromSeconds(60));
            var result = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
            Assert.Equal(TransferStatus.Rejected, result.Transfer!.Status);
            sequence = result.NextAdmissionSequence!.Value;
            revision = result.CurrentSessionRevision!.Value;
        }
        var queued = Assert.Single(f.Manager.CleanupExpiredTransfersWithEvents());
        Assert.True(queued.ReconciliationRequired); Assert.Equal(2, queued.CoalescedTransitionCount);
        Assert.Equal(TransferStatus.Rejected, queued.Transfer.Status);
    }

    [Fact]
    public void Consent_expiry_is_rejected_at_exact_boundary_and_emits_transfer_event()
    {
        var f = Connected(); var admitted = AdmitFile(f, 1); f.Clock.Advance(TimeSpan.FromSeconds(60));
        var result = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
        Assert.Equal(TransferStatus.Rejected, result.Transfer!.Status);
        var transition = Assert.Single(f.Manager.CleanupExpiredTransfersWithEvents());
        Assert.Equal("consent_expired", transition.ReasonCode); Assert.Equal(admitted.TransferId, transition.TransferId);
    }

    [Fact]
    public void Active_transfer_suspends_idle_expiry_but_absolute_session_deadline_wins()
    {
        var f = Connected(TransferOptions.Default with { AbsoluteSessionLifetime = TimeSpan.FromMinutes(20) });
        var admitted = AdmitFile(f, 100); var accepted = Decide(f, admitted, TransferDecision.Accept);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            admitted.TransferId!.Value, new(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision));
        var progressRevision = started.Transfer!.TransferRevision;
        for (var index = 1; index <= 20; index++)
        {
            f.Clock.Advance(TimeSpan.FromSeconds(59));
            var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                admitted.TransferId.Value, new(Guid.NewGuid(), index + 1, progressRevision, index));
            Assert.True(progress.Succeeded); progressRevision = progress.Transfer!.TransferRevision;
        }
        Assert.Equal(SessionStatus.Connected, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!.Status);
        f.Clock.Advance(TimeSpan.FromSeconds(20));
        Assert.Equal(SessionError.NotFound, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Error);
        var transition = Assert.Single(f.Manager.CleanupExpiredTransfersWithEvents());
        Assert.Equal(TransferStatus.Failed, transition.Transfer.Status); Assert.Equal("absolute_session_expired", transition.ReasonCode);
    }

    [Theory]
    [InlineData("inactivity")]
    [InlineData("maximum")]
    public void Accepted_transfer_deadlines_fail_at_boundary(string deadline)
    {
        var f = Connected(); var admitted = AdmitFile(f, deadline == "maximum" ? 40 : 1); var accepted = Decide(f, admitted, TransferDecision.Accept);
        if (deadline == "inactivity") f.Clock.Advance(TimeSpan.FromSeconds(60));
        else
        {
            var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                admitted.TransferId!.Value, new(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision));
            var revision = started.Transfer!.TransferRevision;
            for (var index = 1; index <= 30; index++)
            {
                f.Clock.Advance(TimeSpan.FromSeconds(59));
                var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                    admitted.TransferId.Value, new(Guid.NewGuid(), index + 1, revision, index));
                Assert.True(progress.Succeeded); revision = progress.Transfer!.TransferRevision;
            }
            f.Clock.Advance(TimeSpan.FromSeconds(30));
        }
        var result = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
        Assert.True(result.Transfer is not null, $"Expected retained transfer, received {result.Error}.");
        Assert.Equal(TransferStatus.Failed, result.Transfer!.Status);
        Assert.Equal(deadline == "inactivity" ? "transfer_inactivity" : "maximum_transfer_duration", result.Transfer.TerminalReason);
    }

    [Theory]
    [InlineData("verification")]
    [InlineData("acknowledgement")]
    [InlineData("reconciliation")]
    public void Verification_and_outcome_deadlines_are_enforced(string deadline)
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var verifying = ToVerifying(f, admitted);
        if (deadline != "verification")
        {
            if (deadline == "reconciliation")
            {
                var sender = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId!.Value,
                    new(Guid.NewGuid(), 2, verifying.Transfer!.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
                f.Clock.Advance(TimeSpan.FromSeconds(30));
                Assert.Equal(TransferStatus.Failed, f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!.Status);
                Assert.True(sender.Succeeded);
            }
            else
            {
                var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, admitted.TransferId!.Value,
                    new(Guid.NewGuid(), 3, verifying.Transfer!.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
                f.Clock.Advance(TimeSpan.FromSeconds(15));
                Assert.Equal(TransferStatus.Failed, f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!.Status);
                Assert.True(receiver.Succeeded);
            }
        }
        else
        {
            f.Clock.Advance(TimeSpan.FromSeconds(30));
            Assert.Equal("verification_timeout", f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!.TerminalReason);
        }
    }

    [Fact]
    public async Task Concurrent_cancel_and_completion_have_one_terminal_winner()
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var verifying = ToVerifying(f, admitted);
        var receiverReported = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            admitted.TransferId!.Value, new(Guid.NewGuid(), 3, verifying.Transfer!.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        using var start = new ManualResetEventSlim(false);
        var cancel = Task.Run(() => { start.Wait(); return f.Manager.CancelTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value, new(Guid.NewGuid(), 2, receiverReported.Transfer!.TransferRevision)); });
        var complete = Task.Run(() => { start.Wait(); return f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value, new(Guid.NewGuid(), 2, receiverReported.Transfer!.TransferRevision, TransferOutcome.Succeeded, AcknowledgementConfirmed: true)); });
        start.Set(); var outcomes = await Task.WhenAll(cancel, complete);
        Assert.Single(outcomes, result => result.StateChanged);
        var final = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!;
        Assert.Contains(final.Status, new[] { TransferStatus.Cancelled, TransferStatus.Completed });
    }

    private static TransferOperationResult ToVerifying(Fixture f, TransferOperationResult admitted)
    {
        var accepted = Decide(f, admitted, TransferDecision.Accept);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId!.Value, new(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision));
        return f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, admitted.TransferId.Value, new(Guid.NewGuid(), 2, started.Transfer!.TransferRevision, 0));
    }

    private static TransferOperationResult Decide(Fixture f, TransferOperationResult admitted, TransferDecision decision) =>
        f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, admitted.TransferId!.Value,
            new(Guid.NewGuid(), 1, admitted.Transfer!.TransferRevision, decision));

    private static TransferOperationResult AdmitFile(Fixture f, long bytes) => f.Manager.AdmitTransfer(f.Creator.SessionId,
        f.Creator.ParticipantId, f.Creator.Credential, Admission(1, f.Status.Revision) with { DeclaredBytes = bytes });

    private static CreateTransferRequest Admission(long sequence, long revision) =>
        new(Guid.NewGuid(), sequence, revision, TransferKind.File, 1, "sample.bin", "application/octet-stream");

    private static Fixture Connected(TransferOptions? transferOptions = null)
    {
        var clock = new FakeClock(Start); var manager = new InMemorySessionManager(SessionOptions.Default, clock, new Codes(), new CryptographicCredentialService(), transferOptions);
        var created = manager.Create(); var joined = manager.Join(created.PairingCode); var creator = created.IssuedCredential!; var joiner = joined.IssuedCredential!;
        _ = manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true);
        _ = manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential);
        var connected = manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential);
        return new(manager, clock, creator, joiner, connected.Session!);
    }

    private sealed record Fixture(InMemorySessionManager Manager, FakeClock Clock, IssuedParticipantCredential Creator,
        IssuedParticipantCredential Joiner, SessionSnapshot Status);
    private sealed class FakeClock(DateTimeOffset now) : TimeProvider
    { private DateTimeOffset _now = now; public override DateTimeOffset GetUtcNow() => _now; public void Advance(TimeSpan span) => _now += span; }
    private sealed class Codes : IPairingCodeGenerator { public string Generate() => "731204"; }
}
