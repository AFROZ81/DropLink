using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DropLink.Api.Sessions;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class HttpSecurityTests
{
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false
    };

    [Fact]
    public async Task Creation_limit_returns_problem_details_retry_after_and_does_not_trust_forwarded_headers()
    {
        using var factory = CreateFactory(("SessionCreationPerMinute", "2"));
        using var client = factory.CreateClient(ClientOptions);
        using var first = await Create(client, "198.51.100.1");
        using var second = await Create(client, "203.0.113.2");
        using var limited = await Create(client, "198.51.100.3");

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        Assert.Equal(HttpStatusCode.Created, second.StatusCode);
        await AssertRateLimited(limited);
        AssertSecurityHeaders(limited);
    }

    [Fact]
    public async Task Pairing_limit_applies_to_attempts_and_emits_no_store()
    {
        using var factory = CreateFactory(("PairingAttemptsPerMinute", "2"));
        using var client = factory.CreateClient(ClientOptions);
        using var one = await Join(client, "bad");
        using var two = await Join(client, "bad");
        using var three = await Join(client, "bad");

        Assert.Equal(HttpStatusCode.BadRequest, one.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, two.StatusCode);
        await AssertRateLimited(three);
        Assert.Equal("no-store", three.Headers.CacheControl?.ToString());
    }

    [Fact]
    public async Task Authenticated_limit_is_partitioned_by_verified_participant()
    {
        using var factory = CreateFactory(("AuthenticatedOperationsPerMinute", "1"), ("SessionCreationPerMinute", "100"));
        using var client = factory.CreateClient(ClientOptions);
        var credentials = new List<(Guid Id, string Token)>();
        for (var index = 0; index < 8; index++)
        {
            using var created = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
            using var json = JsonDocument.Parse(await created.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
            credentials.Add((json.RootElement.GetProperty("sessionId").GetGuid(), json.RootElement.GetProperty("credential").GetString()!));
        }
        var pair = FindDistinctBuckets(credentials);

        using var firstParticipant = await Status(client, pair.First);
        using var otherParticipant = await Status(client, pair.Second);
        using var repeated = await Status(client, pair.First);

        Assert.Equal(HttpStatusCode.OK, firstParticipant.StatusCode);
        Assert.Equal(HttpStatusCode.OK, otherParticipant.StatusCode);
        await AssertRateLimited(repeated);
    }

    [Fact]
    public async Task Global_per_ip_protection_limits_invalid_authentication_and_ignores_forwarded_headers()
    {
        using var factory = CreateFactory(("RequestsPerIpPerMinute", "2"));
        using var client = factory.CreateClient(ClientOptions);
        using var first = await InvalidStatus(client, "198.51.100.1");
        using var second = await InvalidStatus(client, "203.0.113.2");
        using var third = await InvalidStatus(client, "198.51.100.3");

        Assert.Equal(HttpStatusCode.Unauthorized, first.StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, second.StatusCode);
        Assert.Equal("no-store", first.Headers.CacheControl?.ToString());
        Assert.DoesNotContain(new string('A', 43), await first.Content.ReadAsStringAsync(TestContext.Current.CancellationToken), StringComparison.Ordinal);
        await AssertRateLimited(third);
    }

    [Fact]
    public async Task Global_limit_rejects_excess_invalid_credentials_before_verifier_work()
    {
        var credentialProbe = new CountingCredentialService();
        var manager = new InMemorySessionManager(SessionOptions.Default, TimeProvider.System, new SingleCodeGenerator(), credentialProbe);
        var created = manager.Create();
        Assert.True(created.Succeeded);
        var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseSetting("DropLink:RateLimiting:RequestsPerIpPerMinute", "2");
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<ISessionManager>();
                services.AddSingleton<ISessionManager>(manager);
            });
        });
        using (factory)
        using (var client = factory.CreateClient(ClientOptions))
        {
            var sessionId = created.Session!.SessionId;
            using var first = await InvalidStatus(client, "198.51.100.1", sessionId);
            using var second = await InvalidStatus(client, "203.0.113.2", sessionId);
            using var third = await InvalidStatus(client, "192.0.2.3", sessionId);

            Assert.Equal(HttpStatusCode.Unauthorized, first.StatusCode);
            Assert.Equal(HttpStatusCode.Unauthorized, second.StatusCode);
            await AssertRateLimited(third);
            Assert.Equal(2, credentialProbe.VerifyCount);
        }
    }

    [Fact]
    public async Task Session_request_body_limit_rejects_known_and_streamed_oversize_payloads()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);
        using var known = await client.PostAsync("/api/sessions/join", new StringContent("{\"pairingCode\":\"" + new string('1', 5000) + "\"}", Encoding.UTF8, "application/json"), TestContext.Current.CancellationToken);
        using var streamedContent = new UnknownLengthContent(Encoding.UTF8.GetBytes("{\"pairingCode\":\"" + new string('1', 5000) + "\"}"));
        using var streamed = await client.PostAsync("/api/sessions/join", streamedContent, TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, known.StatusCode);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, streamed.StatusCode);
        Assert.Equal("request_too_large", (await ReadProblem(known)).GetProperty("code").GetString());
    }

    [Fact]
    public async Task Malformed_json_and_unsupported_content_type_are_client_errors_without_body_echo()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);
        using var malformed = await client.PostAsync("/api/sessions/join", new StringContent("{\"pairingCode\":", Encoding.UTF8, "application/json"), TestContext.Current.CancellationToken);
        using var unsupported = await client.PostAsync("/api/sessions/join", new StringContent("123456", Encoding.UTF8, "text/plain"), TestContext.Current.CancellationToken);
        var malformedBody = await malformed.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.BadRequest, malformed.StatusCode);
        Assert.Equal(HttpStatusCode.UnsupportedMediaType, unsupported.StatusCode);
        Assert.DoesNotContain("pairingCode", malformedBody, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("no-store", malformed.Headers.CacheControl?.ToString());
    }

    [Fact]
    public async Task Security_and_no_store_headers_are_present_for_success_and_failure()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);
        using var success = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        using var failure = await Join(client, "bad");

        Assert.Equal(HttpStatusCode.Created, success.StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, failure.StatusCode);
        Assert.Equal("no-store", success.Headers.CacheControl?.ToString());
        Assert.Equal("no-store", failure.Headers.CacheControl?.ToString());
        AssertSecurityHeaders(success);
        AssertSecurityHeaders(failure);
        Assert.Equal("nosniff", success.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("no-referrer", success.Headers.GetValues("Referrer-Policy").Single());
        Assert.Equal("DENY", success.Headers.GetValues("X-Frame-Options").Single());
    }

    [Fact]
    public async Task Production_host_adds_hsts_on_https_responses()
    {
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder => builder.UseEnvironment("Production"));
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri("https://example.test"),
            AllowAutoRedirect = false
        });

        using var response = await client.GetAsync("/health", TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Contains("max-age=", response.Headers.GetValues("Strict-Transport-Security").Single(), StringComparison.Ordinal);
    }

    [Fact]
    public void API_response_diagnostic_strings_do_not_include_credentials_or_pairing_codes()
    {
        const string credential = "synthetic-credential-do-not-log";
        const string pairingCode = "007031";
        var create = new CreateSessionResponse(Guid.NewGuid(), Guid.NewGuid(), credential, pairingCode, DateTimeOffset.UnixEpoch, "WaitingForPeer");
        var join = new JoinSessionResponse(Guid.NewGuid(), Guid.NewGuid(), credential, "AwaitingApproval", "Pending");

        Assert.DoesNotContain(credential, create.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(pairingCode, create.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(credential, join.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Invalid_rate_limit_configuration_is_rejected()
    {
        var services = new ServiceCollection();
        var configuration = new ConfigurationBuilder().AddInMemoryCollection(new Dictionary<string, string?>
        {
            ["DropLink:RateLimiting:PairingAttemptsPerMinute"] = "0"
        }).Build();
        Assert.Throws<InvalidOperationException>(() => { services.AddDropLinkHttpSecurity(configuration); });
    }

    private static WebApplicationFactory<Program> CreateFactory(params (string Key, string Value)[] values) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            foreach (var (key, value) in values)
                builder.UseSetting($"DropLink:RateLimiting:{key}", value);
        });

    private static Task<HttpResponseMessage> Create(HttpClient client, string forwardedFor)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/sessions");
        request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> Join(HttpClient client, string code) =>
        client.PostAsJsonAsync("/api/sessions/join", new { pairingCode = code }, TestContext.Current.CancellationToken);

    private static async Task<HttpResponseMessage> Status(HttpClient client, (Guid Id, string Token) participant)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, $"/api/sessions/{participant.Id}");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", participant.Token);
        return await client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> InvalidStatus(HttpClient client, string forwardedFor) => InvalidStatus(client, forwardedFor, Guid.NewGuid());

    private static Task<HttpResponseMessage> InvalidStatus(HttpClient client, string forwardedFor, Guid sessionId)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, $"/api/sessions/{sessionId}");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", new string('A', 43));
        request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static async Task AssertRateLimited(HttpResponseMessage response)
    {
        Assert.Equal((HttpStatusCode)429, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.True(response.Headers.RetryAfter is not null);
        var problem = await ReadProblem(response);
        Assert.Equal(429, problem.GetProperty("status").GetInt32());
        Assert.Equal("rate_limit_exceeded", problem.GetProperty("code").GetString());
    }

    private static async Task<JsonElement> ReadProblem(HttpResponseMessage response)
    {
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        return document.RootElement.Clone();
    }

    private static void AssertSecurityHeaders(HttpResponseMessage response)
    {
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("no-referrer", response.Headers.GetValues("Referrer-Policy").Single());
        Assert.Equal("DENY", response.Headers.GetValues("X-Frame-Options").Single());
    }

    private static ((Guid Id, string Token) First, (Guid Id, string Token) Second) FindDistinctBuckets(IReadOnlyList<(Guid Id, string Token)> participants)
    {
        for (var first = 0; first < participants.Count; first++)
        for (var second = first + 1; second < participants.Count; second++)
            if (Bucket(participants[first].Id) != Bucket(participants[second].Id))
                return (participants[first], participants[second]);
        throw new InvalidOperationException("No distinct participant buckets were found.");
    }

    private static int Bucket(Guid participantId) =>
        (int)(BitConverter.ToUInt32(SHA256.HashData(participantId.ToByteArray()), 0) % 4096U);

    private sealed class UnknownLengthContent(byte[] payload) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) => stream.WriteAsync(payload).AsTask();
        protected override bool TryComputeLength(out long length) { length = 0; return false; }
    }

    private sealed class SingleCodeGenerator : IPairingCodeGenerator
    {
        public string Generate() => "000001";
    }

    private sealed class CountingCredentialService : ICredentialService
    {
        private readonly CryptographicCredentialService _inner = new();
        private int _verifyCount;
        public int VerifyCount => Volatile.Read(ref _verifyCount);
        public IssuedCredential Issue(Guid sessionId, Guid participantId, ParticipantRole role) => _inner.Issue(sessionId, participantId, role);
        public bool Verify(string? presented, SessionCredential stored)
        {
            Interlocked.Increment(ref _verifyCount);
            return _inner.Verify(presented, stored);
        }
    }
}
