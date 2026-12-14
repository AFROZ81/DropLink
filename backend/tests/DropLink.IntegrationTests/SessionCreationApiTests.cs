using System.Text.Json;
using System.Net.Http.Json;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SessionCreationApiTests
{
    [Fact]
    public async Task Create_returns_201_with_creator_credential_pairing_code_expiry_and_no_store()
    {
        using var fixture = CreateFactory();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var root = json.RootElement;
        Assert.Equal(System.Net.HttpStatusCode.Created, response.StatusCode);
        Assert.True(Guid.TryParse(root.GetProperty("sessionId").GetString(), out _));
        Assert.True(Guid.TryParse(root.GetProperty("participantId").GetString(), out _));
        Assert.Equal(43, root.GetProperty("credential").GetString()!.Length);
        Assert.Matches("^[0-9]{6}$", root.GetProperty("pairingCode").GetString());
        Assert.Equal("000001", root.GetProperty("pairingCode").GetString());
        Assert.Equal(fixture.Clock.GetUtcNow().AddMinutes(5), root.GetProperty("expiresAt").GetDateTimeOffset());
        Assert.Equal("WaitingForPeer", root.GetProperty("status").GetString());
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
    }

    [Fact]
    public async Task Join_returns_pending_scoped_response_without_creator_secrets_or_verifier()
    {
        using var fixture = CreateFactory();
        using var client = fixture.Factory.CreateClient(ClientOptions);
        using var created = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var createJson = JsonDocument.Parse(await created.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var creatorCredential = createJson.RootElement.GetProperty("credential").GetString()!;
        var code = createJson.RootElement.GetProperty("pairingCode").GetString()!;
        using var request = JsonContent.Create(new { pairingCode = code });
        using var response = await client.PostAsync("/api/sessions/join", request, TestContext.Current.CancellationToken);
        var body = await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(body);

        Assert.Equal(System.Net.HttpStatusCode.OK, response.StatusCode);
        Assert.NotEqual(creatorCredential, json.RootElement.GetProperty("credential").GetString());
        Assert.Equal("AwaitingApproval", json.RootElement.GetProperty("status").GetString());
        Assert.Equal("Pending", json.RootElement.GetProperty("permission").GetString());
        Assert.DoesNotContain(creatorCredential, body, StringComparison.Ordinal);
        Assert.DoesNotContain("verifier", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("creatorCredential", body, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
    }

    [Theory]
    [InlineData("12345")]
    [InlineData("12345x")]
    [InlineData("１２３４５６")]
    public async Task Join_rejects_invalid_code_format_with_problem_code(string code)
    {
        using var fixture = CreateFactory(); using var client = fixture.Factory.CreateClient(ClientOptions);
        using var request = JsonContent.Create(new { pairingCode = code });
        using var response = await client.PostAsync("/api/sessions/join", request, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(System.Net.HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("invalid_pairing_code_format", json.RootElement.GetProperty("code").GetString());
    }

    [Fact]
    public async Task Invalid_expired_and_already_reserved_codes_return_generic_unavailable()
    {
        using var fixture = CreateFactory(); using var client = fixture.Factory.CreateClient(ClientOptions);
        using var invalidRequest = JsonContent.Create(new { pairingCode = "999999" });
        using var invalid = await client.PostAsync("/api/sessions/join", invalidRequest, TestContext.Current.CancellationToken);
        Assert.Equal(System.Net.HttpStatusCode.NotFound, invalid.StatusCode);
        var created = await Create(client);
        using var joinRequest = JsonContent.Create(new { pairingCode = created.Code });
        using var joined = await client.PostAsync("/api/sessions/join", joinRequest, TestContext.Current.CancellationToken);
        using var duplicateRequest = JsonContent.Create(new { pairingCode = created.Code });
        using var duplicate = await client.PostAsync("/api/sessions/join", duplicateRequest, TestContext.Current.CancellationToken);
        Assert.Equal(System.Net.HttpStatusCode.OK, joined.StatusCode);
        Assert.Equal(System.Net.HttpStatusCode.NotFound, duplicate.StatusCode);

        fixture.Clock.Advance(TimeSpan.FromMinutes(5));
        using var expiredRequest = JsonContent.Create(new { pairingCode = created.Code });
        using var expiredResponse = await client.PostAsync("/api/sessions/join", expiredRequest, TestContext.Current.CancellationToken);
        Assert.Equal(System.Net.HttpStatusCode.NotFound, expiredResponse.StatusCode);
    }

    [Fact]
    public async Task Capacity_exhaustion_returns_503()
    {
        using var fixture = CreateFactory(maximumSessions: 1); using var client = fixture.Factory.CreateClient(ClientOptions);
        using var first = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var second = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        Assert.Equal(System.Net.HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(System.Net.HttpStatusCode.ServiceUnavailable, second.StatusCode);
    }

    private static readonly WebApplicationFactoryClientOptions ClientOptions = new() { BaseAddress = new Uri("https://localhost"), AllowAutoRedirect = false };
    private static ApiFixture CreateFactory(int maximumSessions = 10)
    {
        var clock = new AdjustableTimeProvider(); var codes = new SequentialCodes();
        var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.ConfigureTestServices(services =>
        {
            services.RemoveAll<ISessionManager>();
            services.AddSingleton<ISessionManager>(new InMemorySessionManager(new(TimeSpan.FromMinutes(5), TimeSpan.FromSeconds(60), TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(15), maximumSessions, 3), clock, codes, new CryptographicCredentialService()));
        }));
        return new(factory, clock);
    }

    private static async Task<(string Code, string Credential)> Create(HttpClient client)
    {
        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var json = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        return (json.RootElement.GetProperty("pairingCode").GetString()!, json.RootElement.GetProperty("credential").GetString()!);
    }

    private sealed record ApiFixture(WebApplicationFactory<Program> Factory, AdjustableTimeProvider Clock) : IDisposable
    { public void Dispose() => Factory.Dispose(); }
    private sealed class AdjustableTimeProvider : TimeProvider
    {
        private DateTimeOffset _now = new(2026, 6, 1, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan duration) => _now += duration;
    }
    private sealed class SequentialCodes : IPairingCodeGenerator
    {
        private int _next;
        public string Generate() => Interlocked.Increment(ref _next).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }
}
