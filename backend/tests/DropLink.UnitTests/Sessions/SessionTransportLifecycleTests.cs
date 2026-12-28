using DropLink.Core.Sessions;
using Xunit;

namespace DropLink.UnitTests.Sessions;

public sealed class SessionTransportLifecycleTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-01-01T00:00:00Z");

    private static Session CreateConnectedSession()
    {
        var creatorId = Guid.NewGuid();
        var joinerId = Guid.NewGuid();
        var creator = new SessionCredential(Guid.NewGuid(), creatorId, ParticipantRole.Creator, "creator-verifier");
        var session = new Session(creator.SessionId, "123456", Now, creator, TimeSpan.FromMinutes(5), TimeSpan.FromHours(2));
        session.Reserve(joinerId, new SessionCredential(creator.SessionId, joinerId, ParticipantRole.Joiner, "joiner-verifier"), Now, TimeSpan.FromSeconds(60));
        session.Approve(Now, TimeSpan.FromSeconds(30));
        session.ReportConnected(ParticipantRole.Creator, Now);
        session.ReportConnected(ParticipantRole.Joiner, Now);
        return session;
    }

    [Fact]
    public void Initial_state_and_bilateral_connection_establish_ready_transport()
    {
        var id = Guid.NewGuid();
        var session = new Session(id, "123456", Now, new SessionCredential(id, Guid.NewGuid(), ParticipantRole.Creator, "v"), TimeSpan.FromMinutes(5), TimeSpan.FromHours(2));
        Assert.Equal(SessionTransportStatus.Unavailable, session.TransportStatus);
        Assert.Equal("0", session.Snapshot().Transport!.NegotiationEpoch);
        var joinerId = Guid.NewGuid();
        session.Reserve(joinerId, new SessionCredential(id, joinerId, ParticipantRole.Joiner, "j"), Now, TimeSpan.FromSeconds(60));
        session.Approve(Now, TimeSpan.FromSeconds(30));
        Assert.Equal(SessionTransportStatus.Negotiating, session.TransportStatus);
        Assert.Equal(1, session.NegotiationEpoch);
        Assert.True(session.ReportConnected(ParticipantRole.Creator, Now));
        Assert.Equal(SessionTransportStatus.Negotiating, session.TransportStatus);
        Assert.True(session.ReportConnected(ParticipantRole.Joiner, Now));
        Assert.Equal(SessionStatus.Connected, session.Status);
        Assert.Equal(SessionTransportStatus.Ready, session.TransportStatus);
    }

    [Fact]
    public void Loss_invalidates_bilateral_readiness_and_session_survives()
    {
        var session = CreateConnectedSession();
        var epoch = session.NegotiationEpoch;
        var generation = session.ReadinessGeneration;
        Assert.True(session.ReportTransportLoss(epoch, generation));
        Assert.Equal(SessionStatus.Connected, session.Status);
        Assert.Equal(SessionTransportStatus.Unavailable, session.TransportStatus);
        Assert.Equal(generation + 1, session.ReadinessGeneration);
        Assert.False(session.CreatorTransportReady);
        Assert.False(session.JoinerTransportReady);
        Assert.False(session.ReportTransportLoss(epoch, generation));
    }

    [Fact]
    public void Stale_readiness_and_loss_cannot_change_newer_generation()
    {
        var session = CreateConnectedSession();
        var epoch = session.NegotiationEpoch;
        var oldGeneration = session.ReadinessGeneration;
        Assert.True(session.ReportTransportLoss(epoch, oldGeneration));
        var currentGeneration = session.ReadinessGeneration;
        Assert.True(session.BeginPassiveTransportRecovery(epoch, currentGeneration));
        Assert.False(session.ReportTransportReadiness(ParticipantRole.Creator, epoch, oldGeneration));
        Assert.False(session.ReportTransportLoss(epoch, oldGeneration));
        Assert.Equal(SessionTransportStatus.Negotiating, session.TransportStatus);
    }

    [Fact]
    public void Same_epoch_passive_recovery_requires_both_fresh_reports()
    {
        var session = CreateConnectedSession();
        var epoch = session.NegotiationEpoch;
        Assert.True(session.ReportTransportLoss(epoch, session.ReadinessGeneration));
        var generation = session.ReadinessGeneration;
        Assert.True(session.BeginPassiveTransportRecovery(epoch, generation));
        Assert.True(session.ReportTransportReadiness(ParticipantRole.Creator, epoch, generation));
        Assert.Equal(SessionTransportStatus.Negotiating, session.TransportStatus);
        Assert.True(session.ReportTransportReadiness(ParticipantRole.Joiner, epoch, generation));
        Assert.Equal(SessionTransportStatus.Ready, session.TransportStatus);
        Assert.Equal(epoch, session.NegotiationEpoch);
        Assert.False(session.ReportTransportReadiness(ParticipantRole.Creator, epoch, generation));
    }

    [Fact]
    public void Replacement_advances_epoch_and_resets_readiness()
    {
        var session = CreateConnectedSession();
        var epoch = session.NegotiationEpoch;
        var generation = session.ReadinessGeneration;
        Assert.True(session.BeginReplacementNegotiation());
        Assert.Equal(epoch + 1, session.NegotiationEpoch);
        Assert.Equal(generation + 1, session.ReadinessGeneration);
        Assert.Equal(SessionTransportStatus.Negotiating, session.TransportStatus);
        Assert.False(session.CreatorTransportReady);
        Assert.False(session.JoinerTransportReady);
        Assert.False(session.ReportTransportLoss(epoch, generation));
    }

    [Fact]
    public void Transport_failure_preserves_connected_logical_session()
    {
        var session = CreateConnectedSession();
        Assert.True(session.BeginReplacementNegotiation());
        Assert.True(session.FailTransport(session.NegotiationEpoch, session.ReadinessGeneration));
        Assert.Equal(SessionStatus.Connected, session.Status);
        Assert.Equal(SessionTransportStatus.Unavailable, session.TransportStatus);
    }

    [Fact]
    public void Terminal_state_prevents_every_transport_transition()
    {
        var session = CreateConnectedSession();
        session.Terminate(SessionStatus.Closed, Now.AddSeconds(1));
        Assert.False(session.BeginReplacementNegotiation());
        Assert.False(session.BeginPassiveTransportRecovery(session.NegotiationEpoch, session.ReadinessGeneration));
        Assert.False(session.ReportTransportReadiness(ParticipantRole.Creator, session.NegotiationEpoch, session.ReadinessGeneration));
        Assert.False(session.ReportTransportLoss(session.NegotiationEpoch, session.ReadinessGeneration));
        Assert.False(session.FailTransport(session.NegotiationEpoch, session.ReadinessGeneration));
    }

    [Fact]
    public void Transport_mutations_advance_revision_but_not_inactivity()
    {
        var session = CreateConnectedSession();
        var activity = session.LastActivityAt;
        session.ReportTransportLoss(session.NegotiationEpoch, session.ReadinessGeneration);
        Assert.Equal(activity, session.LastActivityAt);
        session.BeginPassiveTransportRecovery(session.NegotiationEpoch, session.ReadinessGeneration);
        Assert.Equal(activity, session.LastActivityAt);
        session.ReportTransportReadiness(ParticipantRole.Creator, session.NegotiationEpoch, session.ReadinessGeneration);
        session.ReportTransportReadiness(ParticipantRole.Joiner, session.NegotiationEpoch, session.ReadinessGeneration);
        Assert.Equal(activity, session.LastActivityAt);
    }

    [Fact]
    public void Counters_fail_safely_at_maximum_safe_client_integer()
    {
        var session = CreateConnectedSession();
        typeof(Session).GetProperty(nameof(Session.NegotiationEpoch))!.SetValue(session, 9_007_199_254_740_991L);
        Assert.False(session.BeginReplacementNegotiation());
        Assert.Equal("9007199254740991", session.Snapshot().Transport!.NegotiationEpoch);
    }

    [Fact]
    public void Signalr_only_cycle_preserves_ready_transport_and_duplicate_claim_does_not_reset_deadline()
    {
        var session = CreateConnectedSession();
        var startingRevision = session.Revision;
        var first = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, startingRevision, Now, Now.AddMinutes(15));
        Assert.True(first.Succeeded);
        Assert.Equal(SessionTransportStatus.Ready, session.TransportStatus);
        var deadline = first.Session!.Recovery!.DeadlineAt;
        var duplicate = session.StartOrJoinRecovery(ParticipantRole.Joiner, RecoveryPurpose.SignalROnly, startingRevision, Now.AddSeconds(20), Now.AddMinutes(15));
        Assert.True(duplicate.Succeeded);
        Assert.False(duplicate.CycleCreated);
        Assert.Equal(first.Session.Recovery.CycleId, duplicate.Session!.Recovery!.CycleId);
        Assert.Equal(deadline, duplicate.Session.Recovery.DeadlineAt);
        Assert.Equal(SessionTransportStatus.Ready, session.TransportStatus);
        Assert.Equal(SessionError.Conflict, session.StartOrJoinRecovery(ParticipantRole.Joiner, RecoveryPurpose.SignalROnly, -1, Now.AddSeconds(20), Now.AddMinutes(15)).Error);
    }

    [Fact]
    public void Recovery_ticket_budget_is_six_and_independent_per_participant()
    {
        var session = CreateConnectedSession();
        var cycle = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now, Now.AddMinutes(15)).Session!.Recovery!;
        var id = Guid.Parse(cycle.CycleId);
        var inactivity = session.LastActivityAt;
        var revision = session.Revision;
        for (var i = 0; i < 6; i++) Assert.True(session.IssueRecoveryTicketBudget(ParticipantRole.Creator, id, Now));
        Assert.False(session.IssueRecoveryTicketBudget(ParticipantRole.Creator, id, Now));
        Assert.True(session.IssueRecoveryTicketBudget(ParticipantRole.Joiner, id, Now));
        Assert.Equal(0, session.Snapshot().Recovery!.CreatorTicketIssuancesRemaining);
        Assert.Equal(5, session.Snapshot().Recovery!.JoinerTicketIssuancesRemaining);
        Assert.Equal(revision + 7, session.Revision);
        Assert.Equal(inactivity, session.LastActivityAt);
    }

    [Fact]
    public void Passive_and_replacement_deadlines_exhaust_transport_without_closing_session()
    {
        var session = CreateConnectedSession();
        var lostEpoch = session.NegotiationEpoch;
        Assert.True(session.ReportTransportLoss(lostEpoch, session.ReadinessGeneration));
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.Transport, session.Revision, Now, Now.AddMinutes(15));
        var id = Guid.Parse(started.Session!.Recovery!.CycleId);
        Assert.True(session.ProcessRecoveryDeadline(Now.AddSeconds(30)));
        Assert.Equal(SessionTransportStatus.Unavailable, session.TransportStatus);
        Assert.True(session.RequestReplacement(ParticipantRole.Creator, id, session.NegotiationEpoch, session.ReadinessGeneration, Now.AddSeconds(30)));
        Assert.True(session.ProcessRecoveryDeadline(Now.AddSeconds(60)));
        Assert.Equal(SessionStatus.Connected, session.Status);
        Assert.Equal(SessionTransportStatus.Unavailable, session.TransportStatus);
        Assert.Equal(RecoveryCycleStatus.Exhausted, session.Snapshot().Recovery!.Status);
    }

    [Fact]
    public void Recovery_cycle_respects_inactivity_deadline_and_does_not_refresh_it()
    {
        var session = CreateConnectedSession();
        var activity = session.LastActivityAt;
        var result = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now, Now.AddSeconds(12));
        Assert.True(result.Succeeded);
        Assert.Equal(Now.AddSeconds(12), result.Session!.Recovery!.DeadlineAt);
        Assert.Equal(activity, session.LastActivityAt);
        Assert.False(session.IssueRecoveryTicketBudget(ParticipantRole.Creator, Guid.Parse(result.Session.Recovery.CycleId), Now.AddSeconds(12)));
        Assert.Equal(SessionStatus.Connected, session.Status);
    }

    [Fact]
    public void Transport_recovery_loss_starts_same_epoch_passive_recovery()
    {
        var session = CreateConnectedSession();
        var epoch = session.NegotiationEpoch;
        var generation = session.ReadinessGeneration;
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.Transport, session.Revision, Now, Now.AddMinutes(15));
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);

        Assert.True(session.ReportRecoveryTransportLoss(cycleId, epoch, generation, Now, TransferOptions.Default).Changed);
        Assert.Equal(SessionTransportStatus.Negotiating, session.TransportStatus);
        Assert.Equal(epoch, session.NegotiationEpoch);
        Assert.Equal(generation + 1, session.ReadinessGeneration);
    }

    [Fact]
    public void Transport_recovery_allows_only_one_replacement_negotiation()
    {
        var session = CreateConnectedSession();
        var epoch = session.NegotiationEpoch;
        var generation = session.ReadinessGeneration;
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.Transport, session.Revision, Now, Now.AddMinutes(15));
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);
        Assert.True(session.ReportRecoveryTransportLoss(cycleId, epoch, generation, Now, TransferOptions.Default).Changed);
        Assert.True(session.ProcessRecoveryDeadline(Now.AddSeconds(30)));
        Assert.True(session.RequestReplacement(ParticipantRole.Creator, cycleId, session.NegotiationEpoch, session.ReadinessGeneration, Now.AddSeconds(30)));
        Assert.False(session.RequestReplacement(ParticipantRole.Joiner, cycleId, session.NegotiationEpoch, session.ReadinessGeneration, Now.AddSeconds(31)));
        Assert.Equal(epoch + 1, session.NegotiationEpoch);
    }

    [Fact]
    public void Recovery_cycle_deadline_exhausts_at_exact_boundary_and_preserves_session()
    {
        var session = CreateConnectedSession();
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now, Now.AddMinutes(15));

        Assert.True(session.ProcessRecoveryDeadline(Now.AddSeconds(120)));
        Assert.Equal(RecoveryCycleStatus.Exhausted, session.Snapshot().Recovery!.Status);
        Assert.Equal(SessionStatus.Connected, session.Status);
        Assert.Equal(SessionTransportStatus.Ready, session.TransportStatus);
        Assert.False(session.IssueRecoveryTicketBudget(ParticipantRole.Creator, Guid.Parse(started.Session!.Recovery!.CycleId), Now.AddSeconds(120)));
    }

    [Fact]
    public void Overall_deadline_fails_unfinished_transport_but_keeps_logical_session()
    {
        var session = CreateConnectedSession();
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.Transport, session.Revision, Now, Now.AddMinutes(15));
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);
        Assert.True(session.ReportRecoveryTransportLoss(cycleId, session.NegotiationEpoch, session.ReadinessGeneration,
            Now, TransferOptions.Default).Changed);

        Assert.True(session.ProcessRecoveryDeadline(Now.AddSeconds(120)));
        Assert.Equal(SessionStatus.Connected, session.Status);
        Assert.Equal(SessionTransportStatus.Unavailable, session.TransportStatus);
        Assert.Equal(RecoveryCycleStatus.Exhausted, session.Snapshot().Recovery!.Status);
    }

    [Fact]
    public void Completed_cycle_enforces_cooldown_and_three_cycle_rolling_limit_at_boundaries()
    {
        var session = CreateConnectedSession();
        for (var i = 0; i < 3; i++)
        {
            var at = Now.AddSeconds(i * 31);
            var created = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, at, Now.AddMinutes(15));
            Assert.True(created.Succeeded);
            session.FinishRecoveryCycle(RecoveryCycleStatus.Completed, at);
            if (i < 2)
                Assert.Equal(SessionError.Conflict, session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, at.AddSeconds(29), Now.AddMinutes(15)).Error);
        }

        var afterCooldown = Now.AddSeconds(93);
        Assert.Equal(SessionError.Conflict, session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, afterCooldown, Now.AddMinutes(15)).Error);
        var exactWindowBoundary = Now.AddMinutes(5);
        Assert.True(session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, exactWindowBoundary, exactWindowBoundary.AddMinutes(15)).Succeeded);
    }

    [Fact]
    public void Recovery_cooldown_allows_a_new_cycle_at_exact_boundary()
    {
        var session = CreateConnectedSession();
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now, Now.AddMinutes(15));
        session.FinishRecoveryCycle(RecoveryCycleStatus.Completed, Now);

        Assert.Equal(SessionError.Conflict, session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now.AddSeconds(29), Now.AddMinutes(15)).Error);
        Assert.True(session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now.AddSeconds(30), Now.AddMinutes(15)).Succeeded);
        Assert.NotEqual(started.Session!.Recovery!.CycleId, session.Snapshot().Recovery!.CycleId);
    }

    [Fact]
    public void Active_recovery_cycle_does_not_allow_a_different_purpose_to_join()
    {
        var session = CreateConnectedSession();
        var started = session.StartOrJoinRecovery(ParticipantRole.Creator, RecoveryPurpose.SignalROnly, session.Revision, Now, Now.AddMinutes(15));

        Assert.Equal(SessionError.Conflict, session.StartOrJoinRecovery(ParticipantRole.Joiner, RecoveryPurpose.Transport, -1, Now.AddSeconds(1), Now.AddMinutes(15)).Error);
        Assert.Equal(started.Session!.Recovery!.CycleId, session.Snapshot().Recovery!.CycleId);
        Assert.Equal(Now.AddSeconds(120), session.Snapshot().Recovery!.DeadlineAt);
    }
}
