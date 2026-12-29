using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Xunit;

namespace DropLink.UnitTests.Sessions;

public sealed class RecoveryCycleManagerTests
{
    private static readonly DateTimeOffset Start = DateTimeOffset.Parse("2026-01-01T00:00:00Z");

    [Fact]
    public async Task Concurrent_approved_participant_requests_converge_and_unauthorized_requests_are_rejected()
    {
        var clock = new TestClock(Start);
        var manager = new InMemorySessionManager(SessionOptions.Default, clock, new FixedCode(), new CryptographicCredentialService());
        var creator = manager.Create();
        var creatorCredential = creator.IssuedCredential!;
        var joiner = manager.Join(creator.PairingCode);
        var joinerCredential = joiner.IssuedCredential!;
        Assert.True(manager.Approve(creatorCredential.SessionId, creatorCredential.ParticipantId, joinerCredential.ParticipantId, creatorCredential.Credential, true).Succeeded);
        Assert.True(manager.Connect(creatorCredential.SessionId, creatorCredential.ParticipantId, creatorCredential.Credential).Succeeded);
        Assert.True(manager.Connect(joinerCredential.SessionId, joinerCredential.ParticipantId, joinerCredential.Credential).Succeeded);

        var initial = manager.ReadStatus(creatorCredential.SessionId, creatorCredential.ParticipantId, creatorCredential.Credential).Session!;
        var tasks = Enumerable.Range(0, 24).Select(i => Task.Run(() => manager.StartOrJoinRecovery(
            creatorCredential.SessionId,
            i % 2 == 0 ? creatorCredential.ParticipantId : joinerCredential.ParticipantId,
            i % 2 == 0 ? creatorCredential.Credential : joinerCredential.Credential,
            initial.Revision,
            RecoveryPurpose.SignalROnly))).ToArray();
        var results = await Task.WhenAll(tasks);

        Assert.All(results, result => Assert.True(result.Succeeded));
        Assert.Single(results.Select(result => result.Session!.Recovery!.CycleId).Distinct());
        Assert.Contains(results, result => result.CycleCreated);
        Assert.Equal(SessionTransportStatus.Ready, (await Task.Run(() => manager.ReadStatus(creatorCredential.SessionId, creatorCredential.ParticipantId, creatorCredential.Credential))).Session!.Transport!.Status);
        Assert.Equal(SessionError.Unauthorized, manager.StartOrJoinRecovery(creatorCredential.SessionId, creatorCredential.ParticipantId, "wrong", initial.Revision, RecoveryPurpose.SignalROnly).Error);
    }

    [Fact]
    public void Transport_loss_operation_is_authorized_and_stale_generation_is_rejected()
    {
        var (manager, creator, joiner) = ConnectedManager();
        var current = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        var cycle = manager.StartOrJoinRecovery(creator.SessionId, creator.ParticipantId, creator.Credential, current.Revision, RecoveryPurpose.Transport).Session!.Recovery!;
        var epoch = long.Parse(current.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture);
        var generation = long.Parse(current.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture);

        Assert.Equal(SessionError.Conflict, manager.ReportRecoveryTransportLoss(creator.SessionId, creator.ParticipantId, creator.Credential, Guid.Parse(cycle.CycleId), epoch, generation - 1).Error);
        var lost = manager.ReportRecoveryTransportLoss(creator.SessionId, creator.ParticipantId, creator.Credential, Guid.Parse(cycle.CycleId), epoch, generation);
        Assert.True(lost.Succeeded);
        Assert.Equal(SessionTransportStatus.Negotiating, lost.Session!.Transport!.Status);
        Assert.Equal(epoch.ToString(System.Globalization.CultureInfo.InvariantCulture), lost.Session.Transport.NegotiationEpoch);
    }

    [Fact]
    public async Task Concurrent_close_and_recovery_leave_no_recoverable_terminal_session()
    {
        var (manager, creator, _) = ConnectedManager();
        var revision = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Revision;
        var start = Task.Run(() => manager.StartOrJoinRecovery(creator.SessionId, creator.ParticipantId, creator.Credential, revision, RecoveryPurpose.SignalROnly));
        var close = Task.Run(() => manager.Close(creator.SessionId, creator.ParticipantId, creator.Credential));
        await Task.WhenAll(start, close);
        var recoveryResult = await start;
        var closeResult = await close;

        Assert.Contains(recoveryResult.Error, new[] { SessionError.None, SessionError.NotFound });
        Assert.True(closeResult.Succeeded);
        Assert.Equal(SessionError.NotFound, manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Error);
    }

    [Fact]
    public async Task Recovery_operation_and_cleanup_do_not_expire_connected_session_at_former_inactivity_deadline()
    {
        var clock = new TestClock(Start);
        var manager = new InMemorySessionManager(SessionOptions.Default, clock, new FixedCode(), new CryptographicCredentialService());
        var creator = manager.Create().IssuedCredential!;
        var joiner = manager.Join("000001").IssuedCredential!;
        manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true);
        manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential);
        manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential);
        var revision = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Revision;
        clock.Set(Start.AddMinutes(15));

        var recovery = Task.Run(() => manager.StartOrJoinRecovery(creator.SessionId, creator.ParticipantId, creator.Credential, revision, RecoveryPurpose.SignalROnly));
        var cleanup = Task.Run(manager.CleanupExpiredSessions);
        var result = await recovery;
        await cleanup;

        Assert.Equal(SessionError.None, result.Error);
        Assert.Equal(SessionStatus.Connected, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Status);
    }

    [Fact]
    public void Recovery_operation_replay_records_are_bounded_and_expire_after_five_minutes()
    {
        var clock = new TestClock(Start);
        var (manager, creator, _) = ConnectedManager(clock);
        var initial = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        var first = manager.ExecuteRecoveryOperation(creator.SessionId, creator.ParticipantId, creator.Credential,
            new(Guid.NewGuid(), RecoveryOperationKind.StartSignalROnly, initial.Revision, null,
                long.Parse(initial.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture),
                long.Parse(initial.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture)));
        Assert.True(first.Succeeded);
        var cycleId = Guid.Parse(first.Session!.Recovery!.CycleId);

        for (var i = 0; i < 63; i++)
        {
            var result = manager.ExecuteRecoveryOperation(creator.SessionId, creator.ParticipantId, creator.Credential,
                new(Guid.NewGuid(), RecoveryOperationKind.StartSignalROnly, initial.Revision, cycleId,
                    long.Parse(initial.Transport.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture),
                    long.Parse(initial.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture)));
            Assert.True(result.Succeeded);
        }

        var beforeCapacityFailure = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        var atCapacity = manager.ExecuteRecoveryOperation(creator.SessionId, creator.ParticipantId, creator.Credential,
            new(Guid.NewGuid(), RecoveryOperationKind.StartSignalROnly, beforeCapacityFailure.Revision, cycleId,
                long.Parse(beforeCapacityFailure.Transport!.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture),
                long.Parse(beforeCapacityFailure.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture)));
        Assert.Equal(SessionError.CapacityReached, atCapacity.Error);
        Assert.Equal(beforeCapacityFailure.Revision, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Revision);

        clock.Set(Start.AddMinutes(5));
        var afterRetention = manager.ExecuteRecoveryOperation(creator.SessionId, creator.ParticipantId, creator.Credential,
            new(Guid.NewGuid(), RecoveryOperationKind.StartSignalROnly, beforeCapacityFailure.Revision, cycleId,
                long.Parse(beforeCapacityFailure.Transport.NegotiationEpoch, System.Globalization.CultureInfo.InvariantCulture),
                long.Parse(beforeCapacityFailure.Transport.ReadinessGeneration, System.Globalization.CultureInfo.InvariantCulture)));
        Assert.NotEqual(SessionError.CapacityReached, afterRetention.Error);
    }

    private static (InMemorySessionManager Manager, IssuedParticipantCredential Creator, IssuedParticipantCredential Joiner) ConnectedManager(TestClock? clock = null)
    {
        var manager = new InMemorySessionManager(SessionOptions.Default, clock ?? new TestClock(Start), new FixedCode(), new CryptographicCredentialService());
        var creator = manager.Create().IssuedCredential!;
        var joiner = manager.Join("000001").IssuedCredential!;
        manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true);
        manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential);
        manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential);
        return (manager, creator, joiner);
    }

    private sealed class FixedCode : IPairingCodeGenerator
    {
        public string Generate() => "000001";
    }

    private sealed class TestClock(DateTimeOffset now) : TimeProvider
    {
        private DateTimeOffset _now = now;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Set(DateTimeOffset value) => _now = value;
    }
}
