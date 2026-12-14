using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Xunit;

namespace DropLink.UnitTests;

public sealed class SessionLifecycleTests
{
    private static readonly DateTimeOffset Start = new(2026, 2, 1, 0, 0, 0, TimeSpan.Zero);
    private static Fixture NewFixture() { var clock = new Clock(Start); var manager = new InMemorySessionManager(SessionOptions.Default, clock, new Code(), new CryptographicCredentialService()); var creator = manager.Create(); return new(manager, clock, creator, manager.Join(creator.PairingCode)); }

    [Fact]
    public void Requires_both_authorized_participants_to_report_connection()
    { var f = NewFixture(); var c = f.Creator.IssuedCredential!; var j = f.Join.IssuedCredential!; Assert.True(f.Manager.Approve(c.SessionId, c.ParticipantId, j.ParticipantId, c.Credential, true).Succeeded); Assert.Equal(SessionStatus.Connecting, f.Manager.Connect(c.SessionId, j.ParticipantId, j.Credential).Session!.Status); Assert.Equal(SessionError.Unauthorized, f.Manager.Connect(c.SessionId, j.ParticipantId, "bad").Error); Assert.Equal(SessionStatus.Connected, f.Manager.Connect(c.SessionId, c.ParticipantId, c.Credential).Session!.Status); }
    [Fact]
    public void Approval_timeout_releases_slot_but_code_deadline_is_unchanged()
    { var f = NewFixture(); f.Clock.Advance(TimeSpan.FromSeconds(60)); Assert.Equal(SessionError.InvalidState, f.Manager.Approve(f.Creator.Session!.SessionId, f.Creator.IssuedCredential!.ParticipantId, f.Join.IssuedCredential!.ParticipantId, f.Creator.IssuedCredential.Credential, true).Error); Assert.True(f.Manager.Join(f.Creator.PairingCode).Succeeded); Assert.Equal(Start.AddMinutes(5), f.Creator.Session.PairingCodeExpiresAt); }
    [Fact]
    public void Approval_timeout_at_code_expiry_expires_session()
    { var f = NewFixture(); f.Clock.Advance(TimeSpan.FromMinutes(5)); Assert.Equal(SessionError.NotFound, f.Manager.Join(f.Creator.PairingCode).Error); Assert.Equal(SessionError.NotFound, f.Manager.Approve(f.Creator.Session!.SessionId, f.Creator.IssuedCredential!.ParticipantId, f.Join.IssuedCredential!.ParticipantId, f.Creator.IssuedCredential.Credential, true).Error); }
    [Theory]
    [InlineData(300)]
    [InlineData(310)]
    public void Code_expiration_precedes_approval_timeout_and_revokes_both_credentials(int seconds)
    { var f = NewFixture(); f.Clock.Advance(TimeSpan.FromSeconds(290)); var j = f.Manager.Join(f.Creator.PairingCode); Assert.True(j.Succeeded); f.Clock.Advance(TimeSpan.FromSeconds(seconds - 290)); Assert.Equal(SessionError.NotFound, f.Manager.Approve(f.Creator.Session!.SessionId, f.Creator.IssuedCredential!.ParticipantId, j.IssuedCredential!.ParticipantId, f.Creator.IssuedCredential.Credential, true).Error); Assert.Equal(SessionError.NotFound, f.Manager.Validate(f.Creator.Session.SessionId, f.Creator.IssuedCredential.ParticipantId, f.Creator.IssuedCredential.Credential).Error); Assert.Equal(SessionError.NotFound, f.Manager.Validate(j.Session!.SessionId, j.IssuedCredential!.ParticipantId, j.IssuedCredential.Credential).Error); }
    [Fact]
    public void Approval_immediately_before_code_expiry_survives_original_deadline()
    { var f = NewFixture(); f.Clock.Advance(TimeSpan.FromSeconds(290)); var j = f.Manager.Join(f.Creator.PairingCode); f.Clock.Advance(TimeSpan.FromSeconds(9) + TimeSpan.FromMilliseconds(999)); var c = f.Creator.IssuedCredential!; Assert.True(f.Manager.Approve(c.SessionId, c.ParticipantId, j.IssuedCredential!.ParticipantId, c.Credential, true).Succeeded); f.Clock.Advance(TimeSpan.FromSeconds(1)); Assert.True(f.Manager.Validate(c.SessionId, c.ParticipantId, c.Credential).Succeeded); }
    [Fact]
    public void Closed_snapshot_preserves_participant_ids_while_credentials_are_revoked()
    { var f = NewFixture(); var c = f.Creator.IssuedCredential!; var j = f.Join.IssuedCredential!; var closed = f.Manager.Close(c.SessionId, c.ParticipantId, c.Credential); Assert.True(closed.Succeeded); Assert.Equal(c.ParticipantId, closed.Session!.Creator.ParticipantId); Assert.Equal(j.ParticipantId, closed.Session.Joiner!.ParticipantId); Assert.Equal(SessionError.NotFound, f.Manager.Validate(c.SessionId, c.ParticipantId, c.Credential).Error); Assert.Equal(SessionError.NotFound, f.Manager.Validate(j.SessionId, j.ParticipantId, j.Credential).Error); }
    [Fact]
    public void Connection_timeout_at_boundary_invalidates_credentials()
    { var f = NewFixture(); var c = f.Creator.IssuedCredential!; var j = f.Join.IssuedCredential!; f.Manager.Approve(c.SessionId, c.ParticipantId, j.ParticipantId, c.Credential, true); f.Clock.Advance(TimeSpan.FromSeconds(30)); Assert.Equal(SessionError.NotFound, f.Manager.Connect(c.SessionId, j.ParticipantId, j.Credential).Error); Assert.Equal(SessionError.NotFound, f.Manager.Validate(c.SessionId, c.ParticipantId, c.Credential).Error); }
    [Fact]
    public void Inactivity_expires_session_and_cleanup_releases_capacity()
    { var clock = new Clock(Start); var manager = new InMemorySessionManager(new(TimeSpan.FromMinutes(5), TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(15), 1, 3), clock, new Code(), new CryptographicCredentialService()); var creator = manager.Create(); clock.Advance(TimeSpan.FromMinutes(15)); Assert.Equal(1, manager.CleanupExpiredSessions()); Assert.True(manager.Create().Succeeded); Assert.Equal(SessionError.NotFound, manager.Validate(creator.Session!.SessionId, creator.IssuedCredential!.ParticipantId, creator.IssuedCredential.Credential).Error); }
    [Fact]
    public void Read_only_checks_and_invalid_credentials_do_not_extend_inactivity()
    { var f = NewFixture(); var c = f.Creator.IssuedCredential!; var j = f.Join.IssuedCredential!; f.Manager.Approve(c.SessionId, c.ParticipantId, j.ParticipantId, c.Credential, true); f.Manager.Connect(c.SessionId, j.ParticipantId, j.Credential); f.Manager.Connect(c.SessionId, c.ParticipantId, c.Credential); f.Clock.Advance(TimeSpan.FromMinutes(14)); Assert.True(f.Manager.Validate(c.SessionId, c.ParticipantId, c.Credential).Succeeded); Assert.Equal(SessionError.Unauthorized, f.Manager.Close(c.SessionId, c.ParticipantId, "invalid").Error); f.Clock.Advance(TimeSpan.FromMinutes(1)); Assert.Equal(SessionError.NotFound, f.Manager.Validate(c.SessionId, c.ParticipantId, c.Credential).Error); }
    [Fact]
    public void Closure_is_authorized_terminal_and_credentials_are_revoked()
    { var f = NewFixture(); var id = f.Creator.Session!.SessionId; var creator = f.Creator.IssuedCredential!; Assert.Equal(SessionError.Unauthorized, f.Manager.Close(id, Guid.NewGuid(), creator.Credential).Error); Assert.True(f.Manager.Close(id, creator.ParticipantId, creator.Credential).Succeeded); Assert.Equal(SessionError.NotFound, f.Manager.Validate(id, creator.ParticipantId, creator.Credential).Error); Assert.Equal(SessionError.NotFound, f.Manager.Close(id, creator.ParticipantId, creator.Credential).Error); }
    [Fact]
    public async Task Concurrent_connect_and_termination_never_resurrects_session()
    { var f = NewFixture(); var c = f.Creator.IssuedCredential!; var j = f.Join.IssuedCredential!; f.Manager.Approve(c.SessionId, c.ParticipantId, j.ParticipantId, c.Credential, true); var tasks = Enumerable.Range(0, 2).Select(i => Task.Run(() => i == 0 ? f.Manager.Connect(c.SessionId, c.ParticipantId, c.Credential) : f.Manager.Close(c.SessionId, c.ParticipantId, c.Credential))); await Task.WhenAll(tasks); Assert.Equal(SessionError.NotFound, f.Manager.Validate(c.SessionId, c.ParticipantId, c.Credential).Error); }

    private sealed record Fixture(InMemorySessionManager Manager, Clock Clock, SessionOperationResult Creator, SessionOperationResult Join);
    private sealed class Clock(DateTimeOffset now) : TimeProvider { private DateTimeOffset _now = now; public override DateTimeOffset GetUtcNow() => _now; public void Advance(TimeSpan d) => _now += d; }
    private sealed class Code : IPairingCodeGenerator { public string Generate() => "445566"; }
}
