using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using DropLink.Api.Sessions;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SessionNotificationTests
{
    private const string Origin = "https://client.example";
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false
    };
    private static readonly ConditionalWeakTable<WebSocket, SocketMessageBuffer> SocketBuffers = new();

    [Fact]
    public async Task Pairing_request_is_sent_only_to_creator_and_contains_no_secrets()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var creatorSocket = await Connect(factory, creator);
        var joiner = await Join(http, creator.PairingCode);

        using var message = await ReceiveEvent(creatorSocket, "PairingRequested");
        var json = message.RootElement.GetProperty("arguments")[0];
        Assert.Equal(creator.SessionId, json.GetProperty("sessionId").GetGuid());
        Assert.Equal(joiner.ParticipantId, json.GetProperty("pendingParticipantId").GetGuid());
        Assert.DoesNotContain("credential", message.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("pairingCode", message.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Approval_notifies_joiner_and_updates_creator_state()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var creatorSocket = await Connect(factory, creator);
        var joiner = await Join(http, creator.PairingCode);
        using var request = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var joinerSocket = await Connect(factory, joiner);

        using var response = await Lifecycle(http, creator, "approve", new { pendingParticipantId = joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var approved = await ReceiveEvent(joinerSocket, "PairingApproved");
        Assert.Equal(joiner.ParticipantId, approved.RootElement.GetProperty("arguments")[0].GetProperty("participantId").GetGuid());
        using var creatorState = await ReceiveEvent(creatorSocket, "SessionStateChanged");
        Assert.Equal("Connecting", creatorState.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());
    }

    [Fact]
    public async Task Rejection_and_withdrawal_notify_the_other_current_participant()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var creatorSocket = await Connect(factory, creator);
        var rejected = await Join(http, creator.PairingCode);
        using var pairing = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var rejectedSocket = await Connect(factory, rejected);
        var rejectedTicket = await IssueTicket(http, rejected);
        var rejectedMessageTask = ReceiveRevocationEventIfDeliveredAsync(rejectedSocket, "PairingRejected");
        using var rejection = await Lifecycle(http, creator, "reject", new { pendingParticipantId = rejected.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, rejection.StatusCode);
        Assert.Null(factory.Services.GetRequiredService<IConnectionTicketStore>().Consume(rejected.SessionId, rejectedTicket));
        using var rejectedMessage = await rejectedMessageTask;
        if (rejectedMessage is not null)
            Assert.Equal(rejected.ParticipantId, rejectedMessage.RootElement.GetProperty("arguments")[0].GetProperty("participantId").GetGuid());
        await AssertSocketTerminatedAsync(rejectedSocket);

        var withdrawn = await Join(http, creator.PairingCode);
        using var secondPairing = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var withdrawnSocket = await Connect(factory, withdrawn);
        var withdrawnTicket = await IssueTicket(http, withdrawn);
        var withdrawnParticipantMessageTask = ReceiveRevocationEventIfDeliveredAsync(withdrawnSocket, "PairingWithdrawn");
        using var withdrawal = await Lifecycle(http, withdrawn, "withdraw", null);
        Assert.Equal(HttpStatusCode.NoContent, withdrawal.StatusCode);
        Assert.Null(factory.Services.GetRequiredService<IConnectionTicketStore>().Consume(withdrawn.SessionId, withdrawnTicket));
        using var withdrawnMessage = await ReceiveEvent(creatorSocket, "PairingWithdrawn");
        Assert.Equal(withdrawn.ParticipantId, withdrawnMessage.RootElement.GetProperty("arguments")[0].GetProperty("participantId").GetGuid());
        using var withdrawnParticipantMessage = await withdrawnParticipantMessageTask;
        await AssertSocketTerminatedAsync(withdrawnSocket);
    }

    [Fact]
    public async Task Bilateral_connection_and_closure_publish_ordered_scoped_states()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var creatorSocket = await Connect(factory, creator);
        var joiner = await Join(http, creator.PairingCode);
        using var requested = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var joinerSocket = await Connect(factory, joiner);
        using var approved = await Lifecycle(http, creator, "approve", new { pendingParticipantId = joiner.ParticipantId });
        using var approval = await ReceiveEvent(joinerSocket, "PairingApproved");
        using var creatorConnecting = await ReceiveEvent(creatorSocket, "SessionStateChanged");
        using var joinerConnecting = await ReceiveEvent(joinerSocket, "SessionStateChanged");
        using var creatorNegotiation = await ReceiveEvent(creatorSocket, "TransportStateChanged");
        using var joinerNegotiation = await ReceiveEvent(joinerSocket, "TransportStateChanged");
        Assert.Equal("Creator", creatorNegotiation.RootElement.GetProperty("arguments")[0].GetProperty("authorizedNegotiationInitiator").GetString());
        Assert.Equal(creatorNegotiation.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64(),
            joinerNegotiation.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64());

        using var creatorConnected = await Lifecycle(http, creator, "connected", null);
        using var creatorConnectState = await ReceiveEvent(creatorSocket, "SessionStateChanged");
        using var joinerConnectState = await ReceiveEvent(joinerSocket, "SessionStateChanged");
        using var creatorConnectTransport = await ReceiveEvent(creatorSocket, "TransportStateChanged");
        using var joinerConnectTransport = await ReceiveEvent(joinerSocket, "TransportStateChanged");
        using var duplicateCreatorReport = await Lifecycle(http, creator, "connected", null);
        Assert.Equal(HttpStatusCode.OK, duplicateCreatorReport.StatusCode);
        await AssertNoEvent(creatorSocket);
        await AssertNoEvent(joinerSocket);
        using var joinerConnected = await Lifecycle(http, joiner, "connected", null);
        using var creatorFinalState = await ReceiveEvent(creatorSocket, "SessionStateChanged");
        using var joinerFinalState = await ReceiveEvent(joinerSocket, "SessionStateChanged");
        using var creatorFinalTransport = await ReceiveEvent(creatorSocket, "TransportStateChanged");
        using var joinerFinalTransport = await ReceiveEvent(joinerSocket, "TransportStateChanged");
        var creatorRevision = creatorFinalState.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64();
        var joinerRevision = joinerFinalState.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64();
        Assert.Equal(creatorRevision, joinerRevision);
        Assert.True(creatorRevision > creatorConnecting.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64());

        var creatorTerminalTask = ReceiveRevocationEventIfDeliveredAsync(creatorSocket, "SessionTerminated");
        var joinerTerminalTask = ReceiveRevocationEventIfDeliveredAsync(joinerSocket, "SessionTerminated");
        using var closed = await Lifecycle(http, creator, "close", null);
        using var creatorTerminal = await creatorTerminalTask;
        using var joinerTerminal = await joinerTerminalTask;
        if (creatorTerminal is not null && joinerTerminal is not null)
        {
            Assert.Equal("Closed", creatorTerminal.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());
            Assert.Equal(creatorTerminal.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64(),
                joinerTerminal.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64());
        }
        await AssertSocketTerminatedAsync(creatorSocket);
        await AssertSocketTerminatedAsync(joinerSocket);
    }

    [Fact]
    public async Task Failed_operations_publish_nothing_and_late_participant_reconciles_over_http()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var creatorSocket = await Connect(factory, creator);
        var joiner = await Join(http, creator.PairingCode);
        using var requested = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var denied = await Lifecycle(http, joiner, "approve", new { pendingParticipantId = joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        await AssertNoEvent(creatorSocket);

        using var lateSocket = await Connect(factory, joiner);
        using var statusRequest = new HttpRequestMessage(HttpMethod.Get, $"/api/sessions/{joiner.SessionId:D}");
        statusRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", joiner.Credential);
        using var status = await http.SendAsync(statusRequest, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, status.StatusCode);
        using var statusJson = JsonDocument.Parse(await status.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("AwaitingApproval", statusJson.RootElement.GetProperty("status").GetString());
        Assert.Equal("Joiner", statusJson.RootElement.GetProperty("role").GetString());
        Assert.Equal("Pending", statusJson.RootElement.GetProperty("permission").GetString());
    }

    [Fact]
    public async Task Disconnected_recipient_does_not_fail_join_and_conflicting_transitions_have_one_winner()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using (var creatorSocket = await Connect(factory, creator))
            await creatorSocket.CloseAsync(WebSocketCloseStatus.NormalClosure, "disconnect", TestContext.Current.CancellationToken);

        var joiner = await Join(http, creator.PairingCode);
        using var creatorSocketAgain = await Connect(factory, creator);
        using var reconciliation = new HttpRequestMessage(HttpMethod.Get, $"/api/sessions/{creator.SessionId:D}");
        reconciliation.Headers.Authorization = new AuthenticationHeaderValue("Bearer", creator.Credential);
        using var reconciled = await http.SendAsync(reconciliation, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, reconciled.StatusCode);
        using var joinerSocket = await Connect(factory, joiner);
        var approveTask = Lifecycle(http, creator, "approve", new { pendingParticipantId = joiner.ParticipantId });
        var rejectTask = Lifecycle(http, creator, "reject", new { pendingParticipantId = joiner.ParticipantId });
        using var approve = await approveTask;
        using var reject = await rejectTask;
        Assert.Equal(1, new[] { approve.StatusCode, reject.StatusCode }.Count(status => status == HttpStatusCode.OK));
        Assert.Equal(1, new[] { approve.StatusCode, reject.StatusCode }.Count(status => status == HttpStatusCode.Conflict));

        using var creatorNotification = await ReceiveEvent(creatorSocketAgain, "SessionStateChanged");
        var revision = creatorNotification.RootElement.GetProperty("arguments")[0].GetProperty("revision").GetInt64();
        Assert.True(revision > 0);
    }

    [Fact]
    public async Task Different_sessions_never_receive_each_others_pairing_events()
    {
        using var factory = CreateFactory();
        using var http = factory.CreateClient(ClientOptions);
        var first = await Create(http);
        var second = await Create(http);
        using var firstSocket = await Connect(factory, first);
        using var secondSocket = await Connect(factory, second);

        var joiner = await Join(http, first.PairingCode);
        using var eventMessage = await ReceiveEvent(firstSocket, "PairingRequested");
        Assert.Equal(first.SessionId, eventMessage.RootElement.GetProperty("arguments")[0].GetProperty("sessionId").GetGuid());
        await AssertNoEvent(secondSocket);

        // A participant that connects after the event obtains authoritative current state from REST.
        using var lateStatusRequest = new HttpRequestMessage(HttpMethod.Get, $"/api/sessions/{first.SessionId:D}");
        lateStatusRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", first.Credential);
        using var lateStatus = await http.SendAsync(lateStatusRequest, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, lateStatus.StatusCode);
        Assert.NotEqual(Guid.Empty, joiner.ParticipantId);
    }

    [Fact]
    public async Task Pairing_code_expiration_is_reconciled_and_notifies_connected_creator()
    {
        var clock = new ControllableClock();
        var options = SessionOptions.Default with { PairingCodeLifetime = TimeSpan.FromSeconds(2) };
        using var factory = CreateFactory(clock, options);
        Assert.DoesNotContain(factory.Services.GetServices<IHostedService>(), service => service is SessionCleanupService);
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var socket = await Connect(factory, creator);

        var manager = factory.Services.GetRequiredService<ISessionManager>();
        var active = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential);
        Assert.True(active.Succeeded);
        Assert.Equal(clock.GetUtcNow() + options.PairingCodeLifetime, active.Session!.PairingCodeExpiresAt);
        clock.Advance(TimeSpan.FromSeconds(2));
        var transitions = manager.CleanupExpiredSessionsWithEvents();
        var transition = Assert.Single(transitions);
        Assert.Equal("session_expired", transition.Reason);
        var terminalTask = ReceiveRevocationEventIfDeliveredAsync(socket, "SessionTerminated");
        await factory.Services.GetRequiredService<SessionNotificationPublisher>().CleanupTransitionAsync(transition);

        using var expired = await terminalTask;
        if (expired is not null)
        {
            var payload = expired.RootElement.GetProperty("arguments")[0];
            Assert.Equal("Expired", payload.GetProperty("state").GetString());
            Assert.DoesNotContain("pairingCode", expired.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
        }
        await AssertSocketTerminatedAsync(socket);
    }

    [Fact]
    public async Task Approval_and_connection_timeouts_physically_abort_the_affected_sockets()
    {
        var clock = new ControllableClock();
        var options = SessionOptions.Default with
        {
            ApprovalLifetime = TimeSpan.FromSeconds(2),
            ConnectionLifetime = TimeSpan.FromSeconds(3)
        };
        using var factory = CreateFactory(clock, options);
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var creatorSocket = await Connect(factory, creator);

        var pending = await Join(http, creator.PairingCode);
        using var requested = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var pendingSocket = await Connect(factory, pending);
        var pendingTicket = await IssueTicket(http, pending);
        clock.Advance(TimeSpan.FromSeconds(2));
        var approvalExpiry = Assert.Single(factory.Services.GetRequiredService<ISessionManager>().CleanupExpiredSessionsWithEvents());
        Assert.Equal("approval_expired", approvalExpiry.Reason);
        var rejectionTask = ReceiveRevocationEventIfDeliveredAsync(pendingSocket, "PairingRejected");
        await factory.Services.GetRequiredService<SessionNotificationPublisher>().CleanupTransitionAsync(approvalExpiry);
        Assert.Null(factory.Services.GetRequiredService<IConnectionTicketStore>().Consume(pending.SessionId, pendingTicket));
        using var rejected = await rejectionTask;
        await AssertSocketTerminatedAsync(pendingSocket);
        using var waiting = await ReceiveEvent(creatorSocket, "SessionStateChanged");

        var approvedJoiner = await Join(http, creator.PairingCode);
        using var requestedAgain = await ReceiveEvent(creatorSocket, "PairingRequested");
        using var approvedSocket = await Connect(factory, approvedJoiner);
        using var approval = await Lifecycle(http, creator, "approve", new { pendingParticipantId = approvedJoiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, approval.StatusCode);
        using var approvedNotification = await ReceiveEvent(approvedSocket, "PairingApproved");
        using var creatorState = await ReceiveEvent(creatorSocket, "SessionStateChanged");
        using var joinerState = await ReceiveEvent(approvedSocket, "SessionStateChanged");

        clock.Advance(TimeSpan.FromSeconds(3));
        var connectionExpiry = Assert.Single(factory.Services.GetRequiredService<ISessionManager>().CleanupExpiredSessionsWithEvents());
        Assert.Equal("connection_timeout", connectionExpiry.Reason);
        var creatorTerminalTask = ReceiveRevocationEventIfDeliveredAsync(creatorSocket, "SessionTerminated");
        var joinerTerminalTask = ReceiveRevocationEventIfDeliveredAsync(approvedSocket, "SessionTerminated");
        await factory.Services.GetRequiredService<SessionNotificationPublisher>().CleanupTransitionAsync(connectionExpiry);
        using var creatorTerminal = await creatorTerminalTask;
        using var joinerTerminal = await joinerTerminalTask;
        await AssertSocketTerminatedAsync(creatorSocket);
        await AssertSocketTerminatedAsync(approvedSocket);
    }

    [Fact]
    public async Task Authenticated_signalr_presence_keeps_connected_session_open_after_former_lifetimes()
    {
        var clock = new ControllableClock();
        using var factory = CreateFactory(clock, SessionOptions.Default);
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        using var socket = await Connect(factory, creator);
        var joiner = await Join(http, creator.PairingCode);
        using var joinerSocket = await Connect(factory, joiner);
        using var pairingRequested = await ReceiveEvent(socket, "PairingRequested");
        using var approved = await Lifecycle(http, creator, "approve", new { pendingParticipantId = joiner.ParticipantId });
        using var creatorConnected = await Lifecycle(http, creator, "connected", null);
        using var joinerConnected = await Lifecycle(http, joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);

        clock.Advance(TimeSpan.FromHours(25));
        var manager = factory.Services.GetRequiredService<ISessionManager>();
        var status = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential);
        Assert.True(status.Succeeded);
        Assert.Equal(SessionStatus.Connected, status.Session!.Status);
        Assert.Empty(manager.CleanupExpiredSessionsWithEvents());
    }

    [Fact]
    public async Task Twenty_four_hour_signalr_absence_expires_session_and_cleanup_revokes_connection_ticket()
    {
        var clock = new ControllableClock();
        using var factory = CreateFactory(clock, SessionOptions.Default);
        using var http = factory.CreateClient(ClientOptions);
        var creator = await Create(http);
        var joiner = await Join(http, creator.PairingCode);
        using var approved = await Lifecycle(http, creator, "approve", new { pendingParticipantId = joiner.ParticipantId });
        using var creatorConnected = await Lifecycle(http, creator, "connected", null);
        using var joinerConnected = await Lifecycle(http, joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        var ticket = await IssueTicket(http, creator);

        clock.Advance(TimeSpan.FromHours(24));
        var manager = factory.Services.GetRequiredService<ISessionManager>();
        var transition = Assert.Single(manager.CleanupExpiredSessionsWithEvents());
        Assert.Equal("signalr_presence_absent_24_hours", transition.Reason);
        await factory.Services.GetRequiredService<SessionNotificationPublisher>().CleanupTransitionAsync(transition);
        Assert.Null(factory.Services.GetRequiredService<IConnectionTicketStore>().Consume(creator.SessionId, ticket));
        Assert.Equal(SessionError.NotFound, manager.Validate(creator.SessionId, creator.ParticipantId, creator.Credential).Error);
    }

    private static WebApplicationFactory<Program> CreateFactory(ControllableClock? clock = null, SessionOptions? sessionOptions = null) => new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
    {
        builder.ConfigureLogging(logging => logging.ClearProviders());
        builder.ConfigureTestServices(services =>
        {
            foreach (var cleanupHostedService in services.Where(descriptor =>
                         descriptor.ServiceType == typeof(IHostedService) &&
                         descriptor.ImplementationType == typeof(SessionCleanupService)).ToArray())
                services.Remove(cleanupHostedService);
            services.RemoveAll<DropLink.Api.RealTime.SignalRConnectionOptions>();
            services.AddSingleton(DropLink.Api.RealTime.SignalRConnectionOptions.FromConfiguration(
                new Microsoft.Extensions.Configuration.ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DropLink:SignalR:TrustedOrigins:0"] = Origin
                }).Build(), 1000));
            if (clock is not null && sessionOptions is not null)
            {
                services.RemoveAll<TimeProvider>();
                services.AddSingleton<TimeProvider>(clock);
                services.RemoveAll<SessionOptions>();
                services.AddSingleton(sessionOptions);
                services.RemoveAll<ISessionManager>();
                services.RemoveAll<InMemorySessionManager>();
                services.AddSingleton<InMemorySessionManager>(provider => new InMemorySessionManager(
                    sessionOptions,
                    clock,
                    provider.GetRequiredService<IPairingCodeGenerator>(),
                    provider.GetRequiredService<ICredentialService>()));
                services.AddSingleton<ISessionManager>(provider => provider.GetRequiredService<InMemorySessionManager>());
            }
        });
    });

    private static async Task<SocketParticipant> Create(HttpClient client)
    {
        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        return new(root.GetProperty("sessionId").GetGuid(), root.GetProperty("participantId").GetGuid(),
            root.GetProperty("credential").GetString()!, root.GetProperty("pairingCode").GetString()!);
    }

    private static async Task<SocketParticipant> Join(HttpClient client, string pairingCode)
    {
        using var response = await client.PostAsJsonAsync("/api/sessions/join", new { pairingCode }, TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        return new(root.GetProperty("sessionId").GetGuid(), root.GetProperty("participantId").GetGuid(), root.GetProperty("credential").GetString()!, pairingCode);
    }

    private static async Task<WebSocket> Connect(WebApplicationFactory<Program> factory, SocketParticipant participant)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{participant.SessionId:D}/connection-ticket");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", participant.Credential);
        using var http = factory.CreateClient(ClientOptions);
        using var response = await http.SendAsync(request, TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        using var ticketJson = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var ticket = ticketJson.RootElement.GetProperty("ticket").GetString()!;
        var client = factory.Server.CreateWebSocketClient();
        client.ConfigureRequest = requestMessage => requestMessage.Headers["Origin"] = Origin;
        var socket = await client.ConnectAsync(new Uri($"ws://localhost/hubs/session?sessionId={participant.SessionId:D}&access_token={Uri.EscapeDataString(ticket)}"), TestContext.Current.CancellationToken);
        var handshake = Encoding.UTF8.GetBytes("{\"protocol\":\"json\",\"version\":1}\u001e");
        await socket.SendAsync(handshake, WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
        var buffer = new byte[1024];
        var received = await socket.ReceiveAsync(buffer, TestContext.Current.CancellationToken);
        if (!Encoding.UTF8.GetString(buffer, 0, received.Count).StartsWith("{}\u001e", StringComparison.Ordinal))
        {
            socket.Dispose();
            throw new WebSocketException("The SignalR protocol handshake was rejected.");
        }
        return socket;
    }

    private static async Task<string> IssueTicket(HttpClient http, SocketParticipant participant)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{participant.SessionId:D}/connection-ticket");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", participant.Credential);
        using var response = await http.SendAsync(request, TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        return json.RootElement.GetProperty("ticket").GetString()!;
    }

    private static async Task AssertSocketTerminatedAsync(WebSocket socket)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(4));
        var buffer = new byte[1024];
        try
        {
            while (socket.State is WebSocketState.Open or WebSocketState.CloseSent)
            {
                var received = await socket.ReceiveAsync(buffer, timeout.Token);
                if (received.MessageType == WebSocketMessageType.Close) return;
            }
        }
        catch (WebSocketException)
        {
            // HubCallerContext.Abort may end the transport without a WebSocket close frame.
            return;
        }
        Assert.Contains(socket.State, new[] { WebSocketState.CloseReceived, WebSocketState.Closed, WebSocketState.Aborted });
    }

    private static async Task<HttpResponseMessage> Lifecycle(HttpClient client, SocketParticipant actor, string operation, object? body)
    {
        using var request = new HttpRequestMessage(body is null ? HttpMethod.Post : HttpMethod.Post,
            $"/api/sessions/{actor.SessionId:D}/{operation}");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", actor.Credential);
        if (body is not null) request.Content = JsonContent.Create(body);
        return await client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static async Task<JsonDocument> ReceiveEvent(WebSocket socket, string expectedTarget)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        var content = SocketBuffers.GetValue(socket, static _ => new SocketMessageBuffer()).Content;
        var buffer = new byte[4096];
        while (true)
        {
            var frameEnd = content.ToString().IndexOf('\u001e');
            if (frameEnd >= 0)
            {
                var frame = content.ToString(0, frameEnd);
                content.Remove(0, frameEnd + 1);
                if (frame.Length == 0) continue;
                using var message = JsonDocument.Parse(frame);
                var root = message.RootElement;
                if (root.TryGetProperty("target", out var target) && target.GetString() == expectedTarget)
                    return JsonDocument.Parse(root.GetRawText());
                continue;
            }

            var received = await socket.ReceiveAsync(buffer, timeout.Token);
            if (received.MessageType == WebSocketMessageType.Close) throw new WebSocketException("Socket closed before notification arrived.");
            content.Append(Encoding.UTF8.GetString(buffer, 0, received.Count));
        }
    }

    private static async Task<JsonDocument?> ReceiveRevocationEventIfDeliveredAsync(WebSocket socket, string target)
    {
        try { return await ReceiveEvent(socket, target); }
        catch (WebSocketException) { return null; }
    }

    private static async Task AssertNoEvent(WebSocket socket)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromMilliseconds(150));
        var buffer = new byte[4096];
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await socket.ReceiveAsync(buffer, timeout.Token));
    }

    private sealed record SocketParticipant(Guid SessionId, Guid ParticipantId, string Credential, string PairingCode);
    private sealed class SocketMessageBuffer
    {
        public StringBuilder Content { get; } = new();
    }

    private sealed class ControllableClock : TimeProvider
    {
        private readonly object _gate = new();
        private DateTimeOffset _now = new(2026, 12, 15, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() { lock (_gate) return _now; }
        public void Advance(TimeSpan duration) { lock (_gate) _now += duration; }
    }
}
