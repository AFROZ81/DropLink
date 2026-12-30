using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Reflection;
using System.Text;
using System.Text.Json;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SessionSignalingTests
{
    private const string Origin = "https://client.example";
    private const string ValidSdp = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";
    private const string ValidCandidate = "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host";
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false
    };

    [Fact]
    public async Task Authenticated_recovery_ticket_settles_signalr_cycle_after_registered_connection_returns()
    {
        using var setup = await CreateApprovedPairAsync();
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var before = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var started = sessions.StartOrJoinRecovery(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            before.Revision, RecoveryPurpose.SignalROnly);
        Assert.True(started.Succeeded);
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);

        await setup.CreatorSocket.CloseAsync();
        await setup.CreatorSocket.AssertTerminatedAsync();
        Assert.Equal(RecoveryCycleStatus.Active,
            sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!.Recovery!.Status);

        setup.CreatorSocket = await ConnectAsync(setup.Factory, setup.Creator, recoveryCycleId: cycleId);

        Assert.Equal(2, setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>().Snapshot()
            .Count(connection => connection.SessionId == setup.Creator.SessionId));
        Assert.True(setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>()
            .TryGet(setup.Creator.SessionId, setup.Creator.ParticipantId, out var currentCreator));
        Assert.False(currentCreator!.Revoked.IsCancellationRequested);
        var settled = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.Equal(RecoveryCycleStatus.Completed, settled.Recovery!.Status);
        Assert.Equal(RecoveryPurpose.SignalROnly, settled.Recovery.Purpose);
        Assert.Equal(before.LastActivityAt, settled.LastActivityAt);
        Assert.Equal(before.Transport!.NegotiationEpoch, settled.Transport!.NegotiationEpoch);
        Assert.Equal(before.Transport.ReadinessGeneration, settled.Transport.ReadinessGeneration);
    }

    [Fact]
    public async Task Recovery_ticket_consumption_without_registered_connection_does_not_settle_cycle()
    {
        using var setup = await CreateApprovedPairAsync();
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var before = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var started = sessions.StartOrJoinRecovery(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            before.Revision, RecoveryPurpose.SignalROnly);
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);
        var ticketStore = setup.Factory.Services.GetRequiredService<IConnectionTicketStore>();
        var issued = ticketStore.Issue(sessions.Authenticate(setup.Creator.SessionId, setup.Creator.Credential)!, cycleId);
        Assert.True(issued.Succeeded);

        var consumed = ticketStore.ConsumeForConnection(setup.Creator.SessionId, issued.Ticket!.Value);

        Assert.NotNull(consumed);
        Assert.Equal(cycleId, consumed.RecoveryCycleId);
        Assert.Equal(RecoveryCycleStatus.Active,
            sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!.Recovery!.Status);
    }

    [Fact]
    public async Task SignalR_cycle_does_not_complete_when_only_one_of_two_disconnected_participants_reconnects()
    {
        using var setup = await CreateApprovedPairAsync();
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var before = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var started = sessions.StartOrJoinRecovery(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            before.Revision, RecoveryPurpose.SignalROnly);
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);

        await setup.CreatorSocket.CloseAsync();
        await setup.CreatorSocket.AssertTerminatedAsync();
        await setup.JoinerSocket.CloseAsync();
        await setup.JoinerSocket.AssertTerminatedAsync();
        setup.CreatorSocket = await ConnectAsync(setup.Factory, setup.Creator, recoveryCycleId: cycleId);

        var afterCreator = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.Equal(RecoveryCycleStatus.Active, afterCreator.Recovery!.Status);
        Assert.Equal(RecoveryPurpose.SignalROnly, afterCreator.Recovery.Purpose);
        Assert.Equal("Ready", afterCreator.Transport!.Status.ToString());

        using var reconnectedJoiner = await ConnectAsync(setup.Factory, setup.Joiner, recoveryCycleId: cycleId);
        var settled = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.Equal(RecoveryCycleStatus.Completed, settled.Recovery!.Status);
    }

    [Fact]
    public async Task SignalR_recovery_transitions_same_cycle_to_transport_when_transport_is_not_ready()
    {
        using var setup = await CreateApprovedPairAsync();
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var before = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var started = sessions.StartOrJoinRecovery(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            before.Revision, RecoveryPurpose.SignalROnly);
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);
        var originalDeadline = started.Session.Recovery.DeadlineAt;
        var tickets = setup.Factory.Services.GetRequiredService<IConnectionTicketStore>();
        Assert.True(tickets.Issue(sessions.Authenticate(setup.Creator.SessionId, setup.Creator.Credential)!, cycleId).Succeeded);
        Assert.Equal(5, sessions.ReadRecoveryState(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!.Recovery!.CreatorTicketIssuancesRemaining);

        var lost = sessions.ReportRecoveryTransportLoss(setup.Creator.SessionId, setup.Creator.ParticipantId,
            setup.Creator.Credential, cycleId, long.Parse(before.Transport!.NegotiationEpoch), long.Parse(before.Transport.ReadinessGeneration));

        Assert.True(lost.Succeeded);
        Assert.Equal(RecoveryPurpose.Transport, lost.Session!.Recovery!.Purpose);
        Assert.Equal(cycleId.ToString("D"), lost.Session.Recovery.CycleId);
        Assert.Equal(originalDeadline, lost.Session.Recovery.DeadlineAt);
        Assert.Equal("Negotiating", lost.Session.Transport!.Status.ToString());
        Assert.Equal(before.LastActivityAt, lost.Session.LastActivityAt);
        Assert.Equal(5, lost.Session.Recovery.CreatorTicketIssuancesRemaining);
        Assert.True(tickets.Issue(sessions.Authenticate(setup.Creator.SessionId, setup.Creator.Credential)!, cycleId).Succeeded);
        Assert.Equal(4, sessions.ReadRecoveryState(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!.Recovery!.CreatorTicketIssuancesRemaining);
    }

    [Fact]
    public async Task Active_transfer_and_ready_transport_continue_during_signalr_only_recovery()
    {
        using var setup = await CreateApprovedPairAsync();
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var initial = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var admitted = sessions.AdmitTransfer(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            new CreateTransferRequest(Guid.NewGuid(), 1, initial.Revision, TransferKind.File, 2, "sample.bin"));
        Assert.True(admitted.Succeeded);
        var transfer = admitted.Transfer!;
        var epoch = long.Parse(initial.Transport!.NegotiationEpoch);
        var generation = long.Parse(initial.Transport.ReadinessGeneration);
        var accepted = sessions.DecideTransfer(setup.Creator.SessionId, setup.Joiner.ParticipantId, setup.Joiner.Credential,
            transfer.TransferId, new TransferDecisionRequest(Guid.NewGuid(), 1, transfer.TransferRevision, TransferDecision.Accept, epoch, generation));
        Assert.True(accepted.Succeeded);
        var startedTransfer = sessions.StartTransfer(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            transfer.TransferId, new TransferStartRequest(Guid.NewGuid(), 1, accepted.Transfer!.TransferRevision, epoch, generation));
        Assert.True(startedTransfer.Succeeded);

        var startedCycle = sessions.StartOrJoinRecovery(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            startedTransfer.CurrentSessionRevision!.Value, RecoveryPurpose.SignalROnly);
        var cycleId = Guid.Parse(startedCycle.Session!.Recovery!.CycleId);
        await setup.CreatorSocket.CloseAsync();
        await setup.CreatorSocket.AssertTerminatedAsync();
        setup.CreatorSocket = await ConnectAsync(setup.Factory, setup.Creator, recoveryCycleId: cycleId);

        var afterReconnect = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.Equal(SessionTransportStatus.Ready, afterReconnect.Transport!.Status);
        Assert.Equal(RecoveryCycleStatus.Completed, afterReconnect.Recovery!.Status);
        var currentTransfer = sessions.ReadTransfer(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential, transfer.TransferId);
        Assert.Equal(TransferStatus.Transferring, currentTransfer.Transfer!.Status);
        var progressed = sessions.ReportTransferProgress(setup.Creator.SessionId, setup.Joiner.ParticipantId, setup.Joiner.Credential,
            transfer.TransferId, new TransferProgressRequest(Guid.NewGuid(), 2, currentTransfer.Transfer.TransferRevision, 1, epoch, generation));
        Assert.True(progressed.Succeeded);
        Assert.Equal(1, progressed.Transfer!.ReceivedBytes);
        Assert.Equal(TransferStatus.Transferring, progressed.Transfer.Status);
    }

    [Fact]
    public async Task Concurrent_signalr_settlement_and_transport_loss_preserve_one_authoritative_cycle()
    {
        using var setup = await CreateApprovedPairAsync();
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var registry = setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>();
        var initial = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var started = sessions.StartOrJoinRecovery(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
            initial.Revision, RecoveryPurpose.SignalROnly);
        var cycleId = Guid.Parse(started.Session!.Recovery!.CycleId);
        var deadline = started.Session.Recovery.DeadlineAt;
        var currentConnections = registry.Snapshot().Where(connection => connection.SessionId == setup.Creator.SessionId)
            .Select(connection => connection.ParticipantId).ToArray();
        Assert.Contains(setup.Creator.ParticipantId, currentConnections);
        Assert.Contains(setup.Joiner.ParticipantId, currentConnections);
        var authenticatedCreator = sessions.Authenticate(setup.Creator.SessionId, setup.Creator.Credential)!;

        using var barrier = new Barrier(2);
        var loss = Task.Run(() =>
        {
            barrier.SignalAndWait(TestContext.Current.CancellationToken);
            return sessions.ReportRecoveryTransportLoss(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential,
                cycleId, long.Parse(initial.Transport!.NegotiationEpoch), long.Parse(initial.Transport.ReadinessGeneration));
        }, TestContext.Current.CancellationToken);
        var settlement = Task.Run(() =>
        {
            barrier.SignalAndWait(TestContext.Current.CancellationToken);
            return sessions.SettleSignalRRecoveryConnection(authenticatedCreator, cycleId, currentConnections);
        }, TestContext.Current.CancellationToken);
        await Task.WhenAll(loss, settlement);

        var final = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.Equal(cycleId.ToString("D"), final.Recovery!.CycleId);
        Assert.Equal(deadline, final.Recovery.DeadlineAt);
        Assert.True(final.Recovery.CreatorTicketIssuancesRemaining <= started.Session.Recovery.CreatorTicketIssuancesRemaining);
        Assert.False(final.Recovery.Status == RecoveryCycleStatus.Completed && final.Transport!.Status != SessionTransportStatus.Ready);
        Assert.False(final.Recovery.Purpose == RecoveryPurpose.SignalROnly && final.Transport!.Status != SessionTransportStatus.Ready);
        Assert.True(loss.Result.Succeeded || settlement.Result.Succeeded);
    }

    [Fact]
    public async Task Creator_offer_joiner_answer_and_bidirectional_candidates_are_relayed_without_changing_session_state()
    {
        using var setup = await CreateApprovedPairAsync();
        var negotiationId = Guid.NewGuid();

        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        var offer = await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Equal(setup.Creator.SessionId, offer.GetProperty("sessionId").GetGuid());
        Assert.Equal(negotiationId, offer.GetProperty("negotiationId").GetGuid());
        Assert.Equal(setup.Creator.ParticipantId, offer.GetProperty("senderParticipantId").GetGuid());
        Assert.Equal(ValidSdp, offer.GetProperty("sdp").GetString());
        Assert.DoesNotContain("credential", offer.GetRawText(), StringComparison.OrdinalIgnoreCase);

        Assert.Equal(SignalingErrorCodes.DuplicateOffer,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));
        var answer = await setup.CreatorSocket.WaitForEventAsync("AnswerReceived");
        Assert.Equal(setup.Joiner.ParticipantId, answer.GetProperty("senderParticipantId").GetGuid());
        Assert.Equal(negotiationId, answer.GetProperty("negotiationId").GetGuid());
        Assert.Equal(SignalingErrorCodes.DuplicateAnswer,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, Guid.NewGuid(), ValidCandidate, "0", 0)));

        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        var creatorConnectingState = await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        var joinerConnectingState = await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var activityBeforeLateIce = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!.LastActivityAt;

        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, Guid.NewGuid(), ValidSdp)));
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));

        var creatorCandidate = setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0));
        var joinerCandidate = setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, negotiationId, "", "0", 0));
        Assert.All(await Task.WhenAll(creatorCandidate, joinerCandidate), Assert.Null);
        var candidateAtJoiner = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        var candidateAtCreator = await setup.CreatorSocket.WaitForEventAsync("IceCandidateReceived");
        var activityAfterLateIce = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!.LastActivityAt;
        Assert.Equal(activityBeforeLateIce, activityAfterLateIce);
        Assert.Equal(setup.Creator.ParticipantId, candidateAtJoiner.GetProperty("senderParticipantId").GetGuid());
        Assert.Equal(ValidCandidate, candidateAtJoiner.GetProperty("candidate").GetString());
        Assert.Equal(setup.Joiner.ParticipantId, candidateAtCreator.GetProperty("senderParticipantId").GetGuid());
        Assert.Equal("", candidateAtCreator.GetProperty("candidate").GetString()); // end-of-candidates
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0)));
        var duplicateCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Equal(ValidCandidate, duplicateCandidate.GetProperty("candidate").GetString());

        using var statusRequest = Authenticated(HttpMethod.Get, $"/api/sessions/{setup.Creator.SessionId:D}", setup.Creator.Credential);
        using var status = await setup.Client.SendAsync(statusRequest, TestContext.Current.CancellationToken);
        using var statusJson = JsonDocument.Parse(await status.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Connected", statusJson.RootElement.GetProperty("status").GetString());
    }

    [Fact]
    public async Task Complete_pairing_signaling_connectivity_and_closure_flow_is_authorized_and_fail_closed()
    {
        var factory = CreateFactory();
        var client = factory.CreateClient(ClientOptions);
        var creator = await CreateSessionAsync(client);
        var creatorSocket = await ConnectAsync(factory, creator);
        using var joinResponse = await client.PostAsJsonAsync("/api/sessions/join", new { pairingCode = creator.PairingCode }, TestContext.Current.CancellationToken);
        joinResponse.EnsureSuccessStatusCode();
        var joinJson = await joinResponse.Content.ReadFromJsonAsync<CredentialResponse>(TestContext.Current.CancellationToken);
        var joiner = new Participant(joinJson!.SessionId, joinJson.ParticipantId, joinJson.Credential, string.Empty);
        using var setup = new SessionSetup(factory, client, creator, joiner, creatorSocket, await ConnectAsync(factory, joiner));
        var pairingRequested = await setup.CreatorSocket.WaitForEventAsync("PairingRequested");
        var negotiationId = Guid.NewGuid();

        using var approvalResponse = await Lifecycle(setup.Client, setup.Creator, "approve", new { pendingParticipantId = setup.Joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, approvalResponse.StatusCode);
        var joinerApproved = await setup.JoinerSocket.WaitForEventAsync("PairingApproved");
        var creatorConnecting = await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        var joinerConnecting = await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        Assert.Equal("Connecting", joinerApproved.GetProperty("state").GetString());

        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        var receivedOffer = await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));
        var receivedAnswer = await setup.CreatorSocket.WaitForEventAsync("AnswerReceived");

        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0)));
        var creatorCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, negotiationId, ValidCandidate, "0", 0)));
        var joinerCandidate = await setup.CreatorSocket.WaitForEventAsync("IceCandidateReceived");

        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        var creatorConnectingState = await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        var joinerConnectingState = await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        var creatorConnectedState = await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        var joinerConnectedState = await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        Assert.Equal("Connected", creatorConnectedState.GetProperty("state").GetString());
        Assert.Equal("Connected", joinerConnectedState.GetProperty("state").GetString());

        // The HTTP confirmations above simulate participant reports; this does not establish
        // browser RTCPeerConnection connectivity.
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0)));
        var lateCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Equal(ValidCandidate, lateCandidate.GetProperty("candidate").GetString());

        var creatorTerminal = ReceiveRevocationEventIfDeliveredAsync(setup.CreatorSocket, "SessionTerminated");
        var joinerTerminal = ReceiveRevocationEventIfDeliveredAsync(setup.JoinerSocket, "SessionTerminated");
        using var close = await Lifecycle(setup.Client, setup.Creator, "close", null);
        Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        var creatorNotice = await creatorTerminal;
        var joinerNotice = await joinerTerminal;
        await setup.CreatorSocket.AssertTerminatedAsync();
        await setup.JoinerSocket.AssertTerminatedAsync();

        using var staleStatus = Authenticated(HttpMethod.Get, $"/api/sessions/{setup.Creator.SessionId:D}", setup.Creator.Credential);
        using var staleStatusResponse = await setup.Client.SendAsync(staleStatus, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, staleStatusResponse.StatusCode);
        using var staleTicket = Authenticated(HttpMethod.Post, $"/api/sessions/{setup.Creator.SessionId:D}/connection-ticket", setup.Creator.Credential);
        using var staleTicketResponse = await setup.Client.SendAsync(staleTicket, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, staleTicketResponse.StatusCode);
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
        Assert.Equal(0, Assert.IsType<InMemoryConnectionTicketStore>(setup.Factory.Services.GetRequiredService<IConnectionTicketStore>()).ActiveCount);
        Assert.Empty(setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>().Snapshot());
    }

    [Fact]
    public async Task Revocation_between_membership_check_and_registration_aborts_the_new_exact_connection()
    {
        using var factory = CreateFactory(pauseConnectionRegistration: true);
        using var http = factory.CreateClient(ClientOptions);
        var creator = await CreateSessionAsync(http);
        var manager = Assert.IsType<PausingSessionManager>(factory.Services.GetRequiredService<ISessionManager>());
        manager.ArmResolvePause(3);
        var socketReady = new TaskCompletionSource<WebSocket>(TaskCreationOptions.RunContinuationsAsynchronously);
        var connect = ConnectAsync(factory, creator, socketReady);
        using var wait = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        wait.CancelAfter(TimeSpan.FromSeconds(5));
        await manager.ResolvePaused.Task.WaitAsync(wait.Token);
        var rawSocket = await socketReady.Task.WaitAsync(wait.Token);

        try
        {
            using var close = await Lifecycle(http, creator, "close", null);
            Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        }
        finally
        {
            manager.ContinueResolve.TrySetResult();
        }

        try
        {
            using var connection = await connect.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
            await connection.AssertTerminatedAsync();
        }
        catch (WebSocketException)
        {
            Assert.Contains(rawSocket.State, new[] { WebSocketState.CloseReceived, WebSocketState.Closed, WebSocketState.Aborted });
        }
        finally
        {
            rawSocket.Dispose();
        }

        Assert.Empty(factory.Services.GetRequiredService<ParticipantConnectionRegistry>().Snapshot());
    }

    [Fact]
    public async Task Session_revocation_cancels_in_flight_exact_connection_delivery_and_clears_negotiation()
    {
        var delivery = new ControlledDelivery();
        using var setup = await CreateApprovedPairAsync(CreateFactory(controlledDelivery: delivery));
        var negotiationId = Guid.NewGuid();
        var invocation = setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp));
        await delivery.SendStarted.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);

        using var close = await Lifecycle(setup.Client, setup.Creator, "close", null);
        Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        await delivery.CancellationObserved.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
        await setup.CreatorSocket.AssertTerminatedAsync();
        await setup.JoinerSocket.AssertTerminatedAsync();
        try { _ = await invocation.WaitAsync(TimeSpan.FromSeconds(2), TestContext.Current.CancellationToken); }
        catch (Exception exception) when (exception is WebSocketException or OperationCanceledException) { }
    }

    [Fact]
    public async Task Pending_joiner_and_wrong_role_signaling_are_denied()
    {
        using var setup = await CreatePendingPairAsync();
        var negotiationId = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        Assert.Equal(SignalingErrorCodes.Unauthorized,
            await setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, negotiationId, ValidCandidate, "0", 0)));

        using var approval = await Lifecycle(setup.Client, setup.Creator, "approve", new { pendingParticipantId = setup.Joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, approval.StatusCode);
        Assert.Equal(SignalingErrorCodes.Unauthorized,
            await setup.JoinerSocket.InvokeAsync("SendOffer", Offer(setup.Joiner, negotiationId, ValidSdp)));
        Assert.Equal(SignalingErrorCodes.Unauthorized,
            await setup.CreatorSocket.InvokeAsync("SendAnswer", Answer(setup.Creator, negotiationId, ValidSdp)));
    }

    [Fact]
    public async Task Rejected_pending_participant_cannot_signal_with_the_old_connection_or_credential()
    {
        using var setup = await CreatePendingPairAsync();
        using var rejection = await Lifecycle(setup.Client, setup.Creator, "reject", new { pendingParticipantId = setup.Joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, rejection.StatusCode);
        await setup.JoinerSocket.AssertTerminatedAsync();
    }

    [Fact]
    public async Task Caller_cannot_signal_across_sessions_or_after_its_registry_binding_is_revoked()
    {
        using var setup = await CreateApprovedPairAsync();
        var crossSession = Offer(setup.Creator, Guid.NewGuid(), ValidSdp);
        crossSession["sessionId"] = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.Unauthorized, await setup.CreatorSocket.InvokeAsync("SendOffer", crossSession));

        var registry = setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>();
        var creatorConnection = Assert.Single(registry.Snapshot(), binding => binding.SessionId == setup.Creator.SessionId && binding.ParticipantId == setup.Creator.ParticipantId);
        Assert.True(registry.Remove(creatorConnection.ConnectionId, creatorConnection.SessionId, creatorConnection.ParticipantId));
        Assert.Equal(SignalingErrorCodes.Unauthorized,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, Guid.NewGuid(), ValidSdp)));
    }

    [Fact]
    public async Task Answer_without_offer_and_stale_negotiation_are_rejected()
    {
        using var setup = await CreateApprovedPairAsync();
        var negotiationId = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, Guid.NewGuid(), ValidSdp)));
    }

    [Fact]
    public async Task Replacement_negotiation_is_bound_to_the_authoritative_epoch_and_rejects_previous_identifier()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default));
        await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        var creatorInitialTransport = await setup.CreatorSocket.WaitForEventAsync("TransportStateChanged");
        var joinerInitialTransport = await setup.JoinerSocket.WaitForEventAsync("TransportStateChanged");
        Assert.Equal("Creator", creatorInitialTransport.GetProperty("authorizedNegotiationInitiator").GetString());
        Assert.Equal(creatorInitialTransport.GetProperty("revision").GetInt64(), joinerInitialTransport.GetProperty("revision").GetInt64());
        var initialNegotiationId = Guid.NewGuid();
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, initialNegotiationId, ValidSdp, "1")));
        await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, initialNegotiationId, ValidSdp, "1")));
        await setup.CreatorSocket.WaitForEventAsync("AnswerReceived");
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        await setup.CreatorSocket.WaitForEventAsync("TransportStateChanged");
        await setup.JoinerSocket.WaitForEventAsync("TransportStateChanged");
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
        await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
        await setup.CreatorSocket.WaitForEventAsync("TransportStateChanged");
        await setup.JoinerSocket.WaitForEventAsync("TransportStateChanged");

        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, started.StatusCode);
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = current.Transport.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, loss.StatusCode);
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate",
            Candidate(setup.Creator, initialNegotiationId, ValidCandidate, "0", 0, "1")));
        var passiveCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Equal("1", passiveCandidate.GetProperty("negotiationEpoch").GetString());
        clock.Advance(TimeSpan.FromSeconds(30));
        var passive = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.Equal(SessionTransportStatus.Unavailable, passive.Transport!.Status);

        using var replacement = await RecoveryRequest(setup, setup.Joiner, new
        {
            requestId = Guid.NewGuid(), operation = "requestReplacementNegotiation", expectedSessionRevision = passive.Revision,
            recoveryCycleId = cycleId, negotiationEpoch = passive.Transport.NegotiationEpoch,
            readinessGeneration = passive.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, replacement.StatusCode);
        var replacementNegotiationId = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.Unauthorized,
            await setup.JoinerSocket.InvokeAsync("SendOffer", Offer(setup.Joiner, replacementNegotiationId, ValidSdp, "2")));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, initialNegotiationId, ValidSdp, "2")));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, replacementNegotiationId, ValidCandidate, "0", 0, "2")));
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, replacementNegotiationId, ValidSdp, "2")));
        var replacementState = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var creatorReadiness = new ReplacementPeerReadyRequest(setup.Creator.SessionId, cycleId,
            replacementState.Transport!.NegotiationEpoch, replacementState.Transport.ReadinessGeneration, replacementNegotiationId.ToString("D"));
        var joinerReadiness = creatorReadiness with { NegotiationId = null };
        Assert.False(await setup.CreatorSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady",
            creatorReadiness with { RecoveryCycleId = Guid.NewGuid() }));
        Assert.False(await setup.CreatorSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady",
            creatorReadiness with { NegotiationEpoch = "1" }));
        Assert.False(await setup.CreatorSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady", creatorReadiness));
        Assert.True(await setup.JoinerSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady", joinerReadiness));
        var counterpartReady = await setup.CreatorSocket.WaitForEventAsync("ReplacementPeerReady");
        Assert.Equal(cycleId, counterpartReady.GetProperty("recoveryCycleId").GetGuid());
        Assert.Equal(replacementState.Transport.NegotiationEpoch, counterpartReady.GetProperty("negotiationEpoch").GetString());
        Assert.Equal(replacementState.Transport.ReadinessGeneration, counterpartReady.GetProperty("readinessGeneration").GetString());
        Assert.Equal(replacementNegotiationId.ToString("D"), counterpartReady.GetProperty("negotiationId").GetString());
        Assert.True(await setup.CreatorSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady", creatorReadiness));
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, Guid.NewGuid(), ValidSdp, "2")));
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, replacementNegotiationId, ValidSdp, "2")));
        var replacementOffer = await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Equal("2", replacementOffer.GetProperty("negotiationEpoch").GetString());
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate",
            Candidate(setup.Creator, replacementNegotiationId, ValidCandidate, "0", 0, "2")));
        var creatorReplacementCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Equal(replacementNegotiationId, creatorReplacementCandidate.GetProperty("negotiationId").GetGuid());
        Assert.Equal("2", creatorReplacementCandidate.GetProperty("negotiationEpoch").GetString());
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, replacementNegotiationId, ValidCandidate, "0", 0, "2")));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, Guid.NewGuid(), ValidCandidate, "0", 0, "2")));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, initialNegotiationId, ValidSdp, "1")));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, initialNegotiationId, ValidCandidate, "0", 0, "2")));

        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, replacementNegotiationId, ValidSdp, "2")));
        var replacementAnswer = await setup.CreatorSocket.WaitForEventAsync("AnswerReceived");
        Assert.Equal("2", replacementAnswer.GetProperty("negotiationEpoch").GetString());
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Joiner, replacementNegotiationId, ValidCandidate, "0", 0, "2")));
        var joinerReplacementCandidate = await setup.CreatorSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Equal(replacementNegotiationId, joinerReplacementCandidate.GetProperty("negotiationId").GetGuid());
        Assert.Equal("2", joinerReplacementCandidate.GetProperty("negotiationEpoch").GetString());
    }

    [Fact]
    public async Task Joiner_can_prepare_first_and_delayed_creator_reconciliation_unlocks_one_replacement_offer()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default));
        await EstablishInitialLogicalConnection(setup);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = current.Transport.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        clock.Advance(TimeSpan.FromSeconds(30));
        var passive = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var replacement = await RecoveryRequest(setup, setup.Joiner, new
        {
            requestId = Guid.NewGuid(), operation = "requestReplacementNegotiation", expectedSessionRevision = passive.Revision,
            recoveryCycleId = cycleId, negotiationEpoch = passive.Transport!.NegotiationEpoch,
            readinessGeneration = passive.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, replacement.StatusCode);
        var authorizedReplacement = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var ready = new ReplacementPeerReadyRequest(setup.Creator.SessionId, cycleId, authorizedReplacement.Transport!.NegotiationEpoch,
            authorizedReplacement.Transport.ReadinessGeneration, null);

        await setup.CreatorSocket.CloseAsync();
        await setup.CreatorSocket.AssertTerminatedAsync();
        await setup.JoinerSocket.CloseAsync();
        await setup.JoinerSocket.AssertTerminatedAsync();
        using var reconnectedJoiner = await ConnectAsync(setup.Factory, setup.Joiner, recoveryCycleId: cycleId);
        // The Joiner is current while the Creator is absent. Its authorized
        // readiness is accepted as waiting, not confused with bilateral Ready.
        Assert.False(await reconnectedJoiner.InvokeBooleanAsync("AnnounceReplacementPeerReady", ready));
        var registry = setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>();
        var currentJoiner = Assert.Single(registry.Snapshot(), connection => connection.ParticipantId == setup.Joiner.ParticipantId);
        var retainedReadiness = typeof(ParticipantConnection).GetProperty("ReplacementReadiness", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        Assert.NotNull(retainedReadiness?.GetValue(currentJoiner));
        using var reconnectedCreator = await ConnectAsync(setup.Factory, setup.Creator, recoveryCycleId: cycleId);
        var negotiationId = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await reconnectedCreator.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp, authorizedReplacement.Transport.NegotiationEpoch)));
        var creatorReady = ready with { NegotiationId = negotiationId.ToString("D") };
        Assert.True(await reconnectedCreator.InvokeBooleanAsync("AnnounceReplacementPeerReady", creatorReady));
        var counterpartReady = await reconnectedJoiner.WaitForEventAsync("ReplacementPeerReady");
        Assert.Equal(cycleId, counterpartReady.GetProperty("recoveryCycleId").GetGuid());
        Assert.Equal(negotiationId.ToString("D"), counterpartReady.GetProperty("negotiationId").GetString());
        Assert.True(await reconnectedCreator.InvokeBooleanAsync("AnnounceReplacementPeerReady", creatorReady));
        Assert.Null(await reconnectedCreator.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp, authorizedReplacement.Transport.NegotiationEpoch)));
        Assert.Equal(negotiationId, (await reconnectedJoiner.WaitForEventAsync("OfferReceived")).GetProperty("negotiationId").GetGuid());
        Assert.Equal(1, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
    }

    [Fact]
    public async Task Creator_readiness_is_retained_while_Joiner_is_absent_and_late_Joiner_completes_rendezvous()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default));
        await EstablishInitialLogicalConnection(setup);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = current.Transport.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        clock.Advance(TimeSpan.FromSeconds(30));
        var passive = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var replacement = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "requestReplacementNegotiation", expectedSessionRevision = passive.Revision,
            recoveryCycleId = cycleId, negotiationEpoch = passive.Transport!.NegotiationEpoch,
            readinessGeneration = passive.Transport.ReadinessGeneration
        });
        var authorized = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        var negotiationId = Guid.NewGuid();
        var creatorReady = new ReplacementPeerReadyRequest(setup.Creator.SessionId, cycleId, authorized.Transport!.NegotiationEpoch,
            authorized.Transport.ReadinessGeneration, negotiationId.ToString("D"));

        await setup.JoinerSocket.CloseAsync();
        await setup.JoinerSocket.AssertTerminatedAsync();
        await setup.CreatorSocket.CloseAsync();
        await setup.CreatorSocket.AssertTerminatedAsync();
        using var reconnectedCreator = await ConnectAsync(setup.Factory, setup.Creator, recoveryCycleId: cycleId);
        Assert.False(await reconnectedCreator.InvokeBooleanAsync("AnnounceReplacementPeerReady", creatorReady));
        using var reconnectedJoiner = await ConnectAsync(setup.Factory, setup.Joiner, recoveryCycleId: cycleId);
        Assert.True(await reconnectedJoiner.InvokeBooleanAsync("AnnounceReplacementPeerReady", creatorReady with { NegotiationId = null }));
        var counterpartReady = await reconnectedCreator.WaitForEventAsync("ReplacementPeerReady");
        Assert.Equal(negotiationId.ToString("D"), counterpartReady.GetProperty("negotiationId").GetString());
        Assert.Null(await reconnectedCreator.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp, authorized.Transport.NegotiationEpoch)));
        Assert.Equal(negotiationId, (await reconnectedJoiner.WaitForEventAsync("OfferReceived")).GetProperty("negotiationId").GetGuid());
        Assert.Equal(1, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
    }

    [Fact]
    public async Task Terminal_session_during_replacement_peer_rendezvous_cannot_start_signaling()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default));
        await EstablishInitialLogicalConnection(setup);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var initial = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = initial.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = initial.Transport!.NegotiationEpoch,
            readinessGeneration = initial.Transport.ReadinessGeneration
        });
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = initial.Transport.NegotiationEpoch,
            readinessGeneration = initial.Transport.ReadinessGeneration
        });
        clock.Advance(TimeSpan.FromSeconds(30));
        var passive = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var replacement = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "requestReplacementNegotiation", expectedSessionRevision = passive.Revision,
            recoveryCycleId = cycleId, negotiationEpoch = passive.Transport!.NegotiationEpoch,
            readinessGeneration = passive.Transport.ReadinessGeneration
        });
        var authorized = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.False(await setup.CreatorSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady",
            new ReplacementPeerReadyRequest(setup.Creator.SessionId, cycleId, authorized.Transport!.NegotiationEpoch,
                authorized.Transport.ReadinessGeneration, Guid.NewGuid().ToString("D"))));

        using var closed = await Lifecycle(setup.Client, setup.Creator, "close", null);
        Assert.Equal(HttpStatusCode.OK, closed.StatusCode);
        Assert.Null(sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session);
        var registry = setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>();
        Assert.False(registry.TryGet(setup.Creator.SessionId, setup.Creator.ParticipantId, out _));
        Assert.False(registry.TryGet(setup.Joiner.SessionId, setup.Joiner.ParticipantId, out _));
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
    }

    [Fact]
    public async Task Replacement_offer_and_early_creator_candidates_are_rejected_after_the_authoritative_deadline()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default));
        await EstablishInitialLogicalConnection(setup);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = current.Transport.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, loss.StatusCode);
        clock.Advance(TimeSpan.FromSeconds(30));
        var passive = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var replacement = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "requestReplacementNegotiation", expectedSessionRevision = passive.Revision,
            recoveryCycleId = cycleId, negotiationEpoch = passive.Transport!.NegotiationEpoch,
            readinessGeneration = passive.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, replacement.StatusCode);
        clock.Advance(TimeSpan.FromSeconds(31));
        var expiredNegotiationId = Guid.NewGuid();
        var expiredAuthorization = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        Assert.False(await setup.CreatorSocket.InvokeBooleanAsync("AnnounceReplacementPeerReady",
            new ReplacementPeerReadyRequest(setup.Creator.SessionId, cycleId, expiredAuthorization.Transport!.NegotiationEpoch,
                expiredAuthorization.Transport.ReadinessGeneration, expiredNegotiationId.ToString("D"))));
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, expiredNegotiationId, ValidSdp, "2")));
        Assert.Equal(SignalingErrorCodes.InvalidState,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, expiredNegotiationId, ValidCandidate, "0", 0, "2")));
    }

    [Fact]
    public async Task Transport_notifications_are_targeted_current_revision_and_privacy_limited()
    {
        using var setup = await CreateApprovedPairAsync();
        var negotiationId = await EstablishInitialLogicalConnection(setup);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var response = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startSignalROnly", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var responseJson = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var expectedRevision = responseJson.RootElement.GetProperty("revision").GetInt64();

        var creatorNotice = await setup.CreatorSocket.WaitForTransportRevisionAsync(expectedRevision);
        var joinerNotice = await setup.JoinerSocket.WaitForTransportRevisionAsync(expectedRevision);
        Assert.Equal(setup.Creator.SessionId, creatorNotice.GetProperty("sessionId").GetGuid());
        Assert.Equal(setup.Creator.SessionId, joinerNotice.GetProperty("sessionId").GetGuid());
        Assert.Equal("Ready", creatorNotice.GetProperty("state").GetString());
        Assert.Equal(current.Transport.NegotiationEpoch, creatorNotice.GetProperty("negotiationEpoch").GetString());
        Assert.Equal(current.Transport.ReadinessGeneration, creatorNotice.GetProperty("readinessGeneration").GetString());
        Assert.Equal(expectedRevision, creatorNotice.GetProperty("revision").GetInt64());
        Assert.Equal(creatorNotice.GetProperty("revision").GetInt64(), joinerNotice.GetProperty("revision").GetInt64());
        Assert.Equal(JsonValueKind.Null, creatorNotice.GetProperty("authorizedNegotiationInitiator").ValueKind);
        var names = creatorNotice.EnumerateObject().Select(property => property.Name).Order(StringComparer.Ordinal).ToArray();
        Assert.Equal(new[] { "authorizedNegotiationInitiator", "negotiationEpoch", "readinessGeneration", "revision", "sessionId", "state" }, names);
        Assert.DoesNotContain("credential", creatorNotice.GetRawText(), StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("ticket", creatorNotice.GetRawText(), StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("participantId", creatorNotice.GetRawText(), StringComparison.OrdinalIgnoreCase);
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate",
            Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0, current.Transport.NegotiationEpoch)));
        var passiveSignalRRecoveryCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Equal(current.Transport.NegotiationEpoch, passiveSignalRRecoveryCandidate.GetProperty("negotiationEpoch").GetString());
    }

    [Fact]
    public async Task Status_read_publishes_transport_state_after_passive_recovery_deadline()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default, disableCleanup: true));
        await EstablishInitialLogicalConnection(setup);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;

        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = current.Transport.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        using var lossJson = JsonDocument.Parse(await loss.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        await setup.CreatorSocket.WaitForTransportRevisionAsync(lossJson.RootElement.GetProperty("revision").GetInt64());
        await setup.JoinerSocket.WaitForTransportRevisionAsync(lossJson.RootElement.GetProperty("revision").GetInt64());

        clock.Advance(TimeSpan.FromSeconds(30));
        using var statusRequest = Authenticated(HttpMethod.Get, $"/api/sessions/{setup.Creator.SessionId:D}", setup.Creator.Credential);
        using var status = await setup.Client.SendAsync(statusRequest, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, status.StatusCode);
        using var statusJson = JsonDocument.Parse(await status.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal("Unavailable", statusJson.RootElement.GetProperty("transport").GetProperty("status").GetString());
        var expectedRevision = statusJson.RootElement.GetProperty("revision").GetInt64();

        var creatorNotice = await setup.CreatorSocket.WaitForTransportRevisionAsync(expectedRevision);
        var joinerNotice = await setup.JoinerSocket.WaitForTransportRevisionAsync(expectedRevision);
        Assert.Equal("Unavailable", creatorNotice.GetProperty("state").GetString());
        Assert.Equal(expectedRevision, joinerNotice.GetProperty("revision").GetInt64());
    }

    [Fact]
    public async Task Epoch_advancement_during_in_flight_signaling_preserves_original_epoch_in_delivered_payload()
    {
        var clock = new TestClock();
        var delivery = new ControlledDelivery { TargetMethod = nameof(ISessionHubClient.IceCandidateReceived) };
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default, controlledDelivery: delivery));
        var negotiationId = await EstablishInitialLogicalConnection(setup, waitForEvents: false);
        var sessions = setup.Factory.Services.GetRequiredService<ISessionManager>();
        var current = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var started = await RecoveryRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), operation = "startTransport", expectedSessionRevision = current.Revision,
            recoveryCycleId = (Guid?)null, negotiationEpoch = current.Transport!.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        using var startedJson = JsonDocument.Parse(await started.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var cycleId = startedJson.RootElement.GetProperty("recovery").GetProperty("cycleId").GetGuid();
        using var loss = await RecoveryReadinessRequest(setup, setup.Creator, new
        {
            requestId = Guid.NewGuid(), report = "transportLost", expectedSessionRevision = startedJson.RootElement.GetProperty("revision").GetInt64(),
            recoveryCycleId = cycleId, negotiationEpoch = current.Transport.NegotiationEpoch,
            readinessGeneration = current.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, loss.StatusCode);

        var delayedCandidate = setup.CreatorSocket.InvokeAsync("SendIceCandidate",
            Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0, current.Transport.NegotiationEpoch));
        await delivery.SendStarted.Task.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken);
        clock.Advance(TimeSpan.FromSeconds(30));
        var passive = sessions.ReadStatus(setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential).Session!;
        using var replacement = await RecoveryRequest(setup, setup.Joiner, new
        {
            requestId = Guid.NewGuid(), operation = "requestReplacementNegotiation", expectedSessionRevision = passive.Revision,
            recoveryCycleId = cycleId, negotiationEpoch = passive.Transport!.NegotiationEpoch,
            readinessGeneration = passive.Transport.ReadinessGeneration
        });
        Assert.Equal(HttpStatusCode.OK, replacement.StatusCode);

        var delivered = Assert.IsType<IceCandidateReceived>(delivery.Payload);
        Assert.Equal("1", delivered.NegotiationEpoch);
        delivery.Release.TrySetResult();
        Assert.Equal(SignalingErrorCodes.PeerUnavailable,
            await delayedCandidate.WaitAsync(TimeSpan.FromSeconds(5), TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Oversized_malformed_and_invalid_candidate_payloads_are_rejected()
    {
        using var setup = await CreateApprovedPairAsync();
        var negotiationId = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendOffer", null));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", new { sessionId = setup.Joiner.SessionId, negotiationId, sdp = ValidSdp }));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", new { sessionId = setup.Creator.SessionId, negotiationId, candidate = ValidCandidate, sdpMid = "0", sdpMLineIndex = 0 }));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeRawAsync("SendOffer",
                $"{{\"sessionId\":\"{setup.Creator.SessionId:D}\",\"negotiationId\":\"{negotiationId:D}\",\"sdp\":\"{ValidSdp.Replace("\r", "\\r", StringComparison.Ordinal).Replace("\n", "\\n", StringComparison.Ordinal)}\"}}"));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp, "01")));
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp, "2")));
        Assert.Equal(SignalingErrorCodes.PayloadTooLarge,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, "v=0\r\n" + new string('x', 16 * 1024))));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, "not SDP")));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeRawAsync("SendOffer",
                $"{{\"sessionId\":\"{setup.Creator.SessionId:D}\",\"negotiationId\":\"{negotiationId:D}\",\"negotiationEpoch\":\"1\",\"sdp\":\"v=0\\r\\n\\ud800\"}}"));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeRawAsync("SendOffer",
                $"{{\"sessionId\":123,\"negotiationId\":\"{negotiationId:D}\",\"negotiationEpoch\":\"1\",\"sdp\":123}}"));
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));

        Assert.Equal(SignalingErrorCodes.PayloadTooLarge,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, "candidate:" + new string('x', 2 * 1024), "0", 0)));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, "candidate:bad\r\n", "0", 0)));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeRawAsync("SendIceCandidate",
                $"{{\"sessionId\":\"{setup.Creator.SessionId:D}\",\"negotiationId\":\"{negotiationId:D}\",\"negotiationEpoch\":\"1\",\"candidate\":\"candidate:\\ud800\",\"sdpMid\":\"0\",\"sdpMLineIndex\":0}}"));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, null, -1)));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, new string('m', 257), 0)));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeRawAsync("SendIceCandidate",
                $"{{\"sessionId\":\"{setup.Creator.SessionId:D}\",\"negotiationId\":\"{negotiationId:D}\",\"negotiationEpoch\":\"1\",\"candidate\":\"{ValidCandidate}\",\"sdpMid\":\"0\",\"sdpMLineIndex\":2147483648}}"));
        Assert.Equal(SignalingErrorCodes.InvalidPayload,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", new { sessionId = setup.Creator.SessionId, negotiationId, candidate = ValidCandidate, sdpMid = (string?)null, sdpMLineIndex = (int?)null }));
    }

    [Fact]
    public async Task Unavailable_peer_fails_without_reserving_a_negotiation()
    {
        using var setup = await CreateApprovedPairAsync();
        var registry = setup.Factory.Services.GetRequiredService<ParticipantConnectionRegistry>();
        var joinerConnection = Assert.Single(registry.Snapshot(), binding => binding.SessionId == setup.Joiner.SessionId && binding.ParticipantId == setup.Joiner.ParticipantId);
        Assert.True(registry.Remove(joinerConnection.ConnectionId, joinerConnection.SessionId, joinerConnection.ParticipantId));

        Assert.Equal(SignalingErrorCodes.PeerUnavailable,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, Guid.NewGuid(), ValidSdp)));
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
    }

    [Fact]
    public async Task Failed_server_relay_rolls_back_the_offer_reservation()
    {
        using var setup = await CreateApprovedPairAsync(CreateFactory(failOfferDelivery: true));
        var negotiationId = Guid.NewGuid();
        Assert.Equal(SignalingErrorCodes.PeerUnavailable,
            await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
        Assert.Equal(SignalingErrorCodes.StaleNegotiation,
            await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));
    }

    [Fact]
    public async Task Invocation_quota_survives_reconnect_and_new_ticket()
    {
        using var setup = await CreateApprovedPairAsync();
        var negotiationId = Guid.NewGuid();
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        for (var index = 0; index < 119; index++)
            Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0)));
        Assert.Equal(SignalingErrorCodes.RateLimited,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0)));

        await setup.CreatorSocket.CloseAsync();
        setup.CreatorSocket = await ConnectAsync(setup.Factory, setup.Creator);
        Assert.Equal(SignalingErrorCodes.RateLimited,
            await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, ValidCandidate, "0", 0)));
    }

    [Fact]
    public async Task Closing_session_clears_bounded_negotiation_state()
    {
        using var setup = await CreateApprovedPairAsync();
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, Guid.NewGuid(), ValidSdp)));
        Assert.Equal(1, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);

        using var close = await Lifecycle(setup.Client, setup.Creator, "close", null);
        Assert.Equal(HttpStatusCode.OK, close.StatusCode);
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
        await setup.CreatorSocket.AssertTerminatedAsync();
    }

    [Fact]
    public async Task Connection_deadline_cleanup_removes_the_negotiation_record()
    {
        var clock = new TestClock();
        var options = SessionOptions.Default with { ConnectionLifetime = TimeSpan.FromSeconds(2) };
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: options));
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, Guid.NewGuid(), ValidSdp)));
        Assert.Equal(1, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);

        clock.Advance(TimeSpan.FromSeconds(3));
        setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().CleanupExpiredState();
        Assert.Equal(0, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
    }

    [Fact]
    public async Task Connected_negotiation_metadata_remains_while_the_logical_session_is_live()
    {
        var clock = new TestClock();
        using var setup = await CreateApprovedPairAsync(CreateFactory(clock: clock, sessionOptions: SessionOptions.Default));
        var negotiationId = Guid.NewGuid();
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp)));
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp)));
        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        Assert.Equal(1, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);

        clock.Advance(TimeSpan.FromSeconds(2));
        setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().CleanupExpiredState();
        Assert.Equal(1, setup.Factory.Services.GetRequiredService<SessionSignalingRelay>().ActiveNegotiationCount);
    }

    [Fact]
    public async Task Oversized_signalr_transport_message_does_not_reach_hub_or_change_session_state()
    {
        using var setup = await CreateApprovedPairAsync();
        var relay = setup.Factory.Services.GetRequiredService<SessionSignalingRelay>();
        var acceptedNegotiationId = Guid.NewGuid();

        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, acceptedNegotiationId, ValidSdp)));
        await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Equal(1, relay.ActiveNegotiationCount);

        var oversizedNegotiationId = Guid.NewGuid();
        await setup.CreatorSocket.SendInvocationAsync("SendOffer", new
        {
            sessionId = setup.Creator.SessionId,
            negotiationId = oversizedNegotiationId,
            sdp = ValidSdp,
            padding = new string('x', 33 * 1024)
        });

        await setup.CreatorSocket.AssertTerminatedAsync();
        Assert.Equal(1, relay.ActiveNegotiationCount);
        var status = setup.Factory.Services.GetRequiredService<ISessionManager>().ReadStatus(
            setup.Creator.SessionId, setup.Creator.ParticipantId, setup.Creator.Credential);
        Assert.True(status.Succeeded);
        Assert.Equal(SessionStatus.Connecting, status.Session!.Status);
    }

    [Fact]
    public async Task Application_logs_omit_synthetic_credentials_codes_tickets_names_and_signaling_markers()
    {
        const string invalidCredential = "synthetic-authorization-credential-marker";
        const string privateFileName = "synthetic-private-file-marker.txt";
        const string sdpMarker = "synthetic-private-sdp-marker";
        const string iceMarker = "synthetic-private-ice-marker";
        using var capture = new CapturingLoggerProvider();
        using var setup = await CreateApprovedPairAsync(CreateFactory(loggerProvider: capture));
        using var loggerScope = setup.Factory.Services.GetRequiredService<ILoggerFactory>()
            .CreateLogger("M1.2.CaptureProbe").BeginScope("safe-positive-control-scope");
        setup.Factory.Services.GetRequiredService<ILoggerFactory>().CreateLogger("M1.2.CaptureProbe")
            .LogInformation("safe-positive-control-event {Marker}", "safe-positive-control-marker");

        using (var badCredential = Authenticated(HttpMethod.Get, $"/api/sessions/{setup.Creator.SessionId:D}", invalidCredential))
        using (var denied = await setup.Client.SendAsync(badCredential, TestContext.Current.CancellationToken))
            Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);

        using (var malformed = await setup.Client.PostAsync("/api/sessions/join",
            new StringContent("{synthetic-malformed-request-marker", Encoding.UTF8, "application/json"), TestContext.Current.CancellationToken))
            Assert.Equal(HttpStatusCode.BadRequest, malformed.StatusCode);

        using var statusResponse = await setup.Client.SendAsync(
            Authenticated(HttpMethod.Get, $"/api/sessions/{setup.Creator.SessionId:D}", setup.Creator.Credential), TestContext.Current.CancellationToken);
        using var statusJson = JsonDocument.Parse(await statusResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var status = statusJson.RootElement;
        var ticketRequest = Authenticated(HttpMethod.Post, $"/api/sessions/{setup.Creator.SessionId:D}/connection-ticket", setup.Creator.Credential);
        using var ticketResponse = await setup.Client.SendAsync(ticketRequest, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, ticketResponse.StatusCode);
        using var ticketJson = JsonDocument.Parse(await ticketResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var ticket = ticketJson.RootElement.GetProperty("ticket").GetString()!;

        var untrustedClient = setup.Factory.Server.CreateWebSocketClient();
        untrustedClient.ConfigureRequest = request => request.Headers["Origin"] = "https://untrusted.example";
        var rejectedConnection = await Assert.ThrowsAsync<InvalidOperationException>(() => untrustedClient.ConnectAsync(
            new Uri($"ws://localhost/hubs/session?sessionId={setup.Creator.SessionId:D}&access_token={Uri.EscapeDataString(ticket)}"),
            TestContext.Current.CancellationToken));
        Assert.Contains("status code: 403", rejectedConnection.Message, StringComparison.OrdinalIgnoreCase);

        using (var rejectedMetadata = await setup.Client.PostAsJsonAsync($"/api/sessions/{setup.Creator.SessionId:D}/transfers",
            new { operationId = Guid.NewGuid(), admissionSequence = 1, expectedSessionRevision = status.GetProperty("revision").GetInt64(),
                kind = "File", declaredBytes = 1, fileName = privateFileName }, TestContext.Current.CancellationToken))
            Assert.Equal(HttpStatusCode.Unauthorized, rejectedMetadata.StatusCode);

        var negotiationId = Guid.NewGuid();
        var sdp = ValidSdp.Replace("s=-", $"s={sdpMarker}", StringComparison.Ordinal);
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, sdp)));
        var receivedOffer = await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Contains(sdpMarker, receivedOffer.GetProperty("sdp").GetString(), StringComparison.Ordinal);
        var candidate = $"candidate:1 1 UDP 2122260223 synthetic-address-{iceMarker} 5000 typ host";
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendIceCandidate", Candidate(setup.Creator, negotiationId, candidate, "0", 0)));
        var receivedCandidate = await setup.JoinerSocket.WaitForEventAsync("IceCandidateReceived");
        Assert.Contains(iceMarker, receivedCandidate.GetProperty("candidate").GetString(), StringComparison.Ordinal);

        var captured = capture.Captured;
        Assert.Contains("safe-positive-control-event", captured, StringComparison.Ordinal);
        Assert.Contains("safe-positive-control-scope", captured, StringComparison.Ordinal);
        foreach (var marker in new[] { invalidCredential, setup.Creator.Credential, setup.Creator.PairingCode, ticket, privateFileName, sdpMarker, iceMarker })
            Assert.False(captured.Contains(marker, StringComparison.Ordinal), "A synthetic sensitive marker was captured in application logs.");
    }

    private static WebApplicationFactory<Program> CreateFactory(
        bool failOfferDelivery = false,
        TestClock? clock = null,
        SessionOptions? sessionOptions = null,
        bool pauseConnectionRegistration = false,
        ControlledDelivery? controlledDelivery = null,
        ILoggerProvider? loggerProvider = null,
        bool disableCleanup = false) => new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
    {
        builder.ConfigureLogging(logging =>
        {
            logging.ClearProviders();
            if (loggerProvider is not null) logging.AddProvider(loggerProvider);
        });
        builder.ConfigureTestServices(services =>
        {
            if (disableCleanup) services.RemoveAll<Microsoft.Extensions.Hosting.IHostedService>();
            services.RemoveAll<SignalRConnectionOptions>();
            services.AddSingleton(SignalRConnectionOptions.FromConfiguration(
                new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["DropLink:SignalR:TrustedOrigins:0"] = Origin
                }).Build(), 1000));
            if (failOfferDelivery)
            {
                services.RemoveAll<IHubContext<SessionHub>>();
                services.AddSingleton<IHubContext<SessionHub>, FailingHubContext>();
            }
            if (controlledDelivery is not null)
            {
                services.RemoveAll<IHubContext<SessionHub>>();
                services.AddSingleton<IHubContext<SessionHub>>(new ControlledDeliveryHubContext(controlledDelivery));
            }
            if (pauseConnectionRegistration)
            {
                services.RemoveAll<ISessionManager>();
                services.AddSingleton<ISessionManager>(provider => new PausingSessionManager(provider.GetRequiredService<InMemorySessionManager>()));
            }
            if (clock is not null && sessionOptions is not null)
            {
                services.RemoveAll<TimeProvider>();
                services.AddSingleton<TimeProvider>(clock);
                services.RemoveAll<SessionOptions>();
                services.AddSingleton(sessionOptions);
                services.RemoveAll<InMemorySessionManager>();
                services.RemoveAll<ISessionManager>();
                services.AddSingleton<InMemorySessionManager>(provider => new InMemorySessionManager(
                    sessionOptions,
                    clock,
                    provider.GetRequiredService<IPairingCodeGenerator>(),
                    provider.GetRequiredService<ICredentialService>()));
                services.AddSingleton<ISessionManager>(provider => provider.GetRequiredService<InMemorySessionManager>());
            }
        });
    });

    private static async Task<SessionSetup> CreatePendingPairAsync(WebApplicationFactory<Program>? existingFactory = null)
    {
        var factory = existingFactory ?? CreateFactory();
        var client = factory.CreateClient(ClientOptions);
        var creator = await CreateSessionAsync(client);
        using var joinResponse = await client.PostAsJsonAsync("/api/sessions/join", new { pairingCode = creator.PairingCode }, TestContext.Current.CancellationToken);
        joinResponse.EnsureSuccessStatusCode();
        var joinJson = await joinResponse.Content.ReadFromJsonAsync<CredentialResponse>(TestContext.Current.CancellationToken);
        var joiner = new Participant(joinJson!.SessionId, joinJson.ParticipantId, joinJson.Credential, string.Empty);
        var creatorSocket = await ConnectAsync(factory, creator);
        var joinerSocket = await ConnectAsync(factory, joiner);
        return new(factory, client, creator, joiner, creatorSocket, joinerSocket);
    }

    private static async Task<SessionSetup> CreateApprovedPairAsync(WebApplicationFactory<Program>? factory = null)
    {
        var setup = await CreatePendingPairAsync(factory);
        using var response = await Lifecycle(setup.Client, setup.Creator, "approve", new { pendingParticipantId = setup.Joiner.ParticipantId });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        return setup;
    }

    private static async Task<Participant> CreateSessionAsync(HttpClient client)
    {
        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        response.EnsureSuccessStatusCode();
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        return new(root.GetProperty("sessionId").GetGuid(), root.GetProperty("participantId").GetGuid(),
            root.GetProperty("credential").GetString()!, root.GetProperty("pairingCode").GetString()!);
    }

    private static async Task<SignalSocket> ConnectAsync(WebApplicationFactory<Program> factory, Participant participant,
        TaskCompletionSource<WebSocket>? socketReady = null, Guid? recoveryCycleId = null)
    {
        using var client = factory.CreateClient(ClientOptions);
        var recoveryQuery = recoveryCycleId is { } cycleId ? $"?recoveryCycleId={cycleId:D}" : string.Empty;
        using var ticketRequest = Authenticated(HttpMethod.Post, $"/api/sessions/{participant.SessionId:D}/connection-ticket{recoveryQuery}", participant.Credential);
        using var ticketResponse = await client.SendAsync(ticketRequest, TestContext.Current.CancellationToken);
        ticketResponse.EnsureSuccessStatusCode();
        using var ticketJson = JsonDocument.Parse(await ticketResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var ticket = ticketJson.RootElement.GetProperty("ticket").GetString()!;

        var webSocketClient = factory.Server.CreateWebSocketClient();
        webSocketClient.ConfigureRequest = request => request.Headers["Origin"] = Origin;
        var socket = await webSocketClient.ConnectAsync(new Uri($"ws://localhost/hubs/session?sessionId={participant.SessionId:D}&access_token={Uri.EscapeDataString(ticket)}"), TestContext.Current.CancellationToken);
        socketReady?.TrySetResult(socket);
        var handshake = Encoding.UTF8.GetBytes("{\"protocol\":\"json\",\"version\":1}\u001e");
        await socket.SendAsync(handshake, WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
        var responseBuffer = new byte[1024];
        var handshakeResponse = await socket.ReceiveAsync(responseBuffer, TestContext.Current.CancellationToken);
        if (!Encoding.UTF8.GetString(responseBuffer, 0, handshakeResponse.Count).StartsWith("{}\u001e", StringComparison.Ordinal))
        {
            socket.Dispose();
            throw new WebSocketException("The SignalR JSON handshake was rejected.");
        }
        var signalSocket = new SignalSocket(socket);
        if (recoveryCycleId is not null && !await signalSocket.InvokeBooleanAsync("ConfirmRecoveryConnection"))
        {
            signalSocket.Dispose();
            throw new WebSocketException("The authenticated recovery connection was not confirmed by the server.");
        }
        return signalSocket;
    }

    private static async Task<JsonElement?> ReceiveRevocationEventIfDeliveredAsync(SignalSocket socket, string target)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
        timeout.CancelAfter(TimeSpan.FromMilliseconds(250));
        try { return await socket.WaitForEventWithCancellationAsync(target, timeout.Token); }
        catch (OperationCanceledException) when (timeout.IsCancellationRequested) { return null; }
        catch (WebSocketException) { return null; }
    }

    private static HttpRequestMessage Authenticated(HttpMethod method, string path, string credential)
    {
        var request = new HttpRequestMessage(method, path);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credential);
        return request;
    }

    private static async Task<HttpResponseMessage> Lifecycle(HttpClient client, Participant actor, string operation, object? body)
    {
        using var request = Authenticated(HttpMethod.Post, $"/api/sessions/{actor.SessionId:D}/{operation}", actor.Credential);
        if (body is not null) request.Content = JsonContent.Create(body);
        return await client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> RecoveryRequest(SessionSetup setup, Participant actor, object body) =>
        Lifecycle(setup.Client, actor, "recovery", body);

    private static Task<HttpResponseMessage> RecoveryReadinessRequest(SessionSetup setup, Participant actor, object body) =>
        Lifecycle(setup.Client, actor, "recovery/readiness", body);

    private static async Task<Guid> EstablishInitialLogicalConnection(SessionSetup setup, bool waitForEvents = true)
    {
        // Drain approval notices before observing connection-state notifications.
        if (waitForEvents)
        {
            await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
            await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
            await setup.CreatorSocket.WaitForEventAsync("TransportStateChanged");
            await setup.JoinerSocket.WaitForEventAsync("TransportStateChanged");
        }
        var negotiationId = Guid.NewGuid();
        Assert.Null(await setup.CreatorSocket.InvokeAsync("SendOffer", Offer(setup.Creator, negotiationId, ValidSdp, "1")));
        if (waitForEvents) await setup.JoinerSocket.WaitForEventAsync("OfferReceived");
        Assert.Null(await setup.JoinerSocket.InvokeAsync("SendAnswer", Answer(setup.Joiner, negotiationId, ValidSdp, "1")));
        if (waitForEvents) await setup.CreatorSocket.WaitForEventAsync("AnswerReceived");

        using var creatorConnected = await Lifecycle(setup.Client, setup.Creator, "connected", null);
        Assert.Equal(HttpStatusCode.OK, creatorConnected.StatusCode);
        if (waitForEvents)
        {
            await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
            await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
            await setup.CreatorSocket.WaitForEventAsync("TransportStateChanged");
            await setup.JoinerSocket.WaitForEventAsync("TransportStateChanged");
        }
        using var joinerConnected = await Lifecycle(setup.Client, setup.Joiner, "connected", null);
        Assert.Equal(HttpStatusCode.OK, joinerConnected.StatusCode);
        if (waitForEvents)
        {
            await setup.CreatorSocket.WaitForEventAsync("SessionStateChanged");
            await setup.JoinerSocket.WaitForEventAsync("SessionStateChanged");
            await setup.CreatorSocket.WaitForEventAsync("TransportStateChanged");
            await setup.JoinerSocket.WaitForEventAsync("TransportStateChanged");
        }
        return negotiationId;
    }

    private static Dictionary<string, object?> Offer(Participant participant, Guid negotiationId, string? sdp, string negotiationEpoch = "1") => new()
    {
        ["sessionId"] = participant.SessionId,
        ["negotiationId"] = negotiationId,
        ["negotiationEpoch"] = negotiationEpoch,
        ["sdp"] = sdp
    };

    private static object Answer(Participant participant, Guid negotiationId, string? sdp, string negotiationEpoch = "1") => new
    {
        sessionId = participant.SessionId,
        negotiationId,
        negotiationEpoch,
        sdp
    };

    private static object Candidate(Participant participant, Guid negotiationId, string? candidate, string? sdpMid, int? sdpMLineIndex,
        string negotiationEpoch = "1") => new
    {
        sessionId = participant.SessionId,
        negotiationId,
        negotiationEpoch,
        candidate,
        sdpMid,
        sdpMLineIndex
    };

    private sealed record CredentialResponse(Guid SessionId, Guid ParticipantId, string Credential);
    private sealed record Participant(Guid SessionId, Guid ParticipantId, string Credential, string PairingCode);

    private sealed class SessionSetup(
        WebApplicationFactory<Program> factory,
        HttpClient client,
        Participant creator,
        Participant joiner,
        SignalSocket creatorSocket,
        SignalSocket joinerSocket) : IDisposable
    {
        public WebApplicationFactory<Program> Factory { get; } = factory;
        public HttpClient Client { get; } = client;
        public Participant Creator { get; } = creator;
        public Participant Joiner { get; } = joiner;
        public SignalSocket CreatorSocket { get; set; } = creatorSocket;
        public SignalSocket JoinerSocket { get; } = joinerSocket;
        public void Dispose()
        {
            CreatorSocket.Dispose();
            JoinerSocket.Dispose();
            Client.Dispose();
            Factory.Dispose();
        }
    }

    private sealed class SignalSocket(WebSocket socket) : IDisposable
    {
        private readonly WebSocket _socket = socket;
        private readonly StringBuilder _buffer = new();
        private readonly List<JsonElement> _messages = [];
        private readonly SemaphoreSlim _receiveLock = new(1, 1);
        private int _nextInvocationId;

        public async Task<string?> InvokeAsync(string target, object? payload)
        {
            var id = await SendInvocationAsync(target, payload);
            return await WaitForCompletionAsync(id);
        }

        public async Task<bool> InvokeBooleanAsync(string target)
        {
            var id = await SendInvocationAsync(target);
            return await ReadBooleanCompletionAsync(id);
        }

        public async Task<bool> InvokeBooleanAsync(string target, object? payload)
        {
            var id = await SendInvocationAsync(target, payload);
            return await ReadBooleanCompletionAsync(id);
        }

        private async Task<bool> ReadBooleanCompletionAsync(string id)
        {
            var message = await ReadMatchingAsync(candidate =>
                candidate.TryGetProperty("type", out var type) && type.GetInt32() == 3 &&
                candidate.TryGetProperty("invocationId", out var invocationId) && invocationId.GetString() == id,
                candidate => candidate.Clone());
            if (message.TryGetProperty("error", out var error))
                throw new WebSocketException(error.GetString() ?? "Recovery connection confirmation failed.");
            if (!message.TryGetProperty("result", out var result)) return false;
            if (result.ValueKind == JsonValueKind.True) return true;
            return result.ValueKind == JsonValueKind.Object && result.TryGetProperty("bothParticipantsReady", out var ready) && ready.ValueKind == JsonValueKind.True;
        }

        public async Task<string?> InvokeRawAsync(string target, string rawJsonArgument)
        {
            var id = Interlocked.Increment(ref _nextInvocationId).ToString(System.Globalization.CultureInfo.InvariantCulture);
            var message = $"{{\"type\":1,\"invocationId\":\"{id}\",\"target\":\"{target}\",\"arguments\":[{rawJsonArgument}]}}\u001e";
            await _socket.SendAsync(Encoding.UTF8.GetBytes(message), WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
            return await WaitForCompletionAsync(id);
        }

        public async Task<string> SendInvocationAsync(string target, object? payload)
        {
            var id = Interlocked.Increment(ref _nextInvocationId).ToString(System.Globalization.CultureInfo.InvariantCulture);
            var message = JsonSerializer.Serialize(new { type = 1, invocationId = id, target, arguments = new[] { payload } }) + "\u001e";
            var bytes = Encoding.UTF8.GetBytes(message);
            await _socket.SendAsync(bytes, WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
            return id;
        }

        public async Task<string> SendInvocationAsync(string target)
        {
            var id = Interlocked.Increment(ref _nextInvocationId).ToString(System.Globalization.CultureInfo.InvariantCulture);
            var message = JsonSerializer.Serialize(new { type = 1, invocationId = id, target, arguments = Array.Empty<object>() }) + "\u001e";
            await _socket.SendAsync(Encoding.UTF8.GetBytes(message), WebSocketMessageType.Text, true, TestContext.Current.CancellationToken);
            return id;
        }

        public async Task<string?> WaitForCompletionAsync(string invocationId)
        {
            var message = await ReadMatchingAsync(message =>
                message.TryGetProperty("type", out var type) && type.GetInt32() == 3 &&
                message.TryGetProperty("invocationId", out var id) && id.GetString() == invocationId,
                message => message.Clone());
            if (message.TryGetProperty("error", out var error)) return error.GetString();
            if (message.TryGetProperty("result", out var result) &&
                result.ValueKind == JsonValueKind.Object &&
                result.TryGetProperty("succeeded", out var succeeded) && succeeded.GetBoolean())
                return null;
            return result.ValueKind == JsonValueKind.Object && result.TryGetProperty("errorCode", out var errorCode)
                ? errorCode.GetString()
                : "invalid_signaling_result";
        }

        public Task<JsonElement> WaitForEventAsync(string target) => WaitForEventWithCancellationAsync(target, CancellationToken.None);

        public async Task<JsonElement> WaitForTransportRevisionAsync(long revision)
        {
            while (true)
            {
                var notification = await WaitForEventAsync("TransportStateChanged");
                if (notification.GetProperty("revision").GetInt64() >= revision) return notification;
            }
        }

        public Task<JsonElement> WaitForEventWithCancellationAsync(string target, CancellationToken cancellationToken) => ReadMatchingAsync(message =>
                message.TryGetProperty("type", out var type) && type.GetInt32() == 1 &&
                message.TryGetProperty("target", out var name) && name.GetString() == target,
            message => message.GetProperty("arguments")[0].Clone(), cancellationToken);

        public async Task CloseAsync()
        {
            if (_socket.State == WebSocketState.Open)
                await _socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "test complete", TestContext.Current.CancellationToken);
        }

        public async Task AssertTerminatedAsync()
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
            timeout.CancelAfter(TimeSpan.FromSeconds(4));
            var bytes = new byte[1024];
            await _receiveLock.WaitAsync(timeout.Token);
            try
            {
                while (_socket.State is WebSocketState.Open or WebSocketState.CloseSent)
                {
                    var received = await _socket.ReceiveAsync(bytes, timeout.Token);
                    if (received.MessageType == WebSocketMessageType.Close) break;
                }
            }
            catch (WebSocketException) when (IsTerminatedState(_socket.State))
            {
                // A transport error is accepted only when the socket is observably terminal.
            }
            finally
            {
                _receiveLock.Release();
            }
            Assert.True(IsTerminatedState(_socket.State), $"Expected a terminated WebSocket, but its state was {_socket.State}.");
        }

        private async Task<T> ReadMatchingAsync<T>(Func<JsonElement, bool> predicate, Func<JsonElement, T> result, CancellationToken cancellationToken = default)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(TestContext.Current.CancellationToken);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, cancellationToken);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            await _receiveLock.WaitAsync(linked.Token);
            try
            {
                while (true)
                {
                    var matchingIndex = _messages.FindIndex(message => predicate(message));
                    if (matchingIndex >= 0)
                    {
                        var matching = _messages[matchingIndex];
                        _messages.RemoveAt(matchingIndex);
                        return result(matching);
                    }

                    if (IsTerminatedState(_socket.State))
                        throw new WebSocketException("The SignalR socket has already reached a terminal state.");

                    await ReceiveMessagesAsync(linked.Token);
                }
            }
            finally
            {
                _receiveLock.Release();
            }

        }

        private async Task ReceiveMessagesAsync(CancellationToken cancellationToken)
        {
            if (IsTerminatedState(_socket.State))
                throw new WebSocketException("The SignalR socket has already reached a terminal state.");

            var bytes = new byte[16 * 1024];
            var received = await _socket.ReceiveAsync(bytes, cancellationToken);
            if (received.MessageType == WebSocketMessageType.Close) throw new WebSocketException("The SignalR socket closed unexpectedly.");
            _buffer.Append(Encoding.UTF8.GetString(bytes, 0, received.Count));
            while (true)
            {
                var text = _buffer.ToString();
                var separator = text.IndexOf('\u001e');
                if (separator < 0) break;
                var json = text[..separator];
                _buffer.Remove(0, separator + 1);
                if (json.Length == 0) continue;
                using var document = JsonDocument.Parse(json);
                _messages.Add(document.RootElement.Clone());
            }
        }

        private bool IsTerminatedState(WebSocketState state) =>
            state is WebSocketState.CloseReceived or WebSocketState.Closed or WebSocketState.Aborted;

        public void Dispose()
        {
            _socket.Dispose();
            _receiveLock.Dispose();
        }
    }

    private sealed class PausingSessionManager(ISessionManager inner) : ISessionManager
    {
        private int _pauseOnResolve;
        private int _resolveCount;
        public TaskCompletionSource ResolvePaused { get; private set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource ContinueResolve { get; private set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void ArmResolvePause(int callNumber)
        {
            Interlocked.Exchange(ref _resolveCount, 0);
            ResolvePaused = new(TaskCreationOptions.RunContinuationsAsynchronously);
            ContinueResolve = new(TaskCreationOptions.RunContinuationsAsynchronously);
            Interlocked.Exchange(ref _pauseOnResolve, callNumber);
        }

        public SessionOperationResult Create() => inner.Create();
        public SessionOperationResult Join(string? pairingCode) => inner.Join(pairingCode);
        public SessionOperationResult Approve(Guid sessionId, Guid actorId, Guid pendingParticipantId, string? credential, bool approve) => inner.Approve(sessionId, actorId, pendingParticipantId, credential, approve);
        public SessionOperationResult Withdraw(Guid sessionId, Guid participantId, string? credential) => inner.Withdraw(sessionId, participantId, credential);
        public SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential) => inner.Connect(sessionId, participantId, credential);
        public int CleanupExpiredSessions() => inner.CleanupExpiredSessions();
        public IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents() => inner.CleanupExpiredSessionsWithEvents();
        public SessionOperationResult Validate(Guid sessionId, Guid participantId, string? credential) => inner.Validate(sessionId, participantId, credential);
        public AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential) => inner.Authenticate(sessionId, credential);
        public AuthenticatedParticipant? ResolveTicketParticipant(Guid sessionId, Guid participantId)
        {
            var participant = inner.ResolveTicketParticipant(sessionId, participantId);
            var call = Interlocked.Increment(ref _resolveCount);
            if (participant is not null && call == Volatile.Read(ref _pauseOnResolve))
            {
                ResolvePaused.TrySetResult();
                ContinueResolve.Task.GetAwaiter().GetResult();
            }
            return participant;
        }
        public SignalingParticipantContext? ResolveSignalingContext(Guid sessionId, Guid participantId) => inner.ResolveSignalingContext(sessionId, participantId);
        public SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential) => inner.ReadStatus(sessionId, participantId, credential);
        public SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false) => inner.Close(sessionId, participantId, credential, failed);
        public RecoveryOperationResult StartOrJoinRecovery(Guid sessionId, Guid participantId, string? credential, long expectedRevision, RecoveryPurpose purpose) => inner.StartOrJoinRecovery(sessionId, participantId, credential, expectedRevision, purpose);
        public SessionOperationResult ReportRecoveryTransportLoss(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) => inner.ReportRecoveryTransportLoss(sessionId, participantId, credential, cycleId, epoch, generation);
        public SessionOperationResult ReportRecoveryReadiness(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) => inner.ReportRecoveryReadiness(sessionId, participantId, credential, cycleId, epoch, generation);
        public SessionOperationResult RequestReplacementNegotiation(Guid sessionId, Guid participantId, string? credential, Guid cycleId, long epoch, long generation) => inner.RequestReplacementNegotiation(sessionId, participantId, credential, cycleId, epoch, generation);
        public SessionOperationResult CompleteRecovery(Guid sessionId, Guid participantId, string? credential, Guid cycleId, bool exhausted) => inner.CompleteRecovery(sessionId, participantId, credential, cycleId, exhausted);
        public SessionOperationResult SettleSignalRRecoveryConnection(AuthenticatedParticipant participant, Guid cycleId, IReadOnlyCollection<Guid> currentlyConnectedParticipantIds) => inner.SettleSignalRRecoveryConnection(participant, cycleId, currentlyConnectedParticipantIds);
        public SessionOperationResult ReadRecoveryState(Guid sessionId, Guid participantId, string? credential) => inner.ReadRecoveryState(sessionId, participantId, credential);
        public bool TryUseRecoveryTicketBudget(Guid sessionId, Guid participantId, string? credential, Guid cycleId) => inner.TryUseRecoveryTicketBudget(sessionId, participantId, credential, cycleId);
        public ConnectionTicketAuthorization? GetConnectionTicketAuthorization(AuthenticatedParticipant participant, Guid? recoveryCycleId) => inner.GetConnectionTicketAuthorization(participant, recoveryCycleId);
        public bool IsConnectionTicketAuthorizationCurrent(AuthenticatedParticipant participant, Guid? recoveryCycleId) => inner.IsConnectionTicketAuthorizationCurrent(participant, recoveryCycleId);
        public bool TryConsumeConnectionTicketAuthorization(AuthenticatedParticipant participant, Guid? recoveryCycleId) => inner.TryConsumeConnectionTicketAuthorization(participant, recoveryCycleId);
        public bool TryUseRecoveryTicketBudget(AuthenticatedParticipant participant, Guid cycleId) => inner.TryUseRecoveryTicketBudget(participant, cycleId);
    }

    public sealed class ControlledDelivery
    {
        public string TargetMethod { get; init; } = nameof(ISessionHubClient.OfferReceived);
        public object? Payload { get; set; }
        public TaskCompletionSource SendStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource CancellationObserved { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Release { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class ControlledDeliveryHubContext : IHubContext<SessionHub>
    {
        public ControlledDeliveryHubContext(ControlledDelivery delivery)
        {
            Clients = DispatchProxy.Create<IHubClients, ControlledHubClientsProxy>();
            ((ControlledHubClientsProxy)(object)Clients).Delivery = delivery;
        }

        public IHubClients Clients { get; }
        public IGroupManager Groups { get; } = new NoOpGroupManager();
    }

    public class ControlledHubClientsProxy : DispatchProxy
    {
        public ControlledDelivery? Delivery { get; set; }
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            var client = DispatchProxy.Create<ISingleClientProxy, ControlledClientProxy>();
            ((ControlledClientProxy)(object)client).Delivery = Delivery;
            return client;
        }
    }

    public class ControlledClientProxy : DispatchProxy
    {
        public ControlledDelivery? Delivery { get; set; }
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            var delivery = Delivery ?? throw new InvalidOperationException("Test delivery controller is missing.");
            if (args?.FirstOrDefault() is not string method || method != delivery.TargetMethod)
                return Task.CompletedTask;
            delivery.Payload = args.Length > 1 && args[1] is object?[] payload && payload.Length > 0
                ? payload[0]
                : args.Length > 1 ? args[1] : null;
            return SendControlledAsync(args.Length > 2 && args[2] is CancellationToken token ? token : CancellationToken.None);
        }

        private async Task SendControlledAsync(CancellationToken cancellationToken)
        {
            var delivery = Delivery ?? throw new InvalidOperationException("Test delivery controller is missing.");
            delivery.SendStarted.TrySetResult();
            try { await delivery.Release.Task.WaitAsync(cancellationToken); }
            catch (OperationCanceledException)
            {
                delivery.CancellationObserved.TrySetResult();
                throw;
            }
        }
    }

    private sealed class FailingHubContext : IHubContext<SessionHub>
    {
        public FailingHubContext() { }
        public IHubClients Clients { get; } = DispatchProxy.Create<IHubClients, TypedHubClientsProxy>();
        public IGroupManager Groups { get; } = new NoOpGroupManager();
    }

    public class TypedHubClientsProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) =>
            DispatchProxy.Create<ISingleClientProxy, SignalingClientProxy>();
    }

    public class SignalingClientProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) =>
            args?.FirstOrDefault() is string method && method == nameof(ISessionHubClient.OfferReceived)
                ? Task.FromException(new IOException("synthetic signaling relay failure"))
                : Task.CompletedTask;
    }

    private sealed class NoOpGroupManager : IGroupManager
    {
        public Task AddToGroupAsync(string connectionId, string groupName, CancellationToken cancellationToken = default) => Task.CompletedTask;
        public Task RemoveFromGroupAsync(string connectionId, string groupName, CancellationToken cancellationToken = default) => Task.CompletedTask;
    }

    private sealed class TestClock : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 15, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) => new NoOpTimer();
        public void Advance(TimeSpan duration) => _now += duration;

        private sealed class NoOpTimer : ITimer
        {
            public bool Change(TimeSpan dueTime, TimeSpan period) => true;
            public void Dispose() { }
            public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        }
    }

    public sealed class CapturingLoggerProvider : ILoggerProvider, ISupportExternalScope
    {
        private readonly ConcurrentQueue<string> _entries = new();
        private IExternalScopeProvider _scopes = new LoggerExternalScopeProvider();
        public string Captured => string.Join(Environment.NewLine, _entries);
        public ILogger CreateLogger(string categoryName) => new CapturingLogger(this, categoryName);
        public void SetScopeProvider(IExternalScopeProvider scopeProvider) => _scopes = scopeProvider;
        public void Dispose() { }

        private void Capture<TState>(string category, LogLevel level, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            var parts = new List<string> { category, level.ToString(), eventId.Name ?? string.Empty, formatter(state, exception) };
            if (state is IEnumerable<KeyValuePair<string, object?>> properties)
                parts.AddRange(properties.Select(property => $"{property.Key}={property.Value}"));
            _scopes.ForEachScope((scope, values) => values.Add($"scope={scope}"), parts);
            if (exception is not null) parts.Add(exception.ToString());
            _entries.Enqueue(string.Join(" | ", parts));
        }

        private sealed class CapturingLogger(CapturingLoggerProvider owner, string categoryName) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => owner._scopes.Push(state);
            public bool IsEnabled(LogLevel logLevel) => true;
            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter) => owner.Capture(categoryName, logLevel, eventId, state, exception, formatter);
        }
    }
}
