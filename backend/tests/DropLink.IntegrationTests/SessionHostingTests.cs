using DropLink.Api.Sessions;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SessionHostingTests
{
    [Fact]
    public async Task Api_registers_session_manager_as_shared_singleton_and_uses_defaults()
    {
        using var factory = new WebApplicationFactory<Program>();
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { BaseAddress = new Uri("https://localhost"), AllowAutoRedirect = false });
        var first = factory.Services.GetRequiredService<ISessionManager>(); var second = factory.Services.GetRequiredService<ISessionManager>();
        Assert.Same(first, second);
        var options = factory.Services.GetRequiredService<SessionOptions>();
        Assert.Equal(TimeSpan.FromMinutes(5), options.PairingCodeLifetime); Assert.Equal(TimeSpan.FromSeconds(60), options.ApprovalLifetime);
        Assert.Equal(TimeSpan.FromSeconds(30), options.ConnectionLifetime); Assert.Equal(TimeSpan.FromMinutes(15), options.InactivityLifetime);
        Assert.Equal(TimeSpan.FromSeconds(30), factory.Services.GetRequiredService<SessionCleanupOptions>().Interval);
        Assert.Equal(System.Net.HttpStatusCode.OK, (await client.GetAsync("/health", TestContext.Current.CancellationToken)).StatusCode);
    }

    [Fact]
    public void Invalid_session_configuration_is_rejected_during_startup()
    {
        var services = new ServiceCollection(); var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { { "DropLink:Sessions:MaximumSessions", "0" } }).Build();
        Assert.Throws<ArgumentOutOfRangeException>(() => services.AddDropLinkSessions(config));
    }

    [Theory]
    [InlineData("0")]
    [InlineData("10001")]
    public void Unsafe_capacity_configuration_is_rejected(string capacity)
    {
        var services = new ServiceCollection(); var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { { "DropLink:Sessions:MaximumSessions", capacity } }).Build();
        Assert.Throws<ArgumentOutOfRangeException>(() => services.AddDropLinkSessions(config));
    }

    [Theory]
    [InlineData("00:00:00")]
    [InlineData("00:00:00.500")]
    [InlineData("00:05:01")]
    [InlineData("2.00:00:00")]
    public void Unsupported_cleanup_intervals_are_rejected(string interval)
    {
        var services = new ServiceCollection(); var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { { "DropLink:Sessions:CleanupInterval", interval } }).Build();
        Assert.Throws<InvalidOperationException>(() => services.AddDropLinkSessions(config));
    }

    [Fact]
    public void Conservative_configuration_boundaries_are_accepted()
    {
        var services = new ServiceCollection(); var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { { "DropLink:Sessions:MaximumSessions", "10000" }, { "DropLink:Sessions:CodeAttempts", "20" }, { "DropLink:Sessions:CleanupInterval", "00:05:00" }, { "DropLink:Sessions:PairingCodeLifetime", "01:00:00" }, { "DropLink:Sessions:ApprovalLifetime", "00:10:00" }, { "DropLink:Sessions:ConnectionLifetime", "00:10:00" }, { "DropLink:Sessions:InactivityLifetime", "1.00:00:00" } }).Build();
        services.AddDropLinkSessions(config);
        Assert.Equal(10000, services.BuildServiceProvider().GetRequiredService<SessionOptions>().MaximumSessions);
    }

    [Theory]
    [InlineData("PairingCodeLifetime", "01:00:01")]
    [InlineData("ApprovalLifetime", "00:10:01")]
    [InlineData("ConnectionLifetime", "00:10:01")]
    [InlineData("InactivityLifetime", "1.00:00:01")]
    public void Excessive_session_lifetimes_are_rejected(string option, string value)
    {
        var services = new ServiceCollection(); var config = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?> { { $"DropLink:Sessions:{option}", value } }).Build();
        Assert.Throws<ArgumentOutOfRangeException>(() => services.AddDropLinkSessions(config));
    }

    [Fact]
    public async Task Cleanup_service_runs_and_stops_with_host_cancellation()
    {
        var manager = new CleanupSpy(); var service = new SessionCleanupService(manager, new(TimeSpan.FromHours(1)), TimeProvider.System);
        using var stop = new CancellationTokenSource(); await service.StartAsync(stop.Token);
        await manager.Invoked.Task.WaitAsync(TestContext.Current.CancellationToken);
        await service.StopAsync(TestContext.Current.CancellationToken);
        Assert.True(service.ExecuteTask!.IsCompleted);
        Assert.True(manager.Count >= 1);
    }

    [Fact]
    public async Task Cleanup_service_runs_on_subsequent_controlled_timer_ticks()
    {
        var manager = new CleanupSpy(); var clock = new ManualTimerProvider(); var service = new SessionCleanupService(manager, new(TimeSpan.FromSeconds(30)), clock);
        await service.StartAsync(TestContext.Current.CancellationToken);
        await manager.Invoked.Task.WaitAsync(TestContext.Current.CancellationToken);
        clock.Advance(TimeSpan.FromSeconds(30));
        clock.Fire();
        await manager.InvokedTwice.Task.WaitAsync(TestContext.Current.CancellationToken);
        await service.StopAsync(TestContext.Current.CancellationToken);
        Assert.Equal(2, manager.Count);
    }

    private sealed class CleanupSpy : ISessionManager
    {
        public int Count; public TaskCompletionSource Invoked { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously); public TaskCompletionSource InvokedTwice { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int CleanupExpiredSessions() { RecordCleanup(); return 0; }
        public IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents() { RecordCleanup(); return []; }
        private void RecordCleanup() { var count = Interlocked.Increment(ref Count); if (count >= 1) Invoked.TrySetResult(); if (count >= 2) InvokedTwice.TrySetResult(); }
        public SessionOperationResult Create() => SessionOperationResult.Fail(SessionError.InvalidState);
        public SessionOperationResult Join(string? code) => SessionOperationResult.Fail(SessionError.InvalidState);
        public SessionOperationResult Approve(Guid s, Guid a, Guid p, string? c, bool b) => SessionOperationResult.Fail(SessionError.InvalidState);
        public SessionOperationResult Withdraw(Guid s, Guid p, string? c) => SessionOperationResult.Fail(SessionError.InvalidState);
        public SessionOperationResult Connect(Guid s, Guid p, string? c) => SessionOperationResult.Fail(SessionError.InvalidState);
        public SessionOperationResult Validate(Guid s, Guid p, string? c) => SessionOperationResult.Fail(SessionError.InvalidState);
        public AuthenticatedParticipant? Authenticate(Guid s, string? c) => null;
        public AuthenticatedParticipant? ResolveTicketParticipant(Guid s, Guid p) => null;
        public SignalingParticipantContext? ResolveSignalingContext(Guid s, Guid p) => null;
        public SessionOperationResult ReadStatus(Guid s, Guid p, string? c) => SessionOperationResult.Fail(SessionError.InvalidState);
        public SessionOperationResult Close(Guid s, Guid p, string? c, bool f = false) => SessionOperationResult.Fail(SessionError.InvalidState);
    }

    private sealed class ManualTimerProvider : TimeProvider
    {
        private ManualTimer? _timer;
        private long _timestamp;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;
        public override long GetTimestamp() => Interlocked.Read(ref _timestamp);
        public void Advance(TimeSpan duration) => Interlocked.Add(ref _timestamp, duration.Ticks);
        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period) => _timer = new(callback, state);
        public void Fire() => _timer!.Fire();
    }
    private sealed class ManualTimer(TimerCallback callback, object? state) : ITimer
    {
        public bool Change(TimeSpan dueTime, TimeSpan period) => true;
        public void Dispose() { }
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
        public void Fire() => callback(state);
    }
}
