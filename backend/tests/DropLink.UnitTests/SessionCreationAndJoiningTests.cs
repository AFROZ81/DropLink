using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Xunit;

namespace DropLink.UnitTests;

public sealed class SessionCreationAndJoiningTests
{
    private static readonly DateTimeOffset Now = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static InMemorySessionManager Manager(SequenceCodes codes, int capacity = 20) => new(new(TimeSpan.FromMinutes(5), TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(15), capacity, 3), new Clock(Now), codes, new CryptographicCredentialService());
    private static byte[] Decode(string value) => Convert.FromBase64String(value.Replace('-', '+').Replace('_', '/') + "=");

    [Fact]
    public void Create_returns_waiting_session_and_six_digit_code_with_leading_zero()
    {
        var result = Manager(new("000007")).Create();
        Assert.True(result.Succeeded); Assert.Equal("000007", result.PairingCode); Assert.Equal(SessionStatus.WaitingForPeer, result.Session!.Status);
        Assert.Equal(Now, result.Session.CreatedAt); Assert.Equal(Now.AddMinutes(5), result.Session.PairingCodeExpiresAt);
        Assert.Equal(ParticipantPermission.Approved, result.Session.Creator.Permission);
        Assert.NotNull(result.IssuedCredential);
    }

    [Fact]
    public void Create_retries_collision_and_never_duplicates_active_codes()
    {
        var manager = Manager(new("123456", "123456", "654321"));
        Assert.Equal("123456", manager.Create().PairingCode); Assert.Equal("654321", manager.Create().PairingCode);
    }

    [Fact]
    public void Create_fails_after_bounded_collisions_and_enforces_capacity()
    {
        var manager = Manager(new("111111", "111111", "111111"));
        Assert.True(manager.Create().Succeeded); Assert.Equal(SessionError.CodeUnavailable, manager.Create().Error);
        var limited = Manager(new("222222"), 1); Assert.True(limited.Create().Succeeded); Assert.Equal(SessionError.CapacityReached, limited.Create().Error);
    }

    [Fact]
    public void Join_reserves_pending_slot_and_issues_separate_pending_credential()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        Assert.True(join.Succeeded); Assert.Equal(SessionStatus.AwaitingApproval, join.Session!.Status);
        Assert.Equal(ParticipantPermission.Pending, join.Session.Joiner!.Permission);
        Assert.NotEqual(creator.IssuedCredential!.Credential, join.IssuedCredential!.Credential);
        Assert.Equal(Now.AddSeconds(60), join.Session.ApprovalDeadline);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("12345")]
    [InlineData("１２３４５６")]
    [InlineData("12345x")]
    public void Join_rejects_invalid_codes(string? code) => Assert.Equal(SessionError.NotFound, Manager(new("123456")).Join(code).Error);

    [Fact]
    public void Join_rejects_expired_code_at_exact_deadline()
    {
        var clock = new Clock(Now); var manager = new InMemorySessionManager(SessionOptions.Default, clock, new SequenceCodes("123456"), new CryptographicCredentialService());
        var created = manager.Create(); clock.Advance(TimeSpan.FromMinutes(5));
        Assert.Equal(SessionError.NotFound, manager.Join(created.PairingCode).Error);
    }

    [Fact]
    public async Task Concurrent_join_attempts_reserve_exactly_one_pending_participant()
    {
        var manager = Manager(new("123456"));
        var creator = manager.Create();
        using var start = new ManualResetEventSlim();
        using var ready = new CountdownEvent(2);
        var attempts = Enumerable.Range(0, 2).Select(_ => Task.Run(() =>
        {
            ready.Signal();
            start.Wait(TestContext.Current.CancellationToken);
            return manager.Join("123456");
        }, TestContext.Current.CancellationToken)).ToArray();

        Assert.True(ready.Wait(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken));
        start.Set();
        var results = await Task.WhenAll(attempts);

        var winner = Assert.Single(results, result => result.Succeeded);
        var unavailable = Assert.Single(results, result => !result.Succeeded);
        Assert.Equal(SessionError.Conflict, unavailable.Error);
        Assert.Null(unavailable.IssuedCredential);
        Assert.NotEqual(creator.IssuedCredential!.ParticipantId, winner.IssuedCredential!.ParticipantId);
        var final = manager.ReadStatus(creator.Session!.SessionId, creator.IssuedCredential.ParticipantId, creator.IssuedCredential.Credential);
        Assert.True(final.Succeeded);
        Assert.Equal(SessionStatus.AwaitingApproval, final.Session!.Status);
        Assert.Equal(winner.IssuedCredential.ParticipantId, final.Session.Joiner!.ParticipantId);
        Assert.Equal(ParticipantPermission.Pending, final.Session.Joiner.Permission);
    }

    [Fact]
    public void Credentials_are_isolated_between_creator_and_joiner()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        Assert.Equal(SessionError.Unauthorized, manager.Validate(creator.Session!.SessionId, creator.IssuedCredential!.ParticipantId, join.IssuedCredential!.Credential).Error);
        Assert.Equal(SessionError.Unauthorized, manager.Validate(join.Session!.SessionId, join.IssuedCredential.ParticipantId, creator.IssuedCredential.Credential).Error);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not-a-token")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")]
    public void Malformed_credentials_are_rejected(string? credential)
    {
        var manager = Manager(new("123456")); var created = manager.Create();
        Assert.Equal(SessionError.Unauthorized, manager.Validate(created.Session!.SessionId, created.IssuedCredential!.ParticipantId, credential).Error);
    }

    [Fact]
    public void Noncanonical_base64url_credential_is_rejected()
    {
        var manager = Manager(new("123456")); var created = manager.Create();
        var issued = created.IssuedCredential!;
        Assert.True(manager.Validate(created.Session!.SessionId, issued.ParticipantId, issued.Credential).Succeeded);
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        var lastIndex = alphabet.IndexOf(issued.Credential[^1]);
        var alternate = issued.Credential[..^1] + alphabet[lastIndex | 1];
        Assert.NotEqual(issued.Credential, alternate);
        Assert.Equal(Decode(issued.Credential), Decode(alternate));
        Assert.Equal(SessionError.Unauthorized, manager.Validate(created.Session.SessionId, issued.ParticipantId, alternate).Error);
    }

    [Fact]
    public void Credential_from_another_session_and_diagnostic_strings_do_not_disclose_secrets()
    {
        var manager = Manager(new("123456", "654321")); var first = manager.Create(); var second = manager.Create(); var raw = first.IssuedCredential!.Credential;
        Assert.Equal(SessionError.Unauthorized, manager.Validate(second.Session!.SessionId, second.IssuedCredential!.ParticipantId, raw).Error);
        Assert.DoesNotContain(raw, first.IssuedCredential.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(first.PairingCode!, first.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Stale_approval_cannot_approve_a_replacement_pending_participant()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var oldJoin = manager.Join("123456");
        Assert.True(manager.Approve(creator.Session!.SessionId, creator.IssuedCredential!.ParticipantId, oldJoin.IssuedCredential!.ParticipantId, creator.IssuedCredential.Credential, false).Succeeded);
        var replacement = manager.Join("123456");
        Assert.Equal(SessionError.InvalidState, manager.Approve(creator.Session.SessionId, creator.IssuedCredential.ParticipantId, oldJoin.IssuedCredential.ParticipantId, creator.IssuedCredential.Credential, true).Error);
        Assert.Equal(ParticipantPermission.Pending, replacement.Session!.Joiner!.Permission);
    }

    [Fact]
    public void Creator_approval_promotes_joiner_invalidates_code_and_rejects_replay()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        var approved = manager.Approve(creator.Session!.SessionId, creator.IssuedCredential!.ParticipantId, join.IssuedCredential!.ParticipantId, creator.IssuedCredential.Credential, true);
        Assert.True(approved.Succeeded); Assert.Equal(SessionStatus.Connecting, approved.Session!.Status); Assert.Equal(ParticipantPermission.Approved, approved.Session.Joiner!.Permission);
        Assert.Equal(SessionError.NotFound, manager.Join("123456").Error);
        Assert.Equal(SessionError.InvalidState, manager.Approve(creator.Session.SessionId, creator.IssuedCredential.ParticipantId, join.IssuedCredential.ParticipantId, creator.IssuedCredential.Credential, true).Error);
    }

    [Fact]
    public void Only_creator_can_approve_and_only_pending_joiner_can_withdraw()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        Assert.Equal(SessionError.Unauthorized, manager.Approve(creator.Session!.SessionId, join.IssuedCredential!.ParticipantId, join.IssuedCredential.ParticipantId, join.IssuedCredential.Credential, true).Error);
        Assert.Equal(SessionError.Unauthorized, manager.Withdraw(join.Session!.SessionId, creator.IssuedCredential!.ParticipantId, creator.IssuedCredential.Credential).Error);
        Assert.True(manager.Withdraw(join.Session.SessionId, join.IssuedCredential.ParticipantId, join.IssuedCredential.Credential).Succeeded);
        Assert.Equal(SessionError.Unauthorized, manager.Validate(join.Session.SessionId, join.IssuedCredential.ParticipantId, join.IssuedCredential.Credential).Error);
        Assert.True(manager.Join("123456").Succeeded);
    }

    [Fact]
    public void Approved_joiner_cannot_withdraw_after_creator_approval_and_state_is_unchanged()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        Assert.True(manager.Approve(creator.Session!.SessionId, creator.IssuedCredential!.ParticipantId,
            join.IssuedCredential!.ParticipantId, creator.IssuedCredential.Credential, true).Succeeded);

        var rejected = manager.Withdraw(join.Session!.SessionId, join.IssuedCredential!.ParticipantId, join.IssuedCredential.Credential);
        var final = manager.ReadStatus(creator.Session.SessionId, creator.IssuedCredential.ParticipantId, creator.IssuedCredential.Credential);

        Assert.Equal(SessionError.Unauthorized, rejected.Error);
        Assert.True(final.Succeeded);
        Assert.Equal(SessionStatus.Connecting, final.Session!.Status);
        Assert.Equal(ParticipantPermission.Approved, final.Session.Joiner!.Permission);
        Assert.Equal(join.IssuedCredential.ParticipantId, final.Session.Joiner.ParticipantId);
    }

    [Fact]
    public void Rejection_revokes_pending_credential_and_preserves_code_deadline()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        var deadline = creator.Session!.PairingCodeExpiresAt;
        Assert.True(manager.Approve(creator.Session.SessionId, creator.IssuedCredential!.ParticipantId, join.IssuedCredential!.ParticipantId, creator.IssuedCredential.Credential, false).Succeeded);
        Assert.Equal(SessionError.Unauthorized, manager.Validate(join.Session!.SessionId, join.IssuedCredential.ParticipantId, join.IssuedCredential.Credential).Error);
        Assert.Equal(deadline, manager.Join("123456").Session!.PairingCodeExpiresAt);
    }

    [Fact]
    public async Task Conflicting_approval_rejection_and_withdrawal_have_one_winner()
    {
        var manager = Manager(new("123456")); var creator = manager.Create(); var join = manager.Join("123456");
        var actions = new Func<SessionOperationResult>[]
        {
            ()=>manager.Approve(creator.Session!.SessionId,creator.IssuedCredential!.ParticipantId,join.IssuedCredential!.ParticipantId,creator.IssuedCredential.Credential,true),
            ()=>manager.Approve(creator.Session!.SessionId,creator.IssuedCredential!.ParticipantId,join.IssuedCredential!.ParticipantId,creator.IssuedCredential.Credential,false),
            ()=>manager.Withdraw(join.Session!.SessionId,join.IssuedCredential!.ParticipantId,join.IssuedCredential.Credential)
        };
        var results = await Task.WhenAll(actions.Select(action => Task.Run(action)));
        Assert.Single(results, r => r.Succeeded);
    }

    private sealed class SequenceCodes(params string[] values) : IPairingCodeGenerator
    { private int _index; public string Generate() => values[Math.Min(_index++, values.Length - 1)]; }
    private sealed class Clock(DateTimeOffset current) : TimeProvider
    { private DateTimeOffset _now = current; public override DateTimeOffset GetUtcNow() => _now; public void Advance(TimeSpan span) => _now += span; }
}
