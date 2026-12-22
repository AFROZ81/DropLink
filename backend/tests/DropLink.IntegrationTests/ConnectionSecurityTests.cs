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
