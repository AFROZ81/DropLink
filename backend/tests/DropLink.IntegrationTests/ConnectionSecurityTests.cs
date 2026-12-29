using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class ConnectionSecurityTests
{
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false
    };

    [Fact]
    public async Task Ticket_endpoint_requires_session_credentials_and_allows_creator_and_pending_joiner()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);
        var creator = await CreateSession(client);
        var other = await CreateSession(client);
        var joiner = await JoinSession(client, creator.SessionId, creator.PairingCode);

        using var unauthorized = await RequestTicket(client, creator.SessionId, null);
        using var crossSession = await RequestTicket(client, other.SessionId, creator.Credential);
        using var creatorTicket = await RequestTicket(client, creator.SessionId, creator.Credential);
        using var joinerTicket = await RequestTicket(client, joiner.SessionId, joiner.Credential);

        Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, crossSession.StatusCode);
        Assert.Equal(HttpStatusCode.OK, creatorTicket.StatusCode);
        Assert.Equal("no-store", creatorTicket.Headers.CacheControl!.ToString());
        Assert.Equal(HttpStatusCode.OK, joinerTicket.StatusCode);
        Assert.StartsWith("application/json", joinerTicket.Content.Headers.ContentType!.ToString(), StringComparison.OrdinalIgnoreCase);
        var responseText = await joinerTicket.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);
        Assert.DoesNotContain(joiner.Credential, responseText, StringComparison.Ordinal);
        Assert.DoesNotContain("verifier", responseText, StringComparison.OrdinalIgnoreCase);
        var ticket = JsonSerializer.Deserialize<TicketResponse>(responseText, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        Assert.NotNull(ticket);
        Assert.Equal(43, ticket.Ticket.Length);
        Assert.All(ticket.Ticket, character => Assert.True(char.IsAsciiLetterOrDigit(character) || character is '-' or '_'));
        Assert.True(ticket.ExpiresAt > DateTimeOffset.UtcNow);
    }

    [Fact]
    public async Task Untrusted_websocket_origin_is_rejected_without_consuming_ticket()
    {
        const string trustedOrigin = "https://client.example";
        using var factory = CreateFactory(trustedOrigin);
        using var client = factory.CreateClient(ClientOptions);
        var participant = await CreateSession(client);
        var ticket = await IssueTicket(client, participant);

        var untrusted = await Assert.ThrowsAsync<InvalidOperationException>(() => Connect(factory, "https://attacker.example", participant.SessionId, ticket.Ticket));
        Assert.Contains("status code: 403", untrusted.Message, StringComparison.OrdinalIgnoreCase);
        var registry = factory.Services.GetRequiredService<ParticipantConnectionRegistry>();
        Assert.False(registry.TryGet(participant.SessionId, participant.ParticipantId, out _));

        using var socket = await Connect(factory, trustedOrigin, participant.SessionId, ticket.Ticket);
        Assert.Equal(WebSocketState.Open, socket.State);
        var manager = factory.Services.GetRequiredService<ISessionManager>();
        Assert.Equal(SessionStatus.WaitingForPeer, manager.ReadStatus(participant.SessionId, participant.ParticipantId, participant.Credential).Session?.Status);
        await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "test complete", TestContext.Current.CancellationToken);
        var replay = await Assert.ThrowsAsync<InvalidOperationException>(() => Connect(factory, trustedOrigin, participant.SessionId, ticket.Ticket));
        Assert.Contains("status code: 401", replay.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Ticket_expiry_at_deadline_is_rejected_and_ticket_cannot_be_reused()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var first = CreateParticipant(manager);
        var second = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(1, clock, manager);

        var justBeforeExpiry = tickets.Issue(manager.Authenticate(first.SessionId, first.Credential)!).Ticket!;
        clock.Advance(TimeSpan.FromSeconds(29));
        Assert.Equal(first.ParticipantId, tickets.Consume(first.SessionId, justBeforeExpiry.Value)?.ParticipantId);
        Assert.Null(tickets.Consume(first.SessionId, justBeforeExpiry.Value));

        var atDeadline = tickets.Issue(manager.Authenticate(first.SessionId, first.Credential)!).Ticket!;
        clock.Advance(TimeSpan.FromSeconds(30));
        Assert.Null(tickets.Consume(first.SessionId, atDeadline.Value));
        Assert.Null(tickets.Consume(first.SessionId, atDeadline.Value));
        Assert.Equal(0, tickets.ActiveCount);

        var afterCapacityRelease = tickets.Issue(manager.Authenticate(second.SessionId, second.Credential)!);
        Assert.True(afterCapacityRelease.Succeeded);
    }

    [Fact]
    public async Task Anonymous_websocket_connection_is_rejected()
    {
        using var factory = CreateFactory("https://client.example");
        using var http = factory.CreateClient(ClientOptions);
        var participant = await CreateSession(http);
        var client = factory.Server.CreateWebSocketClient();
        client.ConfigureRequest = request => request.Headers["Origin"] = "https://client.example";

        var rejected = await Assert.ThrowsAsync<InvalidOperationException>(() => client.ConnectAsync(
            new Uri($"ws://localhost/hubs/session?sessionId={participant.SessionId:D}&access_token={Uri.EscapeDataString(participant.Credential)}"), TestContext.Current.CancellationToken));
        Assert.Contains("status code: 401", rejected.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Hub_transport_accepts_only_websockets_and_the_ticket_is_not_consumed_by_negotiation()
    {
        using var factory = CreateFactory("https://client.example");
        using var client = factory.CreateClient(ClientOptions);
        var participant = await CreateSession(client);
        var ticket = await IssueTicket(client, participant);

        using var negotiate = await client.PostAsync("/hubs/session/negotiate?negotiateVersion=1&access_token=" + ticket.Ticket,
            null, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, negotiate.StatusCode);

        using var socket = await Connect(factory, "https://client.example", participant.SessionId, ticket.Ticket);
        Assert.Equal(WebSocketState.Open, socket.State);
    }

    [Fact]
    public void Ticket_store_enforces_replacement_expiry_revocation_single_use_and_capacity()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var first = CreateParticipant(manager);
        var second = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(1, clock, manager);
        var firstParticipant = manager.Authenticate(first.SessionId, first.Credential)!;
        var issued = tickets.Issue(firstParticipant);
        Assert.True(issued.Succeeded);
        Assert.Equal(clock.GetUtcNow() + TimeSpan.FromSeconds(30), issued.Ticket!.ExpiresAt);
        Assert.DoesNotContain(issued.Ticket.Value, issued.Ticket.ToString(), StringComparison.Ordinal);
        Assert.Equal(ConnectionTicketIssueError.CapacityReached, tickets.Issue(manager.Authenticate(second.SessionId, second.Credential)!).Error);

        var replacement = tickets.Issue(firstParticipant);
        Assert.True(replacement.Succeeded);
        Assert.Null(tickets.Consume(first.SessionId, issued.Ticket!.Value));
        Assert.Null(tickets.Consume(Guid.NewGuid(), replacement.Ticket!.Value));
        var authenticated = tickets.Consume(first.SessionId, replacement.Ticket.Value);
        Assert.Equal(first.ParticipantId, authenticated?.ParticipantId);
        Assert.Null(tickets.Consume(first.SessionId, replacement.Ticket.Value));

        var expiring = tickets.Issue(firstParticipant).Ticket!;
        clock.Advance(TimeSpan.FromSeconds(31));
        Assert.Null(tickets.Consume(first.SessionId, expiring.Value));
        Assert.Equal(0, tickets.ActiveCount);

        clock.Advance(TimeSpan.FromMinutes(1));
        var freshParticipant = manager.Authenticate(second.SessionId, second.Credential)!;
        var sessionRevoked = tickets.Issue(freshParticipant).Ticket!;
        Assert.Equal(1, tickets.RevokeSession(second.SessionId));
        Assert.Null(tickets.Consume(second.SessionId, sessionRevoked.Value));
        var revoked = tickets.Issue(freshParticipant).Ticket!;
        Assert.True(manager.Close(second.SessionId, second.ParticipantId, second.Credential).Succeeded);
        Assert.Equal(1, tickets.CleanupExpired());
        Assert.Null(tickets.Consume(second.SessionId, revoked.Value));
    }

    [Fact]
    public async Task Concurrent_ticket_consumption_succeeds_exactly_once_and_malformed_tickets_fail()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var participant = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        var issued = tickets.Issue(manager.Authenticate(participant.SessionId, participant.Credential)!).Ticket!;

        Assert.Null(tickets.Consume(participant.SessionId, "not-a-ticket"));
        var results = await Task.WhenAll(Enumerable.Range(0, 16)
            .Select(_ => Task.Run(() => tickets.Consume(participant.SessionId, issued.Value), TestContext.Current.CancellationToken)));
        Assert.Single(results, result => result is not null);
    }

    [Fact]
    public void Failed_replacement_preserves_previous_ticket_when_capacity_is_full()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var first = CreateParticipant(manager);
        var second = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(1, clock, manager);
        var previous = tickets.Issue(manager.Authenticate(first.SessionId, first.Credential)!).Ticket!;
        Assert.Equal(ConnectionTicketIssueError.CapacityReached,
            tickets.Issue(manager.Authenticate(second.SessionId, second.Credential)!).Error);
        Assert.Equal(first.ParticipantId, tickets.Consume(first.SessionId, previous.Value)?.ParticipantId);
    }

    [Fact]
    public async Task Concurrent_ticket_issuance_and_consumption_remain_serialized()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var participant = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        var identity = manager.Authenticate(participant.SessionId, participant.Credential)!;

        var outcomes = await Task.WhenAll(Enumerable.Range(0, 32).Select(ignoredIndex => Task.Run(() =>
        {
            var issued = tickets.Issue(identity);
            if (!issued.Succeeded) return false;
            // Replacement may win before this consumer; either serialized outcome is valid.
            tickets.Consume(participant.SessionId, issued.Ticket!.Value);
            return true;
        }, TestContext.Current.CancellationToken)));

        Assert.All(outcomes, Assert.True);
        Assert.Equal(0, tickets.ActiveCount);
    }

    [Fact]
    public async Task Concurrent_ticket_issuance_and_session_close_never_authorize_after_close()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var participant = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        var identity = manager.Authenticate(participant.SessionId, participant.Credential)!;

        var issueTask = Task.Run(() => tickets.Issue(identity), TestContext.Current.CancellationToken);
        var closeTask = Task.Run(() => manager.Close(participant.SessionId, participant.ParticipantId, participant.Credential), TestContext.Current.CancellationToken);
        var issued = await issueTask;
        await closeTask;
        Assert.True(issued.Succeeded || issued.Error == ConnectionTicketIssueError.Unauthorized);
        if (issued.Succeeded) Assert.Null(tickets.Consume(participant.SessionId, issued.Ticket!.Value));
        Assert.True(manager.ReadStatus(participant.SessionId, participant.ParticipantId, participant.Credential).Error is SessionError.NotFound or SessionError.Unauthorized);
    }

    [Fact]
    public void Recovery_ticket_issuance_is_bounded_per_participant_and_does_not_refresh_inactivity()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, joiner) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(4, clock, manager);
        var creatorIdentity = manager.Authenticate(creator.SessionId, creator.Credential)!;
        var firstInitial = tickets.Issue(creatorIdentity).Ticket!;
        Assert.Equal(creator.ParticipantId, tickets.Consume(creator.SessionId, firstInitial.Value)?.ParticipantId);
        var before = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;

        Assert.Equal(ConnectionTicketIssueError.Unavailable, tickets.Issue(creatorIdentity).Error);
        var recovery = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        ConnectionTicket? lastIssued = null;
        for (var i = 0; i < 6; i++)
        {
            var issued = tickets.Issue(creatorIdentity, recovery);
            Assert.True(issued.Succeeded);
            if (i == 0) continue; // Simulate the first successful response being lost to the caller.
            if (lastIssued is not null) Assert.Null(tickets.Consume(creator.SessionId, lastIssued.Value));
            lastIssued = issued.Ticket;
        }

        Assert.Equal(ConnectionTicketIssueError.Unavailable, tickets.Issue(creatorIdentity, recovery).Error);
        var after = manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        Assert.Equal(0, after.Recovery!.CreatorTicketIssuancesRemaining);
        Assert.Equal(7, after.Revision - before.Revision); // One cycle start plus six committed ticket issuances.
        Assert.Equal(before.LastActivityAt, after.LastActivityAt);
        Assert.Equal(SessionStatus.Connected, after.Status);
        Assert.Equal(SessionTransportStatus.Ready, after.Transport!.Status);
        Assert.Equal(creator.ParticipantId, tickets.Consume(creator.SessionId, lastIssued!.Value)?.ParticipantId);
        Assert.Equal(before.LastActivityAt, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.LastActivityAt);
        Assert.Equal(6, manager.ReadRecoveryState(creator.SessionId, joiner.ParticipantId, joiner.Credential).Session!.Recovery!.JoinerTicketIssuancesRemaining);
        Assert.NotEqual(Guid.Empty, recovery);
    }

    [Fact]
    public void Recovery_ticket_budgets_are_independent_and_failed_capacity_does_not_consume_budget()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, joiner) = CreateConnectedParticipants(manager);
        var other = CreateParticipant(manager);
        var tickets = new InMemoryConnectionTicketStore(1, clock, manager);
        var otherTicket = tickets.Issue(manager.Authenticate(other.SessionId, other.Credential)!).Ticket!;
        var recovery = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);

        Assert.Equal(ConnectionTicketIssueError.CapacityReached, tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!, recovery).Error);
        var state = manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        Assert.Equal(6, state.Recovery!.CreatorTicketIssuancesRemaining);

        var replacement = new InMemoryConnectionTicketStore(2, clock, manager);
        Assert.True(replacement.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!, recovery).Succeeded);
        Assert.True(replacement.Issue(manager.Authenticate(joiner.SessionId, joiner.Credential)!, recovery).Succeeded);
        state = manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        Assert.Equal(5, state.Recovery!.CreatorTicketIssuancesRemaining);
        Assert.Equal(5, state.Recovery.JoinerTicketIssuancesRemaining);
        Assert.Equal(other.ParticipantId, tickets.Consume(other.SessionId, otherTicket.Value)?.ParticipantId);
    }

    [Fact]
    public void Recovery_ticket_is_bound_to_active_cycle_and_expires_at_cycle_deadline()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, _) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        var firstCycle = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        var firstTicket = tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!, firstCycle).Ticket!;
        Assert.False(manager.CompleteRecovery(creator.SessionId, creator.ParticipantId, creator.Credential, firstCycle, exhausted: false).Succeeded);
        Assert.Equal(RecoveryCycleStatus.Active, manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Recovery!.Status);
        Assert.True(manager.CompleteRecovery(creator.SessionId, creator.ParticipantId, creator.Credential, firstCycle, exhausted: true).Succeeded);
        Assert.Equal(ConnectionTicketIssueError.Unavailable, tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!, firstCycle).Error);
        Assert.Equal(1, tickets.CleanupExpired());
        Assert.Null(tickets.Consume(creator.SessionId, firstTicket.Value));

        clock.Advance(TimeSpan.FromSeconds(30));
        var secondCycle = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        Assert.NotEqual(firstCycle, secondCycle);
        clock.Advance(TimeSpan.FromSeconds(100));
        var expiring = tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!, secondCycle).Ticket!;
        Assert.Equal(clock.GetUtcNow() + TimeSpan.FromSeconds(20), expiring.ExpiresAt);
        clock.Advance(TimeSpan.FromSeconds(20));
        Assert.Null(tickets.Consume(creator.SessionId, expiring.Value));
        Assert.Equal(RecoveryCycleStatus.Exhausted, manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Recovery!.Status);
    }

    [Fact]
    public async Task Concurrent_recovery_ticket_issuance_never_exceeds_six_commits()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, _) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(8, clock, manager);
        var cycleId = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        var identity = manager.Authenticate(creator.SessionId, creator.Credential)!;

        var results = await Task.WhenAll(Enumerable.Range(0, 24).Select(_ => Task.Run(() =>
        {
            var issued = tickets.Issue(identity, cycleId);
            var consumedParticipantId = issued.Ticket is { } ticket
                ? tickets.Consume(creator.SessionId, ticket.Value)?.ParticipantId
                : null;
            return (issued.Succeeded, ConsumedParticipantId: consumedParticipantId);
        }, TestContext.Current.CancellationToken)));

        Assert.Equal(6, results.Count(result => result.Succeeded));
        Assert.All(results.Where(result => result.ConsumedParticipantId is not null), result => Assert.Equal(creator.ParticipantId, result.ConsumedParticipantId));
        Assert.Equal(0, manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Recovery!.CreatorTicketIssuancesRemaining);
    }

    [Fact]
    public async Task Concurrent_recovery_issuance_and_exhaustion_never_consumes_a_ticket_after_exhaustion()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, _) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(4, clock, manager);
        var cycleId = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        var identity = manager.Authenticate(creator.SessionId, creator.Credential)!;

        var issue = Task.Run(() => tickets.Issue(identity), TestContext.Current.CancellationToken);
        var exhaust = Task.Run(() => manager.CompleteRecovery(creator.SessionId, creator.ParticipantId, creator.Credential, cycleId, exhausted: true), TestContext.Current.CancellationToken);
        var issued = await issue;
        Assert.True((await exhaust).Succeeded);

        if (issued.Succeeded) Assert.Null(tickets.Consume(creator.SessionId, issued.Ticket!.Value));
        Assert.Equal(SessionStatus.Connected, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Status);
        Assert.Equal(RecoveryCycleStatus.Exhausted, manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Recovery!.Status);
    }

    [Fact]
    public async Task Concurrent_recovery_issuance_and_session_close_fail_safely()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, _) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        var identity = manager.Authenticate(creator.SessionId, creator.Credential)!;

        var issue = Task.Run(() => tickets.Issue(identity), TestContext.Current.CancellationToken);
        var close = Task.Run(() => manager.Close(creator.SessionId, creator.ParticipantId, creator.Credential), TestContext.Current.CancellationToken);
        var issued = await issue;
        Assert.True((await close).Succeeded);

        Assert.True(issued.Succeeded || issued.Error is ConnectionTicketIssueError.Unavailable or ConnectionTicketIssueError.Unauthorized);
        if (issued.Succeeded) Assert.Null(tickets.Consume(creator.SessionId, issued.Ticket!.Value));
        Assert.Equal(SessionError.NotFound, manager.ReadRecoveryState(creator.SessionId, creator.ParticipantId, creator.Credential).Error);
    }

    [Fact]
    public async Task Recovery_ticket_issuance_remains_valid_after_former_session_inactivity_deadline()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, _) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        clock.Advance(TimeSpan.FromMinutes(15));
        var cycleId = StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);
        var identity = manager.Authenticate(creator.SessionId, creator.Credential)!;

        var issue = Task.Run(() => tickets.Issue(identity, cycleId), TestContext.Current.CancellationToken);
        var cleanup = Task.Run(manager.CleanupExpiredSessions, TestContext.Current.CancellationToken);
        var result = await issue;
        await cleanup;

        Assert.True(result.Succeeded);
        Assert.Equal(1, tickets.ActiveCount);
        Assert.Equal(SessionStatus.Connected, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Status);
    }

    [Fact]
    public void Initial_connecting_ticket_remains_valid_only_for_initial_establishment()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var creator = CreateParticipant(manager);
        var joinResult = manager.Join(creator.PairingCode);
        var joinerCredential = joinResult.IssuedCredential!;
        var joiner = new ParticipantData(joinerCredential.SessionId, joinerCredential.ParticipantId, joinerCredential.Credential, creator.PairingCode);
        Assert.True(manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true).Succeeded);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        var initial = tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!).Ticket!;
        Assert.Equal(creator.ParticipantId, tickets.Consume(creator.SessionId, initial.Value)?.ParticipantId);

        var unusedInitial = tickets.Issue(manager.Authenticate(joiner.SessionId, joiner.Credential)!).Ticket!;
        Assert.True(manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential).Succeeded);
        Assert.True(manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential).Succeeded);
        Assert.Equal(joiner.ParticipantId, tickets.Consume(joiner.SessionId, unusedInitial.Value)?.ParticipantId);
        Assert.Equal(ConnectionTicketIssueError.Unavailable, tickets.Issue(manager.Authenticate(joiner.SessionId, joiner.Credential)!).Error);
    }

    [Fact]
    public void Unconsumed_initial_ticket_cannot_bypass_a_started_recovery_cycle()
    {
        var clock = new TestClock();
        var manager = CreateManager(clock);
        var (creator, _) = CreateConnectedParticipants(manager);
        var tickets = new InMemoryConnectionTicketStore(2, clock, manager);
        var initial = tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!).Ticket!;
        StartRecovery(manager, creator, RecoveryPurpose.SignalROnly);

        Assert.Null(tickets.Consume(creator.SessionId, initial.Value));
        Assert.Equal(ConnectionTicketIssueError.Unavailable, tickets.Issue(manager.Authenticate(creator.SessionId, creator.Credential)!).Error);
    }

    [Fact]
    public void Connection_registry_is_bounded_duplicate_safe_and_protects_against_stale_disconnects()
    {
        var registry = new ParticipantConnectionRegistry(1);
        var sessionId = Guid.NewGuid();
        var participantId = Guid.NewGuid();
        Assert.True(registry.TryRegister(sessionId, participantId, "connection-old"));
        Assert.False(registry.TryRegister(sessionId, participantId, "connection-new"));
        Assert.False(registry.TryRegister(Guid.NewGuid(), Guid.NewGuid(), "connection-over-capacity"));
        Assert.False(registry.Remove("connection-old", Guid.NewGuid(), participantId));
        Assert.True(registry.Remove("connection-old", sessionId, participantId));
        Assert.True(registry.TryRegister(sessionId, participantId, "connection-new"));
        Assert.False(registry.Remove("connection-old", sessionId, participantId));
        Assert.Collection(registry.Snapshot(), entry => Assert.Equal("connection-new", entry.ConnectionId));
    }

    [Fact]
    public void Trusted_origin_configuration_rejects_wildcards_and_non_origin_urls()
    {
        foreach (var invalidOrigin in new[] { "*", "https://*.example", "https://app.example/path", "https://app.example?x=1" })
        {
            var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DropLink:SignalR:TrustedOrigins:0"] = invalidOrigin
            }).Build();
            Assert.Throws<InvalidOperationException>(() => SignalRConnectionOptions.FromConfiguration(configuration, 10));
        }
    }

    [Fact]
    public void Loopback_vite_origins_are_exact_and_are_not_trusted_by_default()
    {
        var empty = SignalRConnectionOptions.FromConfiguration(new ConfigurationBuilder().Build(), 10);
        Assert.False(empty.AllowsOrigin("http://127.0.0.1:5173"));
        Assert.False(empty.AllowsOrigin("http://127.0.0.1:4173"));

        var configured = SignalRConnectionOptions.FromConfiguration(new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["DropLink:SignalR:TrustedOrigins:0"] = "http://127.0.0.1:5173",
                ["DropLink:SignalR:TrustedOrigins:1"] = "http://127.0.0.1:4173"
            }).Build(), 10);
        Assert.True(configured.AllowsOrigin("http://127.0.0.1:5173"));
        Assert.True(configured.AllowsOrigin("http://127.0.0.1:4173"));
        Assert.False(configured.AllowsOrigin("http://localhost:5173"));
    }

    private static WebApplicationFactory<Program> CreateFactory() =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            builder.ConfigureLogging(logging => logging.ClearProviders()));

    private static WebApplicationFactory<Program> CreateFactory(string trustedOrigin) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.ConfigureLogging(logging => logging.ClearProviders());
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<SignalRConnectionOptions>();
                services.AddSingleton(SignalRConnectionOptions.FromConfiguration(
                    new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                    {
                        ["DropLink:SignalR:TrustedOrigins:0"] = trustedOrigin
                    }).Build(), 1000));
            });
        });

    private static async Task<WebSocket> Connect(WebApplicationFactory<Program> factory, string origin, Guid sessionId, string ticket)
    {
        var client = factory.Server.CreateWebSocketClient();
        client.ConfigureRequest = request => request.Headers["Origin"] = origin;
        var socket = await client.ConnectAsync(new Uri($"ws://localhost/hubs/session?sessionId={sessionId:D}&access_token={Uri.EscapeDataString(ticket)}"), TestContext.Current.CancellationToken);
        var handshake = Encoding.UTF8.GetBytes("{\"protocol\":\"json\",\"version\":1}\u001e");
        await socket.SendAsync(handshake, WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
        var responseBuffer = new byte[1024];
        var response = await socket.ReceiveAsync(responseBuffer, TestContext.Current.CancellationToken);
        if (response.MessageType == WebSocketMessageType.Close ||
            !Encoding.UTF8.GetString(responseBuffer, 0, response.Count).StartsWith("{}\u001e", StringComparison.Ordinal))
        {
            socket.Dispose();
            throw new WebSocketException("The SignalR protocol handshake was rejected.");
        }
        return socket;
    }

    private static async Task<ParticipantData> CreateSession(HttpClient client)
    {
        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var element = json.RootElement;
        return new(element.GetProperty("sessionId").GetGuid(), element.GetProperty("participantId").GetGuid(),
            element.GetProperty("credential").GetString()!, element.GetProperty("pairingCode").GetString()!);
    }

    private static async Task<ParticipantData> JoinSession(HttpClient client, Guid sessionId, string code)
    {
        using var content = JsonContent.Create(new { pairingCode = code });
        using var response = await client.PostAsync("/api/sessions/join", content, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var element = json.RootElement;
        return new(element.GetProperty("sessionId").GetGuid(), element.GetProperty("participantId").GetGuid(),
            element.GetProperty("credential").GetString()!, code);
    }

    private static async Task<HttpResponseMessage> RequestTicket(HttpClient client, Guid sessionId, string? credential)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{sessionId:D}/connection-ticket");
        if (credential is not null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        return await client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static async Task<TicketResponse> IssueTicket(HttpClient client, ParticipantData participant)
    {
        using var response = await RequestTicket(client, participant.SessionId, participant.Credential);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<TicketResponse>(TestContext.Current.CancellationToken))!;
    }

    private static InMemorySessionManager CreateManager(TestClock clock) =>
        new(SessionOptions.Default, clock, new TestCodes(), new CryptographicCredentialService());

    private static ParticipantData CreateParticipant(InMemorySessionManager manager)
    {
        var result = manager.Create();
        return new(result.Session!.SessionId, result.IssuedCredential!.ParticipantId,
            result.IssuedCredential.Credential, result.PairingCode!);
    }

    private static (ParticipantData Creator, ParticipantData Joiner) CreateConnectedParticipants(InMemorySessionManager manager)
    {
        var creator = CreateParticipant(manager);
        var joined = manager.Join(creator.PairingCode);
        var joinerCredential = joined.IssuedCredential!;
        var joiner = new ParticipantData(joinerCredential.SessionId, joinerCredential.ParticipantId, joinerCredential.Credential, creator.PairingCode);
        Assert.True(manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true).Succeeded);
        Assert.True(manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential).Succeeded);
        Assert.True(manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential).Succeeded);
        return (creator, joiner);
    }

    private static Guid StartRecovery(InMemorySessionManager manager, ParticipantData participant, RecoveryPurpose purpose)
    {
        var current = manager.ReadStatus(participant.SessionId, participant.ParticipantId, participant.Credential).Session!;
        var result = manager.StartOrJoinRecovery(participant.SessionId, participant.ParticipantId, participant.Credential, current.Revision, purpose);
        Assert.True(result.Succeeded);
        return Guid.Parse(result.Session!.Recovery!.CycleId);
    }

    private sealed record ParticipantData(Guid SessionId, Guid ParticipantId, string Credential, string PairingCode);
    private sealed record TicketResponse(string Ticket, DateTimeOffset ExpiresAt);

    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 15, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan duration) => _now += duration;
    }

    private sealed class TestCodes : IPairingCodeGenerator
    {
        private int _next;
        public string Generate() => Interlocked.Increment(ref _next).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }
}
