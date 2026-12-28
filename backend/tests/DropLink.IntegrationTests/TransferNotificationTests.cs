using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using DropLink.Api.RealTime;
using DropLink.Api.Sessions;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class TransferNotificationTests
{
    private const string Origin = "https://client.example";
    private static readonly ConditionalWeakTable<WebSocket, SocketReader> Readers = new();
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false
    };

    [Fact]
    public async Task Admission_targets_receiver_and_committed_lifecycle_and_coalesced_progress_reach_both_participants()
    {
        var clock = new TestClock();
        using var factory = CreateFactory(clock);
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        var unrelatedPair = await ConnectedPair(http);
        using var unrelatedSocket = await Connect(factory, http, unrelatedPair.Creator);

        var admission = await Admit(http, pair, "sample.bin");
        using (var requested = await ReceiveEvent(receiverSocket, "TransferRequested"))
        {
            var root = requested.RootElement.GetProperty("arguments")[0];
            Assert.Equal(pair.SessionId, root.GetProperty("sessionId").GetGuid());
            Assert.Equal(admission.TransferId, root.GetProperty("transferId").GetGuid());
            Assert.Equal(admission.TransferRevision, root.GetProperty("transferRevision").GetInt64());
            Assert.Equal("File", root.GetProperty("kind").GetString());
            Assert.False(root.TryGetProperty("utf16CodeUnits", out _));
            Assert.False(root.TryGetProperty("utf8PayloadBytes", out _));
            Assert.DoesNotContain("credential", requested.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("pairingCode", requested.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
        }
        await AssertNoEvent(senderSocket, "TransferRequested");
        await AssertNoEvent(unrelatedSocket, "TransferRequested");

        var decisionId = Guid.NewGuid();
        using (var accepted = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/decision", pair.Joiner.Credential,
            new { operationId = decisionId, operationSequence = 1, expectedRevision = 1, decision = "Accept",
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        using var senderAccepted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverAccepted = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        Assert.Equal("Accepted", senderAccepted.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());
        Assert.Equal(senderAccepted.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64(),
            receiverAccepted.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64());

        using (var duplicate = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/decision", pair.Joiner.Credential,
            new { operationId = decisionId, operationSequence = 1, expectedRevision = 1, decision = "Accept",
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, duplicate.StatusCode);
        await AssertNoEvent(senderSocket, "TransferStateChanged");
        await AssertNoEvent(receiverSocket, "TransferStateChanged");

        using (var started = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/start", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2,
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, started.StatusCode);
        using var senderStarted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverStarted = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        Assert.Equal("Transferring", senderStarted.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());

        using (var progress = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/progress", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 3, receivedBytes = 1,
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, progress.StatusCode);
        using var immediate = await ReceiveEvent(receiverSocket, "TransferProgress");
        using var immediateSender = await ReceiveEvent(senderSocket, "TransferProgress");
        Assert.Equal(1, immediate.RootElement.GetProperty("arguments")[0].GetProperty("receivedBytes").GetInt64());

        clock.Advance(TimeSpan.FromSeconds(1));
        using (var progress = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/progress", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 3, expectedRevision = 4, receivedBytes = 2,
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, progress.StatusCode);
        clock.Advance(TimeSpan.FromSeconds(1));
        using (var progress = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/progress", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 4, expectedRevision = 5, receivedBytes = 3,
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, progress.StatusCode);
        clock.Advance(TimeSpan.FromSeconds(2));
        await factory.Services.GetRequiredService<SessionNotificationPublisher>().FlushPendingTransferProgressAsync();
        using var coalesced = await ReceiveEvent(senderSocket, "TransferProgress");
        using var coalescedReceiver = await ReceiveEvent(receiverSocket, "TransferProgress");
        Assert.Equal(3, coalesced.RootElement.GetProperty("arguments")[0].GetProperty("receivedBytes").GetInt64());
        Assert.Equal(3, coalescedReceiver.RootElement.GetProperty("arguments")[0].GetProperty("receivedBytes").GetInt64());

        using var cancelled = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/cancel", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 6 });
        Assert.Equal(HttpStatusCode.OK, cancelled.StatusCode);
        using var cancelledJson = JsonDocument.Parse(await cancelled.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cancelledTransfer = cancelledJson.RootElement.GetProperty("transfer");
        using var senderCancelled = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverCancelled = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        var senderCancellation = senderCancelled.RootElement.GetProperty("arguments")[0];
        var receiverCancellation = receiverCancelled.RootElement.GetProperty("arguments")[0];
        Assert.Equal("Cancelled", senderCancellation.GetProperty("state").GetString());
        Assert.Equal("participant_cancelled", senderCancellation.GetProperty("reasonCode").GetString());
        Assert.Equal(cancelledTransfer.GetProperty("transferRevision").GetInt64(), senderCancellation.GetProperty("transferRevision").GetInt64());
        Assert.Equal(cancelledTransfer.GetProperty("sessionRevision").GetInt64(), senderCancellation.GetProperty("sessionRevision").GetInt64());
        Assert.Equal(senderCancellation.GetProperty("transferRevision").GetInt64(), receiverCancellation.GetProperty("transferRevision").GetInt64());
        Assert.Equal("participant_cancelled", receiverCancellation.GetProperty("reasonCode").GetString());
        foreach (var sensitiveName in new[] { "credential", "pairingCode", "ticket" })
        {
            Assert.DoesNotContain(sensitiveName, senderCancelled.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(sensitiveName, receiverCancelled.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
        }
        clock.Advance(TimeSpan.FromSeconds(5));
        await factory.Services.GetRequiredService<SessionNotificationPublisher>().FlushPendingTransferProgressAsync();
        await AssertNoEvent(senderSocket, "TransferProgress");
        await AssertNoEvent(receiverSocket, "TransferProgress");
    }

    [Fact]
    public async Task Transport_interruption_publishes_failed_transfer_state_to_both_participants()
    {
        using var factory = CreateFactory(new TestClock());
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        var admission = await Admit(http, pair, "interrupted.bin");
        using var requested = await ReceiveEvent(receiverSocket, "TransferRequested");
        using (var accepted = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/decision", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = admission.TransferRevision, decision = "Accept",
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        _ = await ReceiveEvent(senderSocket, "TransferStateChanged");
        _ = await ReceiveEvent(receiverSocket, "TransferStateChanged");

        using var acceptedSession = await Send(http, HttpMethod.Get, $"/api/sessions/{pair.SessionId}", pair.Creator.Credential);
        using var acceptedSessionJson = JsonDocument.Parse(await acceptedSession.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        using var startRecovery = await SendJson(http, $"/api/sessions/{pair.SessionId}/recovery", pair.Creator.Credential,
            new { requestId = Guid.NewGuid().ToString("D"), operation = "startTransport",
                expectedSessionRevision = acceptedSessionJson.RootElement.GetProperty("revision").GetInt64(),
                recoveryCycleId = (string?)null, negotiationEpoch = admission.NegotiationEpoch.ToString(System.Globalization.CultureInfo.InvariantCulture),
                readinessGeneration = admission.ReadinessGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture) });
        Assert.Equal(HttpStatusCode.OK, startRecovery.StatusCode);
        using var recoveryJson = JsonDocument.Parse(await startRecovery.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = recoveryJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetString();
        var revision = recoveryJson.RootElement.GetProperty("revision").GetInt64();
        using var lost = await SendJson(http, $"/api/sessions/{pair.SessionId}/recovery/readiness", pair.Creator.Credential,
            new { requestId = Guid.NewGuid().ToString("D"), report = "transportLost", expectedSessionRevision = revision,
                recoveryCycleId = cycleId, negotiationEpoch = admission.NegotiationEpoch.ToString(System.Globalization.CultureInfo.InvariantCulture),
                readinessGeneration = admission.ReadinessGeneration.ToString(System.Globalization.CultureInfo.InvariantCulture) });
        Assert.Equal(HttpStatusCode.OK, lost.StatusCode);

        using var senderFailed = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverFailed = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        var senderState = senderFailed.RootElement.GetProperty("arguments")[0];
        var receiverState = receiverFailed.RootElement.GetProperty("arguments")[0];
        Assert.Equal("Failed", senderState.GetProperty("state").GetString());
        Assert.Equal("transport_interrupted", senderState.GetProperty("reasonCode").GetString());
        Assert.Equal(admission.TransferId, senderState.GetProperty("transferId").GetGuid());
        Assert.Equal(senderState.GetProperty("transferRevision").GetInt64(), receiverState.GetProperty("transferRevision").GetInt64());
        Assert.Equal("transport_interrupted", receiverState.GetProperty("reasonCode").GetString());
    }

    [Fact]
    public async Task Operation_triggered_consent_expiration_is_published_and_rest_remains_authoritative()
    {
        var clock = new TestClock();
        using var factory = CreateFactory(clock, ("ConsentLifetime", "00:00:02"));
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        var admission = await Admit(http, pair, "expiry.bin");
        using var requested = await ReceiveEvent(receiverSocket, "TransferRequested");

        clock.Advance(TimeSpan.FromSeconds(2));
        using var reconciliation = await Send(http, HttpMethod.Get,
            $"/api/sessions/{pair.SessionId}/transfers/current", pair.Creator.Credential);
        Assert.Equal(HttpStatusCode.OK, reconciliation.StatusCode);
        using var senderExpired = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverExpired = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        var state = senderExpired.RootElement.GetProperty("arguments")[0];
        Assert.Equal("Rejected", state.GetProperty("state").GetString());
        Assert.Equal("consent_expired", state.GetProperty("reasonCode").GetString());
        Assert.Equal(admission.TransferId, state.GetProperty("transferId").GetGuid());
        using var retained = await Send(http, HttpMethod.Get,
            $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}", pair.Joiner.Credential);
        using var retainedJson = JsonDocument.Parse(await retained.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Rejected", retainedJson.RootElement.GetProperty("transfer").GetProperty("status").GetString());
    }

    [Fact]
    public async Task Receiver_rejection_publishes_the_committed_terminal_state_to_both_approved_participants()
    {
        using var factory = CreateFactory(new TestClock());
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        var admission = await Admit(http, pair, "rejected.bin");
        using var requested = await ReceiveEvent(receiverSocket, "TransferRequested");

        using var rejected = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/decision", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Reject" });
        Assert.Equal(HttpStatusCode.OK, rejected.StatusCode);
        using var rejectedJson = JsonDocument.Parse(await rejected.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var rejectedTransfer = rejectedJson.RootElement.GetProperty("transfer");
        using var senderState = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverState = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        var senderPayload = senderState.RootElement.GetProperty("arguments")[0];
        Assert.Equal("Rejected", senderPayload.GetProperty("state").GetString());
        Assert.Equal("receiver_rejected", senderPayload.GetProperty("reasonCode").GetString());
        Assert.Equal(admission.TransferId, senderPayload.GetProperty("transferId").GetGuid());
        Assert.Equal(rejectedTransfer.GetProperty("transferRevision").GetInt64(), senderPayload.GetProperty("transferRevision").GetInt64());
        Assert.Equal(rejectedTransfer.GetProperty("sessionRevision").GetInt64(), senderPayload.GetProperty("sessionRevision").GetInt64());
        Assert.Equal(senderPayload.GetProperty("transferRevision").GetInt64(),
            receiverState.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64());
        Assert.Equal("receiver_rejected", receiverState.RootElement.GetProperty("arguments")[0].GetProperty("reasonCode").GetString());
        foreach (var sensitiveName in new[] { "credential", "pairingCode", "ticket" })
        {
            Assert.DoesNotContain(sensitiveName, senderState.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(sensitiveName, receiverState.RootElement.GetRawText(), StringComparison.OrdinalIgnoreCase);
        }

        using var current = await Send(http, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.Creator.Credential);
        Assert.Equal(HttpStatusCode.OK, current.StatusCode);
        using var currentJson = JsonDocument.Parse(await current.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Rejected", currentJson.RootElement.GetProperty("transfer").GetProperty("status").GetString());
    }

    [Fact]
    public async Task Operation_triggered_transfer_inactivity_expiration_is_published_to_both_participants()
    {
        var clock = new TestClock();
        using var factory = CreateFactory(clock);
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        var admission = await Admit(http, pair, "inactive.bin");
        using var requested = await ReceiveEvent(receiverSocket, "TransferRequested");

        using (var accepted = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/decision", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept",
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        using var senderAccepted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverAccepted = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        using (var started = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{admission.TransferId}/start", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2,
                expectedNegotiationEpoch = admission.NegotiationEpoch, expectedReadinessGeneration = admission.ReadinessGeneration }))
            Assert.Equal(HttpStatusCode.OK, started.StatusCode);
        using var senderStarted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverStarted = await ReceiveEvent(receiverSocket, "TransferStateChanged");

        clock.Advance(TimeSpan.FromSeconds(60));
        using var reconciliation = await Send(http, HttpMethod.Get,
            $"/api/sessions/{pair.SessionId}/transfers/current", pair.Joiner.Credential);
        Assert.Equal(HttpStatusCode.OK, reconciliation.StatusCode);
        using var senderFailed = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverFailed = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        var state = senderFailed.RootElement.GetProperty("arguments")[0];
        Assert.Equal("Failed", state.GetProperty("state").GetString());
        Assert.Equal("transfer_inactivity", state.GetProperty("reasonCode").GetString());
        Assert.Equal(admission.TransferId, state.GetProperty("transferId").GetGuid());
        Assert.Equal(state.GetProperty("transferRevision").GetInt64(),
            receiverFailed.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64());
    }

    [Fact]
    public async Task Hosted_cleanup_publishes_bounded_transfer_expiration_events()
    {
        var clock = new TestClock();
        using var factory = CreateFactoryWithCleanup(clock, ("ConsentLifetime", "00:00:02"));
        using var http = factory.CreateClient(ClientOptions);
        Assert.Contains(factory.Services.GetServices<IHostedService>(), service => service is SessionCleanupService);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        var admission = await Admit(http, pair, "periodic.bin");
        using var requested = await ReceiveEvent(receiverSocket, "TransferRequested");

        // Transfer deadline elapsed at two seconds; configured lifecycle cleanup scans every 30 seconds.
        clock.Advance(TimeSpan.FromSeconds(30));
        clock.FireTimer();
        using var senderExpired = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverExpired = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        var state = senderExpired.RootElement.GetProperty("arguments")[0];
        Assert.Equal("Rejected", state.GetProperty("state").GetString());
        Assert.Equal("consent_expired", state.GetProperty("reasonCode").GetString());
        Assert.Equal(admission.TransferId, state.GetProperty("transferId").GetGuid());
        Assert.Equal(state.GetProperty("transferRevision").GetInt64(),
            receiverExpired.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64());
    }

    [Fact]
    public async Task Parent_session_termination_revokes_active_transfer_and_physically_terminates_connections()
    {
        using var factory = CreateFactory(new TestClock());
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        _ = await Admit(http, pair, "active.bin");
        using var requested = await ReceiveEvent(receiverSocket, "TransferRequested");

        using (var close = await Send(http, HttpMethod.Post, $"/api/sessions/{pair.SessionId}/close", pair.Creator.Credential))
            Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        using var senderTerminated = await ReceiveEvent(senderSocket, "SessionTerminated");
        using var receiverTerminated = await ReceiveEvent(receiverSocket, "SessionTerminated");
        Assert.Equal("Closed", senderTerminated.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());
        await AssertSocketTerminated(senderSocket);
        await AssertSocketTerminated(receiverSocket);
        using var revoked = await Send(http, HttpMethod.Get, $"/api/sessions/{pair.SessionId}/transfers/current", pair.Joiner.Credential);
        Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
    }

    [Fact]
    public async Task Verification_and_bilateral_outcomes_publish_each_committed_state_in_order()
    {
        using var factory = CreateFactory(new TestClock());
        using var http = factory.CreateClient(ClientOptions);
        var pair = await ConnectedPair(http);
        using var senderSocket = await Connect(factory, http, pair.Creator);
        using var receiverSocket = await Connect(factory, http, pair.Joiner);
        using var admitted = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "Text", declaredBytes = 3, utf16CodeUnits = 3, utf8PayloadBytes = 3 });
        Assert.Equal(HttpStatusCode.Created, admitted.StatusCode);
        using var admittedJson = JsonDocument.Parse(await admitted.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var transferId = admittedJson.RootElement.GetProperty("transfer").GetProperty("transferId").GetGuid();
        using var requestNotice = await ReceiveEvent(receiverSocket, "TransferRequested");

        using (var accepted = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/decision", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 1, decision = "Accept",
                expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 }))
            Assert.Equal(HttpStatusCode.OK, accepted.StatusCode);
        using var senderAccepted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverAccepted = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        using (var started = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/start", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 1, expectedRevision = 2,
                expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 }))
            Assert.Equal(HttpStatusCode.OK, started.StatusCode);
        using var senderStarted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverStarted = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        using (var progress = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/progress", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 3, receivedBytes = 3,
                expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 }))
            Assert.Equal(HttpStatusCode.OK, progress.StatusCode);
        using var senderProgress = await ReceiveEvent(senderSocket, "TransferProgress");
        using var receiverProgress = await ReceiveEvent(receiverSocket, "TransferProgress");
        using (var verifying = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/verifying", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 3, expectedRevision = 4, receivedBytes = 3,
                expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 }))
            Assert.Equal(HttpStatusCode.OK, verifying.StatusCode);
        using var senderVerifying = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverVerifying = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        Assert.Equal("Verifying", senderVerifying.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());

        using (var receiverOutcome = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/outcome", pair.Joiner.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 4, expectedRevision = 5, outcome = "Succeeded", acknowledgementConfirmed = true,
                expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 }))
            Assert.Equal(HttpStatusCode.OK, receiverOutcome.StatusCode);
        using var senderReported = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverReported = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        Assert.True(senderReported.RootElement.GetProperty("arguments")[0].GetProperty("receiverReportedSuccess").GetBoolean());

        using (var senderOutcome = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers/{transferId}/outcome", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), operationSequence = 2, expectedRevision = 6, outcome = "Succeeded", acknowledgementConfirmed = true,
                expectedNegotiationEpoch = 1, expectedReadinessGeneration = 1 }))
            Assert.Equal(HttpStatusCode.OK, senderOutcome.StatusCode);
        using var senderCompleted = await ReceiveEvent(senderSocket, "TransferStateChanged");
        using var receiverCompleted = await ReceiveEvent(receiverSocket, "TransferStateChanged");
        Assert.Equal("Completed", senderCompleted.RootElement.GetProperty("arguments")[0].GetProperty("state").GetString());
        Assert.True(senderCompleted.RootElement.GetProperty("arguments")[0].GetProperty("senderReportedSuccess").GetBoolean());
        Assert.Equal(senderCompleted.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64(),
            receiverCompleted.RootElement.GetProperty("arguments")[0].GetProperty("transferRevision").GetInt64());
    }

    private static async Task<(Participant Creator, Participant Joiner, Guid SessionId, long SessionRevision)> ConnectedPair(HttpClient http)
    {
        using var created = await http.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var createdJson = JsonDocument.Parse(await created.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var sessionId = createdJson.RootElement.GetProperty("sessionId").GetGuid();
        var creator = new Participant(createdJson.RootElement.GetProperty("participantId").GetGuid(), createdJson.RootElement.GetProperty("credential").GetString()!) { SessionId = sessionId };
        var code = createdJson.RootElement.GetProperty("pairingCode").GetString()!;
        using var joined = await http.PostAsJsonAsync("/api/sessions/join", new { pairingCode = code }, TestContext.Current.CancellationToken);
        using var joinedJson = JsonDocument.Parse(await joined.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var joiner = new Participant(joinedJson.RootElement.GetProperty("participantId").GetGuid(), joinedJson.RootElement.GetProperty("credential").GetString()!) { SessionId = sessionId };
        using var approval = await SendJson(http, $"/api/sessions/{sessionId}/approve", creator.Credential, new { pendingParticipantId = joiner.Id });
        Assert.Equal(HttpStatusCode.OK, approval.StatusCode);
        using var creatorConnected = await Send(http, HttpMethod.Post, $"/api/sessions/{sessionId}/connected", creator.Credential);
        using var joinerConnected = await Send(http, HttpMethod.Post, $"/api/sessions/{sessionId}/connected", joiner.Credential);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        using var status = await Send(http, HttpMethod.Get, $"/api/sessions/{sessionId}", creator.Credential);
        using var statusJson = JsonDocument.Parse(await status.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        return (creator, joiner, sessionId, statusJson.RootElement.GetProperty("revision").GetInt64());
    }

    private static async Task<(Guid TransferId, long TransferRevision, long NegotiationEpoch, long ReadinessGeneration)> Admit(HttpClient http,
        (Participant Creator, Participant Joiner, Guid SessionId, long SessionRevision) pair, string fileName)
    {
        using var response = await SendJson(http, $"/api/sessions/{pair.SessionId}/transfers", pair.Creator.Credential,
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = pair.SessionRevision,
                kind = "File", declaredBytes = 10, fileName, mimeHint = "application/octet-stream" });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var transfer = json.RootElement.GetProperty("transfer");
        return (transfer.GetProperty("transferId").GetGuid(), transfer.GetProperty("transferRevision").GetInt64(),
            transfer.GetProperty("negotiationEpoch").GetInt64(), transfer.GetProperty("readinessGeneration").GetInt64());
    }

    private static WebApplicationFactory<Program> CreateFactory(TimeProvider clock, params (string Key, string Value)[] settings) =>
        CreateFactory(clock, keepCleanupService: false, settings);

    private static WebApplicationFactory<Program> CreateFactoryWithCleanup(TimeProvider clock, params (string Key, string Value)[] settings) =>
        CreateFactory(clock, keepCleanupService: true, settings);

    private static WebApplicationFactory<Program> CreateFactory(TimeProvider clock, bool keepCleanupService,
        params (string Key, string Value)[] settings) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.ConfigureLogging(logging => logging.ClearProviders());
            foreach (var setting in settings) builder.UseSetting($"DropLink:Transfers:{setting.Key}", setting.Value);
            builder.ConfigureTestServices(services =>
            {
                if (!keepCleanupService)
                {
                    foreach (var hosted in services.Where(item => item.ServiceType == typeof(IHostedService) && item.ImplementationType == typeof(SessionCleanupService)).ToArray())
                        services.Remove(hosted);
                }
                services.RemoveAll<SignalRConnectionOptions>();
                services.AddSingleton(SignalRConnectionOptions.FromConfiguration(new ConfigurationBuilder().AddInMemoryCollection(
                    new Dictionary<string, string?> { ["DropLink:SignalR:TrustedOrigins:0"] = Origin }).Build(), 1000));
                services.RemoveAll<TimeProvider>();
                services.AddSingleton<TimeProvider>(clock);
                services.RemoveAll<ISessionManager>();
                services.RemoveAll<InMemorySessionManager>();
                services.AddSingleton<InMemorySessionManager>(provider => new InMemorySessionManager(
                    SessionOptions.Default, clock, provider.GetRequiredService<IPairingCodeGenerator>(),
                    provider.GetRequiredService<ICredentialService>(), provider.GetRequiredService<TransferOptions>()));
                services.AddSingleton<ISessionManager>(provider => provider.GetRequiredService<InMemorySessionManager>());
            });
        });

    private static async Task<WebSocket> Connect(WebApplicationFactory<Program> factory, HttpClient http, Participant participant)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, $"/api/sessions/{participant.SessionId:D}/connection-ticket");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", participant.Credential);
        using var response = await http.SendAsync(request, TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        using var ticketJson = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var ticket = ticketJson.RootElement.GetProperty("ticket").GetString()!;
        var client = factory.Server.CreateWebSocketClient();
        client.ConfigureRequest = message => message.Headers["Origin"] = Origin;
        var socket = await client.ConnectAsync(new Uri($"ws://localhost/hubs/session?sessionId={participant.SessionId:D}&access_token={Uri.EscapeDataString(ticket)}"), TestContext.Current.CancellationToken);
        Readers.Add(socket, new SocketReader());
        var handshake = Encoding.UTF8.GetBytes("{\"protocol\":\"json\",\"version\":1}\u001e");
        await socket.SendAsync(handshake.AsMemory(), WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        var data = new byte[1024];
        var received = await socket.ReceiveAsync(data.AsMemory(), timeout.Token);
        Assert.StartsWith("{}\u001e", Encoding.UTF8.GetString(data, 0, received.Count), StringComparison.Ordinal);
        return socket;
    }

    private static async Task<JsonDocument> ReceiveEvent(WebSocket socket, string target)
    {
        var reader = Readers.GetValue(socket, static _ => new SocketReader());
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        while (true)
        {
            if (reader.Take(target) is { } buffered) return JsonDocument.Parse(buffered);
            while (true)
            {
                var separator = reader.Content.ToString().IndexOf('\u001e');
                if (separator < 0) break;
                var frame = reader.Content.ToString(0, separator);
                reader.Content.Remove(0, separator + 1);
                if (frame.Length == 0) continue;
                using var message = JsonDocument.Parse(frame);
                if (message.RootElement.TryGetProperty("target", out var name) && name.GetString() == target)
                    return JsonDocument.Parse(frame);
                reader.Add(frame);
            }

            var buffer = new byte[4096];
            var received = await socket.ReceiveAsync(buffer.AsMemory(), timeout.Token);
            if (received.MessageType == WebSocketMessageType.Close)
                throw new WebSocketException("WebSocket closed before the requested transfer event.");
            reader.Content.Append(Encoding.UTF8.GetString(buffer, 0, received.Count));
        }
    }

    private static async Task AssertNoEvent(WebSocket socket, string target)
    {
        var reader = Readers.GetValue(socket, static _ => new SocketReader());
        Assert.Null(reader.Take(target));
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromMilliseconds(100));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            var buffer = new byte[4096];
            while (true)
            {
                var received = await socket.ReceiveAsync(buffer.AsMemory(), timeout.Token);
                if (received.MessageType == WebSocketMessageType.Close) throw new WebSocketException("Socket terminated during absence check.");
                reader.Content.Append(Encoding.UTF8.GetString(buffer, 0, received.Count));
                var separator = reader.Content.ToString().IndexOf('\u001e');
                if (separator < 0) continue;
                var frame = reader.Content.ToString(0, separator);
                reader.Content.Remove(0, separator + 1);
                if (frame.Length == 0) continue;
                using var message = JsonDocument.Parse(frame);
                if (message.RootElement.TryGetProperty("target", out var name) && name.GetString() == target)
                    throw new InvalidOperationException("Unexpected SignalR event was received.");
                reader.Add(frame);
            }
        });
    }

    private static async Task AssertSocketTerminated(WebSocket socket)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromSeconds(5));
        var buffer = new byte[1024];
        try
        {
            while (socket.State is WebSocketState.Open or WebSocketState.CloseSent)
            {
                var received = await socket.ReceiveAsync(buffer.AsMemory(), timeout.Token);
                if (received.MessageType == WebSocketMessageType.Close) return;
            }
        }
        catch (WebSocketException) when (socket.State is WebSocketState.Aborted or WebSocketState.Closed or WebSocketState.CloseReceived) { return; }
        Assert.Contains(socket.State, new[] { WebSocketState.Aborted, WebSocketState.Closed, WebSocketState.CloseReceived });
    }

    private static Task<HttpResponseMessage> Send(HttpClient http, HttpMethod method, string path, string credential)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        return http.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> SendJson(HttpClient http, string path, string credential, object body)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body) };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        return http.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private sealed record Participant(Guid Id, string Credential)
    {
        public Guid SessionId { get; init; }
    }

    private sealed class SocketReader
    {
        private readonly Queue<string> _frames = new();
        public StringBuilder Content { get; } = new();
        public void Add(string frame) => _frames.Enqueue(frame);
        public string? Take(string target)
        {
            var count = _frames.Count;
            string? found = null;
            for (var i = 0; i < count; i++)
            {
                var frame = _frames.Dequeue();
                using var message = JsonDocument.Parse(frame);
                if (found is null && message.RootElement.TryGetProperty("target", out var name) && name.GetString() == target)
                    found = frame;
                else _frames.Enqueue(frame);
            }
            return found;
        }
    }

    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset _utcNow = new(2026, 12, 1, 0, 0, 0, TimeSpan.Zero);
        private long _timestamp;
        private ControlledTimer? _timer;
        public override DateTimeOffset GetUtcNow() => _utcNow;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp() => _timestamp;
        public void Advance(TimeSpan duration) { _utcNow += duration; _timestamp += duration.Ticks; }
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) => _timer = new ControlledTimer(callback, state);
        public void FireTimer() => _timer?.Fire();

        private sealed class ControlledTimer : ITimer
        {
            private readonly TimerCallback _callback;
            private readonly object? _state;
            public ControlledTimer(TimerCallback callback, object? state) { _callback = callback; _state = state; }
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { }
            public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
            public void Fire() => _callback(_state);
        }
    }
}
