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
        var operationId = Guid.NewGuid(); var firstRequest = new TransferDecisionRequest(operationId, 1, admitted.Transfer!.TransferRevision, TransferDecision.Accept,
            admitted.Transfer.NegotiationEpoch, admitted.Transfer.ReadinessGeneration);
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
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, BoundStart(1, accepted.Transfer));
        Assert.Equal(TransferStatus.Transferring, started.Transfer!.Status);
        Assert.Equal(TransferError.Unauthorized, f.Manager.ReportTransferProgress(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, new(Guid.NewGuid(), 1, started.Transfer.TransferRevision, 2)).Error);
        var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundProgress(2, started.Transfer, 2));
        Assert.Equal(2, progress.Transfer!.ReceivedBytes); var revision = progress.Transfer.TransferRevision;
        f.Clock.Advance(TimeSpan.FromSeconds(4));
        var duplicateBytes = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundProgress(3, progress.Transfer!, 2, revision));
        Assert.False(duplicateBytes.StateChanged); Assert.Equal(revision, duplicateBytes.Transfer!.TransferRevision);
        Assert.Equal(TransferError.InvalidInput, f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundProgress(4, progress.Transfer!, 1, revision)).Error);
        Assert.Equal(TransferError.InvalidInput, f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundVerification(4, progress.Transfer!, 3)).Error);
        var allBytes = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundProgress(4, progress.Transfer!, 4, revision));
        var verifying = f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundVerification(5, allBytes.Transfer!, 4));
        Assert.Equal(TransferStatus.Verifying, verifying.Transfer!.Status);
    }

    [Fact]
    public void Duplicate_progress_does_not_reset_transfer_inactivity_deadline()
    {
        var f = Connected(); var admitted = AdmitFile(f, 10); var accepted = Decide(f, admitted, TransferDecision.Accept);
        var id = admitted.TransferId!.Value;
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id,
            BoundStart(1, accepted.Transfer!));
        f.Clock.Advance(TimeSpan.FromSeconds(30));
        var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            BoundProgress(2, started.Transfer!, 1));
        f.Clock.Advance(TimeSpan.FromSeconds(59));
        var duplicate = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            BoundProgress(3, progress.Transfer!, 1));
        Assert.False(duplicate.StateChanged);
        f.Clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal("transfer_inactivity", f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!.TerminalReason);
    }

    [Fact]
    public void Zero_byte_transfer_completes_only_after_both_distinct_reports()
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var id = admitted.TransferId!.Value;
        var accepted = Decide(f, admitted, TransferDecision.Accept);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id, BoundStart(1, accepted.Transfer!));
        var verifying = f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id, BoundVerification(2, started.Transfer!, 0));
        var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            BoundOutcome(3, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Verifying, receiver.Transfer!.Status); Assert.True(receiver.Transfer.ReceiverReportedSuccess); Assert.False(receiver.Transfer.SenderReportedSuccess);
        var duplicate = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, id,
            BoundOutcome(4, receiver.Transfer, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.False(duplicate.StateChanged); Assert.Equal(receiver.Transfer.TransferRevision, duplicate.Transfer!.TransferRevision);
        var sender = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, id,
            BoundOutcome(2, receiver.Transfer, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Completed, sender.Transfer!.Status);
    }

    [Fact]
    public void Success_reports_may_arrive_in_either_order_and_failure_cannot_be_overwritten()
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var t = ToVerifying(f, admitted);
        var sender = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, t.TransferId!.Value,
            BoundOutcome(2, t.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Verifying, sender.Transfer!.Status);
        var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, t.TransferId.Value,
            BoundOutcome(3, sender.Transfer, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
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
            admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!));
        var progressRevision = started.Transfer!.TransferRevision;
        for (var index = 1; index <= 20; index++)
        {
            f.Clock.Advance(TimeSpan.FromSeconds(59));
            var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                admitted.TransferId.Value, BoundProgress(index + 1, started.Transfer!, index, progressRevision));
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
                admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!));
            var revision = started.Transfer!.TransferRevision;
            for (var index = 1; index <= 30; index++)
            {
                f.Clock.Advance(TimeSpan.FromSeconds(59));
                var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                    admitted.TransferId.Value, BoundProgress(index + 1, started.Transfer!, index, revision));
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
                    BoundOutcome(2, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
                f.Clock.Advance(TimeSpan.FromSeconds(30));
                Assert.Equal(TransferStatus.Failed, f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!.Status);
                Assert.True(sender.Succeeded);
            }
            else
            {
                var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, admitted.TransferId!.Value,
                    BoundOutcome(3, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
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
            admitted.TransferId!.Value, BoundOutcome(3, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        using var start = new ManualResetEventSlim(false);
        var cancel = Task.Run(() => { start.Wait(); return f.Manager.CancelTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value, new(Guid.NewGuid(), 2, receiverReported.Transfer!.TransferRevision)); });
        var complete = Task.Run(() => { start.Wait(); return f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value, BoundOutcome(2, receiverReported.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true)); });
        start.Set(); var outcomes = await Task.WhenAll(cancel, complete);
        Assert.Single(outcomes, result => result.StateChanged);
        var final = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Transfer!;
        Assert.Contains(final.Status, new[] { TransferStatus.Cancelled, TransferStatus.Completed });
    }

    [Fact]
    public void Admission_requires_ready_transport_and_current_transport_binding()
    {
        var unavailable = Connected();
        var beforeLoss = unavailable.Manager.ReadStatus(unavailable.Creator.SessionId, unavailable.Creator.ParticipantId, unavailable.Creator.Credential).Session!;
        LoseTransport(unavailable);
        var rejectedUnavailable = unavailable.Manager.AdmitTransfer(unavailable.Creator.SessionId, unavailable.Creator.ParticipantId,
            unavailable.Creator.Credential, Admission(1, beforeLoss.Revision));
        Assert.Equal(TransferError.StaleTransport, rejectedUnavailable.Error);

        var negotiating = Connected();
        var recovery = LoseTransport(negotiating);
        negotiating.Clock.Advance(TimeSpan.FromSeconds(30));
        var state = negotiating.Manager.ReadStatus(negotiating.Creator.SessionId, negotiating.Creator.ParticipantId, negotiating.Creator.Credential).Session!;
        var epoch = long.Parse(state.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(state.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        Assert.True(negotiating.Manager.RequestReplacementNegotiation(negotiating.Creator.SessionId, negotiating.Creator.ParticipantId,
            negotiating.Creator.Credential, recovery.CycleId, epoch, generation).Succeeded);
        var replacement = negotiating.Manager.ReadStatus(negotiating.Creator.SessionId, negotiating.Creator.ParticipantId, negotiating.Creator.Credential).Session!;
        Assert.Equal(SessionTransportStatus.Negotiating, replacement.Transport!.Status);
        Assert.Equal(TransferError.StaleTransport, negotiating.Manager.AdmitTransfer(negotiating.Creator.SessionId,
            negotiating.Creator.ParticipantId, negotiating.Creator.Credential, Admission(1, replacement.Revision)).Error);
    }

    [Fact]
    public void Requested_transfer_preserves_consent_deadline_and_requires_fresh_explicit_acceptance()
    {
        var f = Connected(); var admitted = AdmitFile(f, 1); var original = admitted.Transfer!;
        var lastActivity = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!.LastActivityAt;
        var recovery = LoseTransport(f);
        var interrupted = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId!.Value).Transfer!;
        Assert.Equal(TransferStatus.Requested, interrupted.Status);
        Assert.Equal(original.ConsentDeadline, interrupted.ConsentDeadline);
        Assert.Equal(lastActivity, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!.LastActivityAt);
        Assert.Equal(TransferError.StaleTransport, Decide(f, new(TransferError.None, interrupted, TransferId: interrupted.TransferId), TransferDecision.Accept).Error);

        RestorePassiveTransport(f, recovery.CycleId);
        var ready = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var currentEpoch = long.Parse(ready.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var currentGeneration = long.Parse(ready.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        var staleDecision = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, interrupted.TransferId,
            new(Guid.NewGuid(), 1, interrupted.TransferRevision, TransferDecision.Accept, interrupted.NegotiationEpoch, interrupted.ReadinessGeneration));
        Assert.Equal(TransferError.StaleTransport, staleDecision.Error);
        var accepted = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, interrupted.TransferId,
            new(Guid.NewGuid(), 1, interrupted.TransferRevision, TransferDecision.Accept, currentEpoch, currentGeneration));
        Assert.True(accepted.Succeeded);
        Assert.Equal(TransferStatus.Accepted, accepted.Transfer!.Status);
        Assert.Equal(currentEpoch, accepted.Transfer.NegotiationEpoch);
        Assert.Equal(currentGeneration, accepted.Transfer.ReadinessGeneration);
        Assert.Equal(original.ConsentDeadline, accepted.Transfer.ConsentDeadline);
        Assert.Equal(lastActivity, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!.LastActivityAt);

        var rejectFixture = Connected(); var pending = AdmitFile(rejectFixture, 1);
        _ = LoseTransport(rejectFixture);
        var rejected = Decide(rejectFixture, pending, TransferDecision.Reject);
        Assert.Equal(TransferStatus.Rejected, rejected.Transfer!.Status);
        var cancelFixture = Connected(); var cancelPending = AdmitFile(cancelFixture, 1);
        _ = LoseTransport(cancelFixture);
        var cancelled = cancelFixture.Manager.CancelTransfer(cancelFixture.Creator.SessionId, cancelFixture.Creator.ParticipantId,
            cancelFixture.Creator.Credential, cancelPending.TransferId!.Value,
            new(Guid.NewGuid(), 1, cancelPending.Transfer!.TransferRevision));
        Assert.Equal(TransferStatus.Cancelled, cancelled.Transfer!.Status);
    }

    [Theory]
    [InlineData("accepted")]
    [InlineData("transferring")]
    public void Accepted_or_transferring_transfer_is_terminalized_on_transport_loss_without_activity_refresh(string state)
    {
        var f = Connected(); var admitted = AdmitFile(f, 1);
        var accepted = Decide(f, admitted, TransferDecision.Accept);
        if (state == "transferring")
            Assert.True(f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!)).Succeeded);
        var lastActivity = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!.LastActivityAt;
        _ = LoseTransport(f);
        var transfer = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId!.Value).Transfer!;
        Assert.Equal(TransferStatus.Failed, transfer.Status);
        Assert.Equal("transport_interrupted", transfer.TerminalReason);
        Assert.Equal(lastActivity, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!.LastActivityAt);
        Assert.Equal("transport_interrupted", Assert.Single(f.Manager.CleanupExpiredTransfersWithEvents()).ReasonCode);
        Assert.Equal(TransferError.InvalidState, f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            transfer.TransferId, BoundStart(state == "transferring" ? 2 : 1, transfer)).Error);
    }

    [Fact]
    public void Verifying_interruption_fails_without_success_evidence_but_allows_bounded_second_report_after_first_success()
    {
        var interrupted = Connected(); var admitted = AdmitFile(interrupted, 0); var verifying = ToVerifying(interrupted, admitted);
        _ = LoseTransport(interrupted);
        var failed = interrupted.Manager.ReadTransfer(interrupted.Creator.SessionId, interrupted.Creator.ParticipantId,
            interrupted.Creator.Credential, admitted.TransferId!.Value).Transfer!;
        Assert.Equal(TransferStatus.Failed, failed.Status);
        Assert.Equal("transport_interrupted", failed.TerminalReason);

        var reconciling = Connected(); var second = AdmitFile(reconciling, 0); var secondVerifying = ToVerifying(reconciling, second);
        var receiver = reconciling.Manager.ReportTransferOutcome(reconciling.Joiner.SessionId, reconciling.Joiner.ParticipantId,
            reconciling.Joiner.Credential, second.TransferId!.Value,
            BoundOutcome(3, secondVerifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        var cycle = LoseTransport(reconciling);
        var retained = reconciling.Manager.ReadTransfer(reconciling.Creator.SessionId, reconciling.Creator.ParticipantId,
            reconciling.Creator.Credential, second.TransferId!.Value).Transfer!;
        Assert.Equal(TransferStatus.Verifying, retained.Status);
        Assert.True(retained.ReceiverReportedSuccess);
        var sender = reconciling.Manager.ReportTransferOutcome(reconciling.Creator.SessionId, reconciling.Creator.ParticipantId,
            reconciling.Creator.Credential, second.TransferId.Value,
            BoundOutcome(2, retained, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.True(sender.Succeeded);
        Assert.Equal(TransferStatus.Completed, sender.Transfer!.Status);
        Assert.Equal(cycle.CycleId.ToString(), reconciling.Manager.ReadStatus(reconciling.Creator.SessionId,
            reconciling.Creator.ParticipantId, reconciling.Creator.Credential).Session!.Recovery!.CycleId);
        Assert.True(receiver.Succeeded);
    }

    [Fact]
    public void SignalR_only_recovery_preserves_ready_transport_and_active_transfer_progression()
    {
        var f = Connected(); var admitted = AdmitFile(f, 2); var accepted = Decide(f, admitted, TransferDecision.Accept);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!));
        var status = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var cycle = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            status.Revision, RecoveryPurpose.SignalROnly);
        Assert.True(cycle.Succeeded);
        var after = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        Assert.Equal(status.Transport, after.Transport);
        var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            admitted.TransferId.Value, BoundProgress(2, started.Transfer!, 1));
        Assert.True(progress.Succeeded);
        Assert.Equal(TransferStatus.Transferring, progress.Transfer!.Status);
    }

    [Fact]
    public async Task Concurrent_acceptance_and_transport_loss_never_leave_accepted_transfer_on_unready_transport()
    {
        var f = Connected(); var admitted = AdmitFile(f, 1);
        var status = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var startedRecovery = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            status.Revision, RecoveryPurpose.Transport);
        var recoverySession = startedRecovery.Session!;
        var cycle = recoverySession.Recovery!;
        var epoch = long.Parse(status.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(status.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        using var start = new ManualResetEventSlim(false);
        var accept = Task.Run(() => { start.Wait(); return f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId,
            f.Joiner.Credential, admitted.TransferId!.Value, new(Guid.NewGuid(), 1, admitted.Transfer!.TransferRevision,
                TransferDecision.Accept, epoch, generation)); });
        var loss = Task.Run(() => { start.Wait(); return f.Manager.ReportRecoveryTransportLoss(f.Creator.SessionId,
            f.Creator.ParticipantId, f.Creator.Credential, Guid.Parse(cycle.CycleId), epoch, generation); });
        start.Set();
        await Task.WhenAll((Task)accept, loss);
        var lossResult = await loss;
        _ = await accept;
        Assert.True(lossResult.Succeeded);
        var transfer = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId!.Value).Transfer!;
        Assert.Contains(transfer.Status, new[] { TransferStatus.Requested, TransferStatus.Failed });
        Assert.NotEqual(TransferStatus.Accepted, transfer.Status);
    }

    [Fact]
    public async Task Concurrent_transfer_start_and_transport_loss_never_leaves_content_progression_authorized()
    {
        var f = Connected(); var admitted = AdmitFile(f, 1); var accepted = Decide(f, admitted, TransferDecision.Accept);
        var status = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var recovery = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            status.Revision, RecoveryPurpose.Transport).Session!;
        var cycleId = Guid.Parse(recovery.Recovery!.CycleId);
        var epoch = long.Parse(status.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(status.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        using var start = new ManualResetEventSlim(false);
        var started = Task.Run(() => { start.Wait(); return f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId,
            f.Creator.Credential, admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!)); });
        var loss = Task.Run(() => { start.Wait(); return f.Manager.ReportRecoveryTransportLoss(f.Creator.SessionId,
            f.Creator.ParticipantId, f.Creator.Credential, cycleId, epoch, generation); });
        start.Set();
        await Task.WhenAll((Task)started, loss);
        var lossResult = await loss;
        _ = await started;
        Assert.True(lossResult.Succeeded);
        var final = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            admitted.TransferId!.Value).Transfer!;
        Assert.Equal(TransferStatus.Failed, final.Status);
        Assert.Equal("transport_interrupted", final.TerminalReason);
    }

    [Fact]
    public async Task Concurrent_progress_or_verification_and_transport_loss_terminalizes_without_reviving_transfer()
    {
        foreach (var verify in new[] { false, true })
        {
            var f = Connected(); var admitted = AdmitFile(f, 1); var accepted = Decide(f, admitted, TransferDecision.Accept);
            var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!));
            var status = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
            var cycle = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                status.Revision, RecoveryPurpose.Transport).Session!.Recovery!;
            var epoch = long.Parse(status.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
            var generation = long.Parse(status.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
            using var start = new ManualResetEventSlim(false);
            var operation = Task.Run(() =>
            {
                start.Wait();
                return verify
                    ? f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                        admitted.TransferId.Value, BoundVerification(2, started.Transfer!, 1))
                    : f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                        admitted.TransferId.Value, BoundProgress(2, started.Transfer!, 1));
            });
            var loss = Task.Run(() => { start.Wait(); return f.Manager.ReportRecoveryTransportLoss(f.Creator.SessionId,
                f.Creator.ParticipantId, f.Creator.Credential, Guid.Parse(cycle.CycleId), epoch, generation); });
            start.Set();
            await Task.WhenAll((Task)operation, loss);
            var lossResult = await loss;
            _ = await operation;
            Assert.True(lossResult.Succeeded);
            var final = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value).Transfer!;
            Assert.Equal(TransferStatus.Failed, final.Status);
            Assert.Equal("transport_interrupted", final.TerminalReason);
        }
    }

    [Fact]
    public async Task Concurrent_completion_and_transport_loss_preserves_legitimate_terminal_success()
    {
        var f = Connected(); var admitted = AdmitFile(f, 0); var verifying = ToVerifying(f, admitted);
        var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            admitted.TransferId!.Value, BoundOutcome(3, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        var status = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var cycle = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            status.Revision, RecoveryPurpose.Transport).Session!.Recovery!;
        var epoch = long.Parse(status.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(status.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        using var start = new ManualResetEventSlim(false);
        var completion = Task.Run(() => { start.Wait(); return f.Manager.ReportTransferOutcome(f.Creator.SessionId,
            f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value,
            BoundOutcome(2, receiver.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true)); });
        var loss = Task.Run(() => { start.Wait(); return f.Manager.ReportRecoveryTransportLoss(f.Creator.SessionId,
            f.Creator.ParticipantId, f.Creator.Credential, Guid.Parse(cycle.CycleId), epoch, generation); });
        start.Set();
        await Task.WhenAll((Task)completion, loss);
        var lossResult = await loss;
        _ = await completion;
        Assert.True(lossResult.Succeeded);
        var final = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId.Value).Transfer!;
        Assert.Equal(TransferStatus.Completed, final.Status);
        Assert.Null(final.TerminalReason);
    }

    [Fact]
    public void New_admission_waits_for_successful_reconciliation_and_is_allowed_after_recovery()
    {
        var f = Connected(); var first = AdmitFile(f, 0); var verifying = ToVerifying(f, first);
        Assert.True(f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            first.TransferId!.Value, BoundOutcome(3, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true)).Succeeded);
        var cycle = LoseTransport(f);
        RestorePassiveTransport(f, cycle.CycleId);
        var ready = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        Assert.Equal(TransferError.Busy, f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(2, ready.Revision)).Error);
        var retained = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, first.TransferId!.Value).Transfer!;
        var completed = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            first.TransferId.Value, BoundOutcome(2, retained, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
        Assert.Equal(TransferStatus.Completed, completed.Transfer!.Status);
        var next = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Admission(3, completed.Transfer.SessionRevision));
        Assert.True(next.Succeeded);
        Assert.Equal(ready.Transport!.NegotiationEpoch, next.Transfer!.NegotiationEpoch.ToString(System.Globalization.CultureInfo.InvariantCulture));
        Assert.Equal(ready.Transport.ReadinessGeneration, next.Transfer.ReadinessGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    [Fact]
    public void Transport_loss_never_overwrites_an_existing_terminal_transfer_outcome()
    {
        foreach (var intendedStatus in new[] { TransferStatus.Rejected, TransferStatus.Cancelled, TransferStatus.Completed, TransferStatus.Failed })
        {
            var f = Connected(); var admitted = AdmitFile(f, 0);
            TransferSnapshot terminal;
            if (intendedStatus == TransferStatus.Rejected)
                terminal = Decide(f, admitted, TransferDecision.Reject).Transfer!;
            else if (intendedStatus == TransferStatus.Cancelled)
                terminal = f.Manager.CancelTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                    admitted.TransferId!.Value, new(Guid.NewGuid(), 1, admitted.Transfer!.TransferRevision)).Transfer!;
            else if (intendedStatus == TransferStatus.Failed)
                terminal = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                    admitted.TransferId!.Value, new(Guid.NewGuid(), 1, admitted.Transfer!.TransferRevision,
                        TransferOutcome.Failed, "assembly_failed")).Transfer!;
            else
            {
                var verifying = ToVerifying(f, admitted);
                var receiver = f.Manager.ReportTransferOutcome(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
                    admitted.TransferId!.Value, BoundOutcome(3, verifying.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true));
                terminal = f.Manager.ReportTransferOutcome(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                    admitted.TransferId.Value, BoundOutcome(2, receiver.Transfer!, TransferOutcome.Succeeded, AcknowledgementConfirmed: true)).Transfer!;
            }
            Assert.Equal(intendedStatus, terminal.Status);
            _ = LoseTransport(f);
            var afterLoss = f.Manager.ReadTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
                admitted.TransferId!.Value).Transfer!;
            Assert.Equal(terminal.Status, afterLoss.Status);
            Assert.Equal(terminal.TerminalReason, afterLoss.TerminalReason);
            Assert.Equal(terminal.TransferRevision, afterLoss.TransferRevision);
        }
    }

    [Fact]
    public async Task Concurrent_admission_and_transport_loss_are_serialized_without_admitting_while_unavailable()
    {
        var f = Connected();
        var status = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var startedRecovery = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            status.Revision, RecoveryPurpose.Transport);
        var recoverySession = startedRecovery.Session!;
        var cycle = recoverySession.Recovery!;
        var epoch = long.Parse(status.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(status.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        using var start = new ManualResetEventSlim(false);
        var admission = Task.Run(() => { start.Wait(); return f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId,
            f.Creator.Credential, Admission(1, recoverySession.Revision)); });
        var loss = Task.Run(() => { start.Wait(); return f.Manager.ReportRecoveryTransportLoss(f.Creator.SessionId,
            f.Creator.ParticipantId, f.Creator.Credential, Guid.Parse(cycle.CycleId), epoch, generation); });
        start.Set();
        await Task.WhenAll((Task)admission, loss);
        var admissionResult = await admission;
        var lossResult = await loss;
        Assert.Contains(admissionResult.Error, new[] { TransferError.None, TransferError.StaleTransport, TransferError.StaleRevision });
        Assert.True(lossResult.Succeeded);
        var current = f.Manager.ReadCurrentTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential);
        Assert.True(current.Transfer is null || current.Transfer.Status == TransferStatus.Requested);
        Assert.Equal(SessionTransportStatus.Negotiating, f.Manager.ReadStatus(f.Creator.SessionId,
            f.Creator.ParticipantId, f.Creator.Credential).Session!.Transport!.Status);
    }

    private static TransferOperationResult ToVerifying(Fixture f, TransferOperationResult admitted)
    {
        var accepted = Decide(f, admitted, TransferDecision.Accept);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential, admitted.TransferId!.Value, BoundStart(1, accepted.Transfer!));
        return f.Manager.BeginTransferVerification(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, admitted.TransferId.Value, BoundVerification(2, started.Transfer!, 0));
    }

    private static (Guid CycleId, long Epoch, long ReadinessGeneration) LoseTransport(Fixture f)
    {
        var before = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var recovery = f.Manager.StartOrJoinRecovery(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            before.Revision, RecoveryPurpose.Transport);
        Assert.True(recovery.Succeeded);
        var epoch = long.Parse(before.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(before.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        var lost = f.Manager.ReportRecoveryTransportLoss(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            Guid.Parse(recovery.Session!.Recovery!.CycleId), epoch, generation);
        Assert.True(lost.Succeeded);
        return (Guid.Parse(recovery.Session.Recovery.CycleId), epoch, generation);
    }

    private static void RestorePassiveTransport(Fixture f, Guid cycleId)
    {
        var current = f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;
        var epoch = long.Parse(current.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(current.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);
        Assert.True(f.Manager.ReportRecoveryReadiness(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            cycleId, epoch, generation).Succeeded);
        var ready = f.Manager.ReportRecoveryReadiness(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            cycleId, epoch, generation);
        Assert.True(ready.Succeeded);
        Assert.Equal(SessionTransportStatus.Ready, ready.Session!.Transport!.Status);
    }

    private static TransferStartRequest BoundStart(long sequence, TransferSnapshot transfer) =>
        new(Guid.NewGuid(), sequence, transfer.TransferRevision, transfer.NegotiationEpoch, transfer.ReadinessGeneration);

    private static TransferProgressRequest BoundProgress(long sequence, TransferSnapshot transfer, long bytes, long? revision = null) =>
        new(Guid.NewGuid(), sequence, revision ?? transfer.TransferRevision, bytes, transfer.NegotiationEpoch, transfer.ReadinessGeneration);

    private static TransferVerificationRequest BoundVerification(long sequence, TransferSnapshot transfer, long bytes) =>
        new(Guid.NewGuid(), sequence, transfer.TransferRevision, bytes, transfer.NegotiationEpoch, transfer.ReadinessGeneration);

    private static TransferOutcomeRequest BoundOutcome(long sequence, TransferSnapshot transfer, TransferOutcome outcome,
        string? reasonCode = null, bool AcknowledgementConfirmed = false) =>
        new(Guid.NewGuid(), sequence, transfer.TransferRevision, outcome, reasonCode, AcknowledgementConfirmed,
            transfer.NegotiationEpoch, transfer.ReadinessGeneration);

    private static TransferOperationResult Decide(Fixture f, TransferOperationResult admitted, TransferDecision decision) =>
        f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential, admitted.TransferId!.Value,
            new(Guid.NewGuid(), 1, admitted.Transfer!.TransferRevision, decision,
                admitted.Transfer.NegotiationEpoch, admitted.Transfer.ReadinessGeneration));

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
