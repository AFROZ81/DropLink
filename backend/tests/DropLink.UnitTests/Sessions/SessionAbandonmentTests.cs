using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Xunit;

namespace DropLink.UnitTests.Sessions;

public sealed class SessionAbandonmentTests
{
    private static readonly DateTimeOffset Start = new(2026, 2, 1, 0, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Connected_session_is_reclaimed_only_at_24_hour_continuous_absence_boundary_and_releases_capacity()
    {
        var f = Connected(maximumSessions: 1);
        f.Clock.Advance(TimeSpan.FromHours(23) + TimeSpan.FromMinutes(59));
        Assert.Equal(SessionStatus.Connected, Status(f).Status);
        Assert.Equal(0, f.Manager.CleanupExpiredSessions());

        f.Clock.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal(1, f.Manager.CleanupExpiredSessions());
        Assert.Equal(SessionError.CapacityReached, f.Manager.Create().Error);
        var transition = Assert.Single(f.Manager.CleanupExpiredSessionsWithEvents());
        Assert.Equal("signalr_presence_absent_24_hours", transition.Reason);
        Assert.Equal(SessionStatus.Expired, transition.Session.Status);
        Assert.True(f.Manager.CleanupExpiredSessionsWithEvents().Count == 0);
        Assert.True(f.Manager.Create().Succeeded);
    }

    [Fact]
    public void One_current_approved_participant_registration_prevents_abandonment_regardless_of_elapsed_time()
    {
        var f = Connected();
        Assert.True(f.Manager.SetSignalRPresence(f.Creator.SessionId, f.Creator.ParticipantId, true));
        f.Clock.Advance(TimeSpan.FromDays(30));
        Assert.Equal(SessionStatus.Connected, Status(f).Status);
        Assert.Equal(0, f.Manager.CleanupExpiredSessions());
    }

    [Fact]
    public void Reconnection_resets_the_continuous_absence_clock()
    {
        var f = Connected();
        f.Clock.Advance(TimeSpan.FromHours(23));
        Assert.True(f.Manager.SetSignalRPresence(f.Creator.SessionId, f.Creator.ParticipantId, true));
        f.Clock.Advance(TimeSpan.FromDays(1));
        Assert.Equal(SessionStatus.Connected, Status(f).Status);

        Assert.True(f.Manager.SetSignalRPresence(f.Creator.SessionId, f.Creator.ParticipantId, false));
        f.Clock.Advance(TimeSpan.FromHours(23) + TimeSpan.FromMinutes(59));
        Assert.Equal(SessionStatus.Connected, Status(f).Status);
        f.Clock.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal(SessionError.NotFound, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Error);
        Assert.Equal("signalr_presence_absent_24_hours", Assert.Single(f.Manager.CleanupExpiredSessionsWithEvents()).Reason);
    }

    [Fact]
    public void Active_transfer_suppresses_abandonment_until_its_existing_deadline_expires()
    {
        var f = Connected();
        f.Clock.Advance(TimeSpan.FromHours(23) + TimeSpan.FromMinutes(59));
        var status = Status(f);
        var admitted = f.Manager.AdmitTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            new(Guid.NewGuid(), 1, status.Revision, TransferKind.File, 1, "small.bin"));
        Assert.True(admitted.Succeeded);
        var transfer = admitted.Transfer!;
        var accepted = f.Manager.DecideTransfer(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            transfer.TransferId, new(Guid.NewGuid(), 1, transfer.TransferRevision, TransferDecision.Accept,
                transfer.NegotiationEpoch, transfer.ReadinessGeneration));
        Assert.True(accepted.Succeeded);
        var started = f.Manager.StartTransfer(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential,
            transfer.TransferId, new(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision,
                transfer.NegotiationEpoch, transfer.ReadinessGeneration));
        Assert.True(started.Succeeded);

        f.Clock.Advance(TimeSpan.FromSeconds(30));
        var progress = f.Manager.ReportTransferProgress(f.Joiner.SessionId, f.Joiner.ParticipantId, f.Joiner.Credential,
            transfer.TransferId, new(Guid.NewGuid(), 2, started.Transfer!.TransferRevision, 1,
                transfer.NegotiationEpoch, transfer.ReadinessGeneration));
        Assert.True(progress.Succeeded, progress.Error.ToString());
        f.Clock.Advance(TimeSpan.FromSeconds(30));
        Assert.Equal(SessionStatus.Connected, Status(f).Status);
        Assert.Equal(0, f.Manager.CleanupExpiredSessions());

        f.Clock.Advance(TimeSpan.FromSeconds(30));
        Assert.Equal(SessionError.NotFound, f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Error);
        var events = f.Manager.CleanupExpiredTransfersWithEvents();
        Assert.Contains(events, item => item.ReasonCode == "transfer_inactivity");
        Assert.Equal("signalr_presence_absent_24_hours", Assert.Single(f.Manager.CleanupExpiredSessionsWithEvents()).Reason);
    }

    private static SessionSnapshot Status(Fixture f) =>
        f.Manager.ReadStatus(f.Creator.SessionId, f.Creator.ParticipantId, f.Creator.Credential).Session!;

    private static Fixture Connected(int maximumSessions = 10)
    {
        var clock = new Clock(Start);
        var manager = new InMemorySessionManager(SessionOptions.Default with { MaximumSessions = maximumSessions }, clock,
            new Codes(), new CryptographicCredentialService());
        var creator = manager.Create().IssuedCredential!;
        var joiner = manager.Join("123456").IssuedCredential!;
        Assert.True(manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true).Succeeded);
        Assert.True(manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential).Succeeded);
        Assert.True(manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential).Succeeded);
        return new(manager, clock, creator, joiner);
    }

    private sealed record Fixture(InMemorySessionManager Manager, Clock Clock, IssuedParticipantCredential Creator, IssuedParticipantCredential Joiner);
    private sealed class Clock(DateTimeOffset now) : TimeProvider
    { private DateTimeOffset _now = now; public override DateTimeOffset GetUtcNow() => _now; public void Advance(TimeSpan duration) => _now += duration; }
    private sealed class Codes : IPairingCodeGenerator { public string Generate() => "123456"; }
}
