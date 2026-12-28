using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class TransferApiTests
{
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new() { BaseAddress = new Uri("https://localhost"), AllowAutoRedirect = false };

    [Fact]
    public async Task Current_transfer_exposes_each_authenticated_participants_cursor_and_reconciles_mutations()
    {
        var clock = new TestClock(); using var fixture = Create(clock); using var client = fixture.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        using var empty = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.CreatorCredential);
        using var emptyJson = JsonDocument.Parse(await empty.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(JsonValueKind.Null, emptyJson.RootElement.GetProperty("transfer").ValueKind);
        Assert.Equal(1, emptyJson.RootElement.GetProperty("nextAdmissionSequence").GetInt64());
        Assert.Equal(JsonValueKind.Null, emptyJson.RootElement.GetProperty("nextOperationSequence").ValueKind);
        var admissionId = Guid.NewGuid();
        var admissionBody = new { operationId = admissionId, admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
            kind = "File", declaredBytes = 10, fileName = "sample.bin", mimeHint = "application/octet-stream" };
        using var admitted = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential,
            admissionBody);
        Assert.Equal(HttpStatusCode.Created, admitted.StatusCode);
        Assert.Equal("no-store", admitted.Headers.CacheControl?.ToString());
        using var admittedJson = JsonDocument.Parse(await admitted.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.False(admittedJson.RootElement.TryGetProperty("credential", out _));
        Assert.False(admittedJson.RootElement.TryGetProperty("pairingCode", out _));
        var transfer = admittedJson.RootElement.GetProperty("transfer"); var transferId = transfer.GetProperty("transferId").GetGuid();
        var epoch = transfer.GetProperty("negotiationEpoch").GetInt64();
        var generation = transfer.GetProperty("readinessGeneration").GetInt64();
        Assert.Equal("Requested", transfer.GetProperty("status").GetString());
        Assert.Equal(2, admittedJson.RootElement.GetProperty("nextAdmissionSequence").GetInt64());
        Assert.Equal(1, admittedJson.RootElement.GetProperty("nextOperationSequence").GetInt64());

        using var senderCurrent = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.CreatorCredential);
        using var receiverCurrent = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.JoinerCredential);
        using var senderJson = JsonDocument.Parse(await senderCurrent.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        using var receiverJson = JsonDocument.Parse(await receiverCurrent.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(1, senderJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
        Assert.Equal(1, receiverJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
        Assert.Equal(transferId, receiverJson.RootElement.GetProperty("transfer").GetProperty("transferId").GetGuid());

        var decisionId = Guid.NewGuid();
        using var accepted = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.JoinerCredential,
            new { operationId = decisionId, operationSequence = 1, expectedRevision = 1, decision = "Accept", expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation });
        Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        using var acceptedJson = JsonDocument.Parse(await accepted.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(2, acceptedJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
        Assert.True(acceptedJson.RootElement.GetProperty("replayed").ValueKind == JsonValueKind.False);

        using var duplicate = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.JoinerCredential,
            new { operationId = decisionId, operationSequence = 1, expectedRevision = 1, decision = "Accept", expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation });
        using var duplicateJson = JsonDocument.Parse(await duplicate.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK, duplicate.StatusCode);
        Assert.True(duplicateJson.RootElement.GetProperty("replayed").GetBoolean());
        Assert.Equal(2, duplicateJson.RootElement.GetProperty("nextOperationSequence").GetInt64());

        using var senderAfterDecision = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.CreatorCredential);
        using var senderAfterDecisionJson = JsonDocument.Parse(await senderAfterDecision.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(1, senderAfterDecisionJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
        using var stale = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2 });
        Assert.Equal(HttpStatusCode.Forbidden, stale.StatusCode);
        using var retained = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/{transferId}", pair.CreatorCredential);
        Assert.Equal(HttpStatusCode.OK, retained.StatusCode);

        var startId = Guid.NewGuid();
        using var started = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = startId, operationSequence = 1, expectedRevision = 2, expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation });
        Assert.Equal(HttpStatusCode.OK, started.StatusCode);
        using var staleStart = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 3, expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation });
        Assert.Equal(HttpStatusCode.Conflict, staleStart.StatusCode);
        var cancelId = Guid.NewGuid();
        using var cancelled = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/cancel", pair.CreatorCredential,
            new { operationId = cancelId, operationSequence = 2, expectedRevision = 3 });
        Assert.Equal(HttpStatusCode.OK, cancelled.StatusCode);
        using var cancelledJson = JsonDocument.Parse(await cancelled.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(3, cancelledJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
        using var terminal = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.JoinerCredential);
        using var terminalJson = JsonDocument.Parse(await terminal.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Cancelled", terminalJson.RootElement.GetProperty("transfer").GetProperty("status").GetString());
        Assert.Equal(2, terminalJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
        clock.Advance(TimeSpan.FromSeconds(31));
        using var absent = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.JoinerCredential);
        using var absentJson = JsonDocument.Parse(await absent.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(JsonValueKind.Null, absentJson.RootElement.GetProperty("transfer").ValueKind);
        Assert.Equal(JsonValueKind.Null, absentJson.RootElement.GetProperty("nextOperationSequence").ValueKind);
        using var oldAdmission = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential, admissionBody);
        Assert.Equal(HttpStatusCode.Conflict, oldAdmission.StatusCode);
        Assert.Equal("transfer_result_expired", await ReadCode(oldAdmission));
    }

    [Fact]
    public async Task Api_validates_metadata_and_rejects_unauthorized_or_missing_transfers_without_disclosure()
    {
        using var fixture = Create(); using var client = fixture.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        using var invalid = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "File", declaredBytes = 104_857_601L, fileName = "../unsafe.bin" });
        Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
        Assert.Equal("no-store", invalid.Headers.CacheControl?.ToString());

        var invalidCode = await ReadCode(invalid);
        Assert.Equal("invalid_transfer_request", invalidCode);
        using var unauthenticated = await client.GetAsync($"/api/sessions/{pair.SessionId}/transfers/current", TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);
        Assert.Equal("Bearer", unauthenticated.Headers.WwwAuthenticate.Single().Scheme);
        using var missing = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/{Guid.NewGuid()}", pair.CreatorCredential);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        using var wrongSession = await Send(client, HttpMethod.Get, $"/api/sessions/{Guid.NewGuid()}/transfers/current", pair.CreatorCredential);
        Assert.Equal(HttpStatusCode.Unauthorized, wrongSession.StatusCode);
    }

    [Fact]
    public async Task Admission_duplicate_and_busy_result_reconcile_without_replaying_transfer_creation()
    {
        using var fixture = Create(); using var client = fixture.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        var body = new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
            kind = "Text", declaredBytes = 3, utf16CodeUnits = 3, utf8PayloadBytes = 3 };
        using var first = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential, body);
        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        using var replay = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential, body);
        Assert.Equal(HttpStatusCode.Created, replay.StatusCode);
        using var replayJson = JsonDocument.Parse(await replay.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.True(replayJson.RootElement.GetProperty("replayed").GetBoolean());

        using var busy = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "Link", declaredBytes = 1, utf16CodeUnits = 1, utf8PayloadBytes = 1 });
        Assert.Equal(HttpStatusCode.Conflict, busy.StatusCode);
        var busyCode = await ReadCode(busy);
        Assert.Equal("transfer_busy", busyCode);
        using var current = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.JoinerCredential);
        using var json = JsonDocument.Parse(await current.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(2, json.RootElement.GetProperty("nextAdmissionSequence").GetInt64());
        Assert.Equal(1, json.RootElement.GetProperty("nextOperationSequence").GetInt64());
    }

    [Fact]
    public async Task Transfer_progression_requires_the_current_transport_binding()
    {
        using var fixture = Create(); using var client = fixture.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        using var admitted = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "File", declaredBytes = 1, fileName = "sample.bin" });
        using var admittedJson = JsonDocument.Parse(await admitted.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var transfer = admittedJson.RootElement.GetProperty("transfer");
        var transferId = transfer.GetProperty("transferId").GetGuid();
        var epoch = transfer.GetProperty("negotiationEpoch").GetInt64();
        var generation = transfer.GetProperty("readinessGeneration").GetInt64();

        using var missingBinding = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept" });
        Assert.Equal(HttpStatusCode.Conflict, missingBinding.StatusCode);
        Assert.Equal("stale_transfer_transport", await ReadCode(missingBinding));

        using var accepted = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept",
                expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation });
        Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);

        using var staleEpoch = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2,
                expectedNegotiationEpoch = epoch + 1, expectedReadinessGeneration = generation });
        Assert.Equal("stale_transfer_transport", await ReadCode(staleEpoch));
        using var staleGeneration = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2,
                expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation + 1 });
        Assert.Equal("stale_transfer_transport", await ReadCode(staleGeneration));

        using var started = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2,
                expectedNegotiationEpoch = epoch, expectedReadinessGeneration = generation });
        Assert.Equal(HttpStatusCode.OK, started.StatusCode);
    }

    [Fact]
    public async Task All_transfer_lifecycle_endpoints_preserve_the_authoritative_transition_order()
    {
        using var factory = Create(); using var client = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        using var created = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "Text", declaredBytes = 3, utf16CodeUnits = 3, utf8PayloadBytes = 3 });
        using var createdJson = JsonDocument.Parse(await created.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var transferId = createdJson.RootElement.GetProperty("transfer").GetProperty("transferId").GetGuid();
        using var receiverDecision = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept", expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, receiverDecision.StatusCode);
        using var senderStart = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, senderStart.StatusCode);
        using var progress = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/progress", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 3, receivedBytes = 3, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, progress.StatusCode);
        using var verifying = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/verifying", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 3, expectedRevision = 3, receivedBytes = 3, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, verifying.StatusCode);
        using var receiverOutcome = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/outcome", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 4, expectedRevision = 4, outcome = "Succeeded", acknowledgementConfirmed = true, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, receiverOutcome.StatusCode);
        using var senderOutcome = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/outcome", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 5, outcome = "Succeeded", acknowledgementConfirmed = true, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, senderOutcome.StatusCode);
        using var final = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/{transferId}", pair.JoinerCredential);
        using var finalJson = JsonDocument.Parse(await final.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Completed", finalJson.RootElement.GetProperty("transfer").GetProperty("status").GetString());
        Assert.Equal(5, finalJson.RootElement.GetProperty("nextOperationSequence").GetInt64());
    }

    [Fact]
    public async Task Creator_and_joiner_roles_are_enforced_for_both_transfer_directions_over_http()
    {
        using var factory = Create(); using var client = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        using var admitted = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "Text", declaredBytes = 3, utf16CodeUnits = 3, utf8PayloadBytes = 3 });
        Assert.Equal(HttpStatusCode.Created, admitted.StatusCode);
        using var admittedJson = JsonDocument.Parse(await admitted.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var transferId = admittedJson.RootElement.GetProperty("transfer").GetProperty("transferId").GetGuid();

        using var senderDecision = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept" });
        Assert.Equal(HttpStatusCode.Forbidden, senderDecision.StatusCode);
        using var wrongSession = await SendJson(client, HttpMethod.Post, $"/api/sessions/{Guid.NewGuid()}/transfers/{transferId}/decision", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept" });
        Assert.Equal(HttpStatusCode.Unauthorized, wrongSession.StatusCode);

        using var receiverDecision = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept", expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, receiverDecision.StatusCode);
        using var receiverStart = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2 });
        Assert.Equal(HttpStatusCode.Forbidden, receiverStart.StatusCode);

        using var senderStart = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, senderStart.StatusCode);
        using var senderProgress = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/progress", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 3, receivedBytes = 3 });
        Assert.Equal(HttpStatusCode.Forbidden, senderProgress.StatusCode);

        using var receiverProgress = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/progress", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 3, receivedBytes = 3, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, receiverProgress.StatusCode);
        using var verifying = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/verifying", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 3, expectedRevision = 3, receivedBytes = 3, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, verifying.StatusCode);
        using var receiverOutcome = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/outcome", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 4, expectedRevision = 4, outcome = "Succeeded", acknowledgementConfirmed = true, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, receiverOutcome.StatusCode);
        using var verifyingSnapshot = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/{transferId}", pair.JoinerCredential);
        using var verifyingJson = JsonDocument.Parse(await verifyingSnapshot.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Verifying", verifyingJson.RootElement.GetProperty("transfer").GetProperty("status").GetString());
        Assert.True(verifyingJson.RootElement.GetProperty("transfer").GetProperty("receiverReportedSuccess").GetBoolean());
        Assert.False(verifyingJson.RootElement.GetProperty("transfer").GetProperty("senderReportedSuccess").GetBoolean());

        using var senderOutcome = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/outcome", pair.JoinerCredential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 5, outcome = "Succeeded", acknowledgementConfirmed = true, expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 });
        Assert.Equal(HttpStatusCode.OK, senderOutcome.StatusCode);
        using var final = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/{transferId}", pair.CreatorCredential);
        using var finalJson = JsonDocument.Parse(await final.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Completed", finalJson.RootElement.GetProperty("transfer").GetProperty("status").GetString());
        Assert.True(finalJson.RootElement.GetProperty("transfer").GetProperty("receiverReportedSuccess").GetBoolean());
        Assert.True(finalJson.RootElement.GetProperty("transfer").GetProperty("senderReportedSuccess").GetBoolean());
    }

    [Fact]
    public async Task Progress_pre_limit_rejects_before_exhausting_shared_per_ip_capacity()
    {
        using var factory = Create(("RequestsPerIpPerMinute", "2")); using var client = factory.CreateClient(ClientOptions);
        using var first = await SendJson(client, HttpMethod.Post, $"/api/sessions/{Guid.NewGuid()}/transfers/{Guid.NewGuid()}/progress", "invalid",
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, receivedBytes = 1 });
        using var second = await SendJson(client, HttpMethod.Post, $"/api/sessions/{Guid.NewGuid()}/transfers/{Guid.NewGuid()}/progress", "invalid",
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, receivedBytes = 1 });
        Assert.Equal(HttpStatusCode.Unauthorized, first.StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, second.StatusCode);
        using var health = await client.GetAsync("/health", TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
    }

    [Fact]
    public async Task Progress_endpoint_has_a_30_per_minute_authenticated_participant_limit()
    {
        using var factory = Create(); using var client = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(client);
        using var admitted = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers", pair.CreatorCredential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "Text", declaredBytes = 1, utf16CodeUnits = 1, utf8PayloadBytes = 1 });
        using var admittedJson = JsonDocument.Parse(await admitted.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var transferId = admittedJson.RootElement.GetProperty("transfer").GetProperty("transferId").GetGuid();
        var limited = 0;
        for (var index = 0; index < 31; index++)
        {
            using var response = await SendJson(client, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/progress", pair.JoinerCredential,
                new { operationId = Guid.NewGuid(), operationSequence = index + 1, expectedRevision = 1, receivedBytes = 1 });
            if (index < 30) Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            else { Assert.Equal(HttpStatusCode.TooManyRequests, response.StatusCode); limited++; }
        }
        Assert.Equal(1, limited);
        using var otherParticipant = await Send(client, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.CreatorCredential);
        Assert.Equal(HttpStatusCode.OK, otherParticipant.StatusCode);
    }

    private static async Task<PairData> ConnectedPair(HttpClient client)
    {
        using var created = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var createdJson = JsonDocument.Parse(await created.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = createdJson.RootElement; var sessionId = root.GetProperty("sessionId").GetGuid();
        var creatorId = root.GetProperty("participantId").GetGuid(); var creatorCredential = root.GetProperty("credential").GetString()!;
        var code = root.GetProperty("pairingCode").GetString()!;
        using var joined = await client.PostAsJsonAsync("/api/sessions/join", new { pairingCode = code }, TestContext.Current.CancellationToken);
        using var joinedJson = JsonDocument.Parse(await joined.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var join = joinedJson.RootElement; var joinerId = join.GetProperty("participantId").GetGuid(); var joinerCredential = join.GetProperty("credential").GetString()!;
        using var approved = await SendJson(client, HttpMethod.Post, $"/api/sessions/{sessionId}/approve", creatorCredential, new { pendingParticipantId = joinerId });
        Assert.Equal(HttpStatusCode.OK, approved.StatusCode);
        using var creatorConnected = await Send(client, HttpMethod.Post, $"/api/sessions/{sessionId}/connected", creatorCredential);
        using var joinerConnected = await Send(client, HttpMethod.Post, $"/api/sessions/{sessionId}/connected", joinerCredential);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode); Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        using var status = await Send(client, HttpMethod.Get, $"/api/sessions/{sessionId}", creatorCredential);
        using var statusJson = JsonDocument.Parse(await status.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        return new(sessionId, creatorId, joinerId, creatorCredential, joinerCredential, statusJson.RootElement.GetProperty("revision").GetInt64());
    }

    private static Task<HttpResponseMessage> Send(HttpClient client, HttpMethod method, string path, string credential)
    {
        var request = new HttpRequestMessage(method, path); request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> SendJson(HttpClient client, HttpMethod method, string path, string credential, object body)
    {
        var request = new HttpRequestMessage(method, path) { Content = JsonContent.Create(body) };
        if (credential != "invalid") request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static async Task<string> ReadCode(HttpResponseMessage response)
    {
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        return json.RootElement.GetProperty("code").GetString()!;
    }

    private static WebApplicationFactory<Program> Create(params (string Key, string Value)[] settings) => Create(TimeProvider.System, settings);

    private static WebApplicationFactory<Program> Create(TimeProvider clock, params (string Key, string Value)[] settings) => new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
    {
        foreach (var setting in settings) builder.UseSetting($"DropLink:RateLimiting:{setting.Key}", setting.Value);
        builder.ConfigureTestServices(services =>
        {
            services.RemoveAll<ISessionManager>();
            services.AddSingleton<ISessionManager>(_ => new InMemorySessionManager(SessionOptions.Default, clock,
                new CodeGenerator(), new CryptographicCredentialService()));
        });
    });

    private sealed record PairData(Guid SessionId, Guid CreatorId, Guid JoinerId, string CreatorCredential, string JoinerCredential, long SessionRevision);
    private sealed class CodeGenerator : IPairingCodeGenerator { private int _code; public string Generate() => Interlocked.Increment(ref _code).ToString("D6", System.Globalization.CultureInfo.InvariantCulture); }
    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 8, 1, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan duration) => _now += duration;
    }
}
