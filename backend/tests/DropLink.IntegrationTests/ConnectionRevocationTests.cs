using System.Reflection;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class ConnectionRevocationTests
{
    [Fact]
    public void Stale_disconnect_cannot_mark_participant_absent_after_replacement_registration()
    {
        var time = new AdjustableTimeProvider();
        var manager = new InMemorySessionManager(SessionOptions.Default, time, new SequentialCodes(), new CryptographicCredentialService());
        var created = manager.Create();
        var creator = created.IssuedCredential!;
        var joiner = manager.Join(created.PairingCode).IssuedCredential!;
        Assert.True(manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true).Succeeded);
        Assert.True(manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential).Succeeded);
        Assert.True(manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential).Succeeded);

        var registry = new ParticipantConnectionRegistry(4);
        Action<bool> presence = connected => { _ = manager.SetSignalRPresence(creator.SessionId, creator.ParticipantId, connected); };
        Assert.True(registry.TryRegister(creator.SessionId, creator.ParticipantId, "old", static () => { }, TestContext.Current.CancellationToken, null, presence));
        Assert.True(registry.TryRemove("old", creator.SessionId, creator.ParticipantId, out _));
        Assert.True(registry.TryRegister(creator.SessionId, creator.ParticipantId, "replacement", static () => { }, TestContext.Current.CancellationToken, null, presence));

        Assert.False(registry.TryRemove("old", creator.SessionId, creator.ParticipantId, out _));
        time.Advance(TimeSpan.FromDays(1));
        Assert.Equal(SessionStatus.Connected, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Status);

        Assert.True(registry.TryRemove("replacement", creator.SessionId, creator.ParticipantId, out _));
        time.Advance(TimeSpan.FromDays(1));
        Assert.Equal(SessionError.NotFound, manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Error);
        Assert.Equal("signalr_presence_absent_24_hours", Assert.Single(manager.CleanupExpiredSessionsWithEvents()).Reason);
    }

    [Theory]
    [InlineData(DeliveryFailure.Throw)]
    [InlineData(DeliveryFailure.Cancel)]
    [InlineData(DeliveryFailure.NeverCompletes)]
    public async Task Revocation_aborts_exact_connection_when_terminal_delivery_fails_cancels_or_times_out(DeliveryFailure failure)
    {
        var time = new FixedTimeProvider();
        var manager = new InMemorySessionManager(SessionOptions.Default, time, new SequentialCodes(), new CryptographicCredentialService());
        var created = manager.Create();
        var snapshot = Assert.IsType<SessionSnapshot>(created.Session);
        var creator = Assert.IsType<IssuedParticipantCredential>(created.IssuedCredential);
        var participant = Assert.IsType<AuthenticatedParticipant>(manager.Authenticate(snapshot.SessionId, creator.Credential));
        var tickets = new InMemoryConnectionTicketStore(4, time, manager);
        var ticket = Assert.IsType<ConnectionTicket>(tickets.Issue(participant).Ticket);
        var registry = new ParticipantConnectionRegistry(2);
        var abortCount = 0;
        Assert.True(registry.TryRegister(snapshot.SessionId, participant.ParticipantId, "exact-connection", () => Interlocked.Increment(ref abortCount), TestContext.Current.CancellationToken));
        var neverCompletes = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var hub = TestHubContext.Create(failure, neverCompletes.Task);
        var relay = new SessionSignalingRelay(new NoOpHubContext(), manager, registry, time,
            SignalRConnectionOptions.FromConfiguration(new ConfigurationBuilder().Build(), 1),
            NullLogger<SessionSignalingRelay>.Instance);
        var publisher = new SessionNotificationPublisher(hub, registry, tickets, manager, relay,
            NullLogger<SessionNotificationPublisher>.Instance);

        await publisher.SessionTerminatedAsync(snapshot);
        neverCompletes.TrySetResult();

        Assert.Equal(1, abortCount);
        Assert.Equal(1, hub.TerminalNotificationAttempts);
        Assert.Empty(registry.Snapshot());
        Assert.Null(tickets.Consume(snapshot.SessionId, ticket.Value));
        await publisher.RevokeStaleConnectionsAsync();
        Assert.Equal(1, abortCount);
    }

    public enum DeliveryFailure { Throw, Cancel, NeverCompletes }

    private sealed class FixedTimeProvider : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => new(2026, 12, 15, 0, 0, 0, TimeSpan.Zero);
    }

    private sealed class AdjustableTimeProvider : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 12, 15, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan duration) => _now += duration;
    }

    private sealed class SequentialCodes : IPairingCodeGenerator
    {
        private int _next;
        public string Generate() => Interlocked.Increment(ref _next).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }

    private sealed class TestHubContext : IHubContext<SessionHub>
    {
        private TestHubContext(IHubClients clients, TerminalClientProxy typedClient)
        {
            Clients = clients;
            Groups = new TestGroupManager();
            TypedClient = typedClient;
        }

        public IHubClients Clients { get; }
        public IGroupManager Groups { get; }
        private TerminalClientProxy TypedClient { get; }
        public int TerminalNotificationAttempts => TypedClient.InvocationCount;

        public static TestHubContext Create(DeliveryFailure failure, Task neverCompletes)
        {
            var proxy = DispatchProxy.Create<ISingleClientProxy, TerminalClientProxy>();
            var typedClientProxy = (TerminalClientProxy)(object)proxy;
            typedClientProxy.Delivery = failure switch
            {
                DeliveryFailure.Throw => Task.FromException(new IOException("synthetic terminal send failure")),
                DeliveryFailure.Cancel => Task.FromCanceled(new CancellationToken(canceled: true)),
                _ => neverCompletes
            };
            typedClientProxy.HangUntilCancelled = failure == DeliveryFailure.NeverCompletes;
            var clients = DispatchProxy.Create<IHubClients, HubClientsProxy>();
            ((HubClientsProxy)(object)clients).TypedClient = proxy;
            return new TestHubContext(clients, typedClientProxy);
        }
    }

    private sealed class NoOpHubContext : IHubContext<SessionHub>
    {
        public IHubClients Clients { get; } = DispatchProxy.Create<IHubClients, NoOpHubClientsProxy>();
        public IGroupManager Groups { get; } = new TestGroupManager();
    }

    public class NoOpHubClientsProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) =>
            DispatchProxy.Create<ISingleClientProxy, NoOpClientProxy>();
    }

    public class NoOpClientProxy : DispatchProxy
    {
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) => Task.CompletedTask;
    }

    public class HubClientsProxy : DispatchProxy
    {
        public ISingleClientProxy? TypedClient { get; set; }
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args) => TypedClient;
    }

    public class TerminalClientProxy : DispatchProxy
    {
        public Task? Delivery { get; set; }
        public bool HangUntilCancelled { get; set; }
        public int InvocationCount;
        protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
        {
            Interlocked.Increment(ref InvocationCount);
            if (HangUntilCancelled && args?.Length > 2 && args[2] is CancellationToken token)
                return WaitUntilCancelledAsync(token);
            return Delivery ?? Task.CompletedTask;
        }

        private static async Task WaitUntilCancelledAsync(CancellationToken cancellationToken) =>
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
    }

    private sealed class TestGroupManager : IGroupManager
    {
        public Task AddToGroupAsync(string connectionId, string groupName, CancellationToken cancellationToken = default) => Task.CompletedTask;
        public Task RemoveFromGroupAsync(string connectionId, string groupName, CancellationToken cancellationToken = default) => Task.CompletedTask;
    }
}
