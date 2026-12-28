using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using DropLink.Api.Sessions;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class RecoveryApiTests
{
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new() { BaseAddress = new Uri("https://localhost"), AllowAutoRedirect = false };

    [Fact]
    public async Task Recovery_start_is_authorized_idempotent_and_exposed_by_scoped_status()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var pair = await CreateConnectedPair(client);
        var status = await ReadStatus(client, pair.Creator);
        var request = StartRequest(Guid.NewGuid(), "startSignalROnly", status.Revision, status.Epoch, status.Generation);

        using var first = await Recovery(client, pair.Creator, request);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal("no-store", first.Headers.CacheControl!.ToString());
        using var firstJson = JsonDocument.Parse(await first.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var firstCycle = firstJson.RootElement.GetProperty("recovery");
        Assert.Equal("SignalROnly", firstCycle.GetProperty("purpose").GetString());
        Assert.Equal("Active", firstCycle.GetProperty("status").GetString());
        Assert.Equal(6, firstCycle.GetProperty("participantTicketIssuancesRemaining").GetInt32());
        Assert.False(firstJson.RootElement.GetProperty("replay").GetBoolean());
        Assert.DoesNotContain("joinerTicketIssuancesRemaining", firstJson.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);

        using var replay = await Recovery(client, pair.Creator, request);
        using var replayJson = JsonDocument.Parse(await replay.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.True(replayJson.RootElement.GetProperty("replay").GetBoolean());
        Assert.Equal(firstCycle.GetProperty("cycleId").GetString(), replayJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetString());
        Assert.Equal(firstCycle.GetProperty("deadlineAt").GetDateTimeOffset(), replayJson.RootElement.GetProperty("recovery").GetProperty("deadlineAt").GetDateTimeOffset());

        var conflictingReuse = request with { Operation = "startTransport" };
        using var conflict = await Recovery(client, pair.Creator, conflictingReuse);
        Assert.Equal(HttpStatusCode.Conflict, conflict.StatusCode);
        using var conflictJson = JsonDocument.Parse(await conflict.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("request_id_conflict", conflictJson.RootElement.GetProperty("code").GetString());

        var manager = fixture.Factory.Services.GetRequiredService<ISessionManager>();
        var statusAfter = await ReadStatus(client, pair.Creator);
        Assert.Equal(SessionTransportStatus.Ready.ToString(), statusAfter.TransportStatus);
        Assert.Equal(6, statusAfter.RemainingTickets);
        Assert.Equal(firstJson.RootElement.GetProperty("revision").GetInt64(), statusAfter.Revision);
        Assert.Equal(SessionStatus.Connected.ToString(), manager.ReadStatus(pair.Creator.SessionId, pair.Creator.ParticipantId, pair.Creator.Credential).Session!.Status.ToString());
    }

    [Fact]
    public async Task Concurrent_recovery_start_requests_converge_on_one_authoritative_cycle()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var pair = await CreateConnectedPair(client);
        var status = await ReadStatus(client, pair.Creator);
        var requests = Enumerable.Range(0, 12)
            .Select(index => Recovery(client, index % 2 == 0 ? pair.Creator : pair.Joiner,
                StartRequest(Guid.NewGuid(), "startSignalROnly", status.Revision, status.Epoch, status.Generation)))
            .ToArray();

        using var cancellation = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        var responses = await Task.WhenAll(requests);
        try
        {
            var cycles = new List<string>();
            foreach (var response in responses)
            {
                using (response)
                {
                    Assert.Equal(HttpStatusCode.OK, response.StatusCode);
                    using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancellation.Token));
                    cycles.Add(json.RootElement.GetProperty("recovery").GetProperty("cycleId").GetString()!);
                }
            }
            Assert.Single(cycles.Distinct());
        }
        finally
        {
            foreach (var response in responses) response.Dispose();
        }
    }

    [Fact]
    public async Task Initial_connection_ticket_remains_available_without_a_recovery_cycle()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var creator = await CreateSession(client);

        using var response = await Ticket(client, creator, null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.False(string.IsNullOrWhiteSpace(json.RootElement.GetProperty("ticket").GetString()));
    }

    [Fact]
    public async Task Transport_loss_and_bilateral_readiness_use_current_epoch_and_generation()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var pair = await CreateConnectedPair(client);
        var status = await ReadStatus(client, pair.Creator);
        var start = StartRequest(Guid.NewGuid(), "startTransport", status.Revision, status.Epoch, status.Generation);
        using var started = await Recovery(client, pair.Creator, start);
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetString()!;
        var revision = startedJson.RootElement.GetProperty("revision").GetInt64();

        var loss = ReadinessRequest(Guid.NewGuid(), "transportLost", revision, cycleId, status.Epoch, status.Generation);
        using var lost = await RecoveryReadiness(client, pair.Creator, loss);
        using var lostJson = JsonDocument.Parse(await lost.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK, lost.StatusCode);
        var transport = lostJson.RootElement.GetProperty("transport");
        Assert.Equal("Negotiating", transport.GetProperty("status").GetString());
        Assert.Equal(status.Epoch, transport.GetProperty("negotiationEpoch").GetString());
        var generation = transport.GetProperty("readinessGeneration").GetString()!;

        using var stale = await RecoveryReadiness(client, pair.Joiner,
            ReadinessRequest(Guid.NewGuid(), "participantReady", lostJson.RootElement.GetProperty("revision").GetInt64(), cycleId, status.Epoch, status.Generation));
        Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);

        var creatorReady = ReadinessRequest(Guid.NewGuid(), "participantReady", lostJson.RootElement.GetProperty("revision").GetInt64(), cycleId, status.Epoch, generation);
        using var creatorReadyResponse = await RecoveryReadiness(client, pair.Creator, creatorReady);
        using var creatorReadyJson = JsonDocument.Parse(await creatorReadyResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Negotiating", creatorReadyJson.RootElement.GetProperty("transport").GetProperty("status").GetString());

        var joinerReady = ReadinessRequest(Guid.NewGuid(), "participantReady", creatorReadyJson.RootElement.GetProperty("revision").GetInt64(), cycleId, status.Epoch, generation);
        using var joinerReadyResponse = await RecoveryReadiness(client, pair.Joiner, joinerReady);
        using var joinerReadyJson = JsonDocument.Parse(await joinerReadyResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Ready", joinerReadyJson.RootElement.GetProperty("transport").GetProperty("status").GetString());
        Assert.Equal("Completed", joinerReadyJson.RootElement.GetProperty("recovery").GetProperty("status").GetString());
    }

    [Fact]
    public async Task Replacement_negotiation_is_bounded_and_replayed_without_advancing_epoch_twice()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var pair = await CreateConnectedPair(client);
        var initial = await ReadStatus(client, pair.Creator);
        using var started = await Recovery(client, pair.Creator, StartRequest(Guid.NewGuid(), "startTransport", initial.Revision, initial.Epoch, initial.Generation));
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetString()!;
        using var loss = await RecoveryReadiness(client, pair.Creator,
            ReadinessRequest(Guid.NewGuid(), "transportLost", startedJson.RootElement.GetProperty("revision").GetInt64(), cycleId, initial.Epoch, initial.Generation));
        fixture.Clock.Advance(TimeSpan.FromSeconds(30));
        var passive = await ReadStatus(client, pair.Creator);
        Assert.Equal("Unavailable", passive.TransportStatus);

        using var staleRevision = await Recovery(client, pair.Creator,
            StartRequest(Guid.NewGuid(), "requestReplacementNegotiation", passive.Revision - 1, passive.Epoch, passive.Generation, cycleId));
        Assert.Equal(HttpStatusCode.Conflict, staleRevision.StatusCode);

        var request = StartRequest(Guid.NewGuid(), "requestReplacementNegotiation", passive.Revision, passive.Epoch, passive.Generation, cycleId);
        using var replacement = await Recovery(client, pair.Joiner, request);
        using var replacementJson = JsonDocument.Parse(await replacement.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK, replacement.StatusCode);
        Assert.Equal("Negotiating", replacementJson.RootElement.GetProperty("transport").GetProperty("status").GetString());
        Assert.True(replacementJson.RootElement.GetProperty("recovery").GetProperty("replacementUsed").GetBoolean());
        Assert.Equal("Creator", replacementJson.RootElement.GetProperty("recovery").GetProperty("authorizedNegotiationInitiator").GetString());
        var advancedEpoch = replacementJson.RootElement.GetProperty("transport").GetProperty("negotiationEpoch").GetString();

        using var replay = await Recovery(client, pair.Joiner, request);
        using var replayJson = JsonDocument.Parse(await replay.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.True(replayJson.RootElement.GetProperty("replay").GetBoolean());
        Assert.Equal(advancedEpoch, replayJson.RootElement.GetProperty("transport").GetProperty("negotiationEpoch").GetString());
    }

    [Fact]
    public async Task Recovery_requests_reject_bad_contracts_and_pending_or_missing_credentials()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var creator = await CreateSession(client);
        var joiner = await JoinSession(client, creator.Code);
        using var pending = await Recovery(client, joiner, StartRequest(Guid.NewGuid(), "startSignalROnly", 0, "1", "1"));
        Assert.Equal(HttpStatusCode.Forbidden, pending.StatusCode);

        using var missing = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{creator.SessionId:D}/recovery") { Content = JsonContent.Create(StartRequest(Guid.NewGuid(), "startSignalROnly", 0, "1", "1")) };
        using var missingResponse = await client.SendAsync(missing, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, missingResponse.StatusCode);

        using var invalid = await Recovery(client, creator with { Credential = "invalid-credential" },
            StartRequest(Guid.NewGuid(), "startSignalROnly", 0, "1", "1"));
        Assert.Equal(HttpStatusCode.Unauthorized, invalid.StatusCode);

        var otherSession = await CreateSession(client);
        using var crossSession = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{otherSession.SessionId:D}/recovery")
        {
            Content = JsonContent.Create(StartRequest(Guid.NewGuid(), "startSignalROnly", 0, "1", "1"))
        };
        crossSession.Headers.Authorization = new AuthenticationHeaderValue("Bearer", creator.Credential);
        using var crossSessionResponse = await client.SendAsync(crossSession, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, crossSessionResponse.StatusCode);

        var badRequestId = StartRequest(Guid.NewGuid(), "startSignalROnly", 0, "01", "1");
        using var malformed = await Recovery(client, creator, badRequestId);
        Assert.Equal(HttpStatusCode.BadRequest, malformed.StatusCode);
        using var oversizedRevision = await Recovery(client, creator,
            StartRequest(Guid.NewGuid(), "startSignalROnly", 9_007_199_254_740_992, "1", "1"));
        Assert.Equal(HttpStatusCode.BadRequest, oversizedRevision.StatusCode);
        var unknownProperty = JsonContent.Create(new { requestId = Guid.NewGuid().ToString("D"), operation = "startSignalROnly", expectedSessionRevision = 0, negotiationEpoch = "1", readinessGeneration = "1", participantId = Guid.NewGuid() });
        using var unexpected = await RecoveryContent(client, creator, unknownProperty);
        Assert.Equal(HttpStatusCode.BadRequest, unexpected.StatusCode);
    }

    [Fact]
    public async Task Connected_ticket_requires_explicit_active_recovery_cycle_and_budget()
    {
        using var fixture = Create();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        var pair = await CreateConnectedPair(client);
        var status = await ReadStatus(client, pair.Creator);
        var start = StartRequest(Guid.NewGuid(), "startSignalROnly", status.Revision, status.Epoch, status.Generation);
        using var started = await Recovery(client, pair.Creator, start);
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetString()!;

        using var missing = await Ticket(client, pair.Creator, null);
        using var stale = await Ticket(client, pair.Creator, Guid.NewGuid().ToString("D"));
        using var valid = await Ticket(client, pair.Creator, cycleId);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, missing.StatusCode);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, stale.StatusCode);
        Assert.Equal(HttpStatusCode.OK, valid.StatusCode);
        Assert.Equal("no-store", valid.Headers.CacheControl!.ToString());
        using var statusAfter = await Recovery(client, pair.Creator, StartRequest(Guid.NewGuid(), "startSignalROnly",
            (await ReadStatus(client, pair.Creator)).Revision, status.Epoch, status.Generation, cycleId));
        using var statusAfterJson = JsonDocument.Parse(await statusAfter.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(5, statusAfterJson.RootElement.GetProperty("recovery").GetProperty("participantTicketIssuancesRemaining").GetInt32());
    }

    private static Fixture Create()
    {
        var clock = new TestClock();
        var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.ConfigureTestServices(services =>
        {
            services.RemoveAll<TimeProvider>();
            services.AddSingleton<TimeProvider>(clock);
            services.RemoveAll<ISessionManager>();
            services.RemoveAll<InMemorySessionManager>();
            services.AddSingleton<InMemorySessionManager>(provider => new InMemorySessionManager(SessionOptions.Default, clock,
                new TestCodes(), new CryptographicCredentialService(), synchronization: provider.GetRequiredService<DropLink.Core.Sessions.SessionSynchronization>()));
            services.AddSingleton<ISessionManager>(provider => provider.GetRequiredService<InMemorySessionManager>());
        }));
        return new(factory, clock);
    }

    private static async Task<Participant> CreateSession(HttpClient client)
    {
        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        return new(root.GetProperty("sessionId").GetGuid(), root.GetProperty("participantId").GetGuid(), root.GetProperty("credential").GetString()!, root.GetProperty("pairingCode").GetString()!);
    }

    private static async Task<Participant> JoinSession(HttpClient client, string code)
    {
        using var response = await client.PostAsJsonAsync("/api/sessions/join", new { pairingCode = code }, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        return new(root.GetProperty("sessionId").GetGuid(), root.GetProperty("participantId").GetGuid(), root.GetProperty("credential").GetString()!, code);
    }

    private static async Task<Pair> CreateConnectedPair(HttpClient client)
    {
        var creator = await CreateSession(client);
        var joiner = await JoinSession(client, creator.Code);
        using var approve = await Send(client, creator, HttpMethod.Post, "approve", new { pendingParticipantId = joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, approve.StatusCode);
        using var creatorConnected = await Send(client, creator, HttpMethod.Post, "connected", null);
        using var joinerConnected = await Send(client, joiner, HttpMethod.Post, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        return new(creator, joiner);
    }

    private static async Task<Status> ReadStatus(HttpClient client, Participant participant)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, $"/api/sessions/{participant.SessionId:D}");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", participant.Credential);
        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        var transport = root.GetProperty("transport");
        var recovery = root.TryGetProperty("recovery", out var recoveryJson) ? recoveryJson : default;
        var remaining = recovery.ValueKind == JsonValueKind.Object ? recovery.GetProperty("participantTicketIssuancesRemaining").GetInt32() : -1;
        return new(root.GetProperty("revision").GetInt64(), transport.GetProperty("status").GetString()!, transport.GetProperty("negotiationEpoch").GetString()!, transport.GetProperty("readinessGeneration").GetString()!, remaining);
    }

    private static RecoveryOperationRequest StartRequest(Guid id, string operation, long revision, string epoch, string generation, string? cycleId = null) =>
        new(id.ToString("D"), operation, revision, cycleId, epoch, generation);

    private static RecoveryReadinessRequest ReadinessRequest(Guid id, string report, long revision, string cycleId, string epoch, string generation) =>
        new(id.ToString("D"), report, revision, cycleId, epoch, generation);

    private static Task<HttpResponseMessage> Recovery(HttpClient client, Participant actor, RecoveryOperationRequest request) =>
        RecoveryContent(client, actor, JsonContent.Create(request));

    private static Task<HttpResponseMessage> RecoveryReadiness(HttpClient client, Participant actor, RecoveryReadinessRequest request) =>
        Send(client, actor, HttpMethod.Post, "recovery/readiness", request);

    private static Task<HttpResponseMessage> RecoveryContent(HttpClient client, Participant actor, HttpContent content)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{actor.SessionId:D}/recovery") { Content = content };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", actor.Credential);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> Ticket(HttpClient client, Participant actor, string? cycleId) =>
        Send(client, actor, HttpMethod.Post, "connection-ticket" + (cycleId is null ? string.Empty : "?recoveryCycleId=" + cycleId), null);

    private static Task<HttpResponseMessage> Send(HttpClient client, Participant actor, HttpMethod method, string path, object? body)
    {
        var request = new HttpRequestMessage(method, $"/api/sessions/{actor.SessionId:D}/{path}");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", actor.Credential);
        if (body is not null) request.Content = JsonContent.Create(body);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private sealed record Participant(Guid SessionId, Guid ParticipantId, string Credential, string Code);
    private sealed record Pair(Participant Creator, Participant Joiner);
    private sealed record Status(long Revision, string TransportStatus, string Epoch, string Generation, int RemainingTickets);
    private sealed record Fixture(WebApplicationFactory<Program> Factory, TestClock Clock) : IDisposable
    {
        public void Dispose() => Factory.Dispose();
    }
    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 24, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan duration) => _now += duration;
    }
    private sealed class TestCodes : IPairingCodeGenerator
    {
        private int _next;
        public string Generate() => Interlocked.Increment(ref _next).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }
}
