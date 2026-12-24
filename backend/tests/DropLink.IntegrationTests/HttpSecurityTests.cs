using System.Collections.Concurrent;
using System.Diagnostics;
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
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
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
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot.Path);
        });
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
    public async Task Forwarding_is_disabled_by_default_and_forged_headers_do_not_partition_clients()
    {
        using var factory = CreateFactory(("RequestsPerIpPerMinute", "1"), ("SessionCreationPerMinute", "100"));
        using var client = factory.CreateClient(ClientOptions);

        using var first = await ForwardedCreate(client, "198.51.100.10", "https");
        using var second = await ForwardedCreate(client, "203.0.113.20", "https");

        Assert.Equal(HttpStatusCode.Created, first.StatusCode);
        await AssertRateLimited(second);
    }

    [Fact]
    public async Task Forwarding_disabled_by_default_ignores_a_forged_https_scheme()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot.Path);
            builder.UseSetting("https_port", "443");
        });

        var response = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10", "https", "http");

        Assert.Equal(StatusCodes.Status307TemporaryRedirect, response.StatusCode);
        Assert.Empty(response.Hsts);
    }

    [Fact]
    public async Task Enabled_trusted_forwarding_partitions_by_client_ip_and_uses_forwarded_https_for_hsts()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot.Path);
            builder.UseSetting("DropLink:RateLimiting:RequestsPerIpPerMinute", "1");
            builder.UseSetting("DropLink:RateLimiting:SessionCreationPerMinute", "100");
            builder.UseSetting("DropLink:ReverseProxy:Enabled", "true");
            builder.UseSetting("DropLink:ReverseProxy:KnownProxies:0", "192.0.2.200");
        });

        var first = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10", "https", "http");
        var second = await SendFromProxy(factory, "192.0.2.200", "203.0.113.20", "https");
        var limited = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10", "https");

        Assert.Equal(StatusCodes.Status201Created, first.StatusCode);
        Assert.Contains("max-age=", first.Hsts, StringComparison.Ordinal);
        Assert.Equal(StatusCodes.Status201Created, second.StatusCode);
        Assert.Equal(StatusCodes.Status429TooManyRequests, limited.StatusCode);
    }

    [Fact]
    public async Task Untrusted_forwarding_source_cannot_change_the_client_ip_partition()
    {
        using var factory = CreateFactory(
            ("RequestsPerIpPerMinute", "1"),
            ("SessionCreationPerMinute", "100"),
            ("DropLink:ReverseProxy:Enabled", "true"),
            ("DropLink:ReverseProxy:KnownProxies:0", "192.0.2.200"));

        var first = await SendFromProxy(factory, "192.0.2.201", "198.51.100.10", "https");
        var second = await SendFromProxy(factory, "192.0.2.201", "203.0.113.20", "https");

        Assert.Equal(StatusCodes.Status201Created, first.StatusCode);
        Assert.Equal(StatusCodes.Status429TooManyRequests, second.StatusCode);
    }

    [Fact]
    public async Task Trusted_forwarding_applies_hop_limit_and_rejects_malformed_chain_without_expanding_trust()
    {
        using var factory = CreateFactory(
            ("RequestsPerIpPerMinute", "1"),
            ("SessionCreationPerMinute", "100"),
            ("DropLink:ReverseProxy:Enabled", "true"),
            ("DropLink:ReverseProxy:KnownProxies:0", "192.0.2.200"),
            ("DropLink:ReverseProxy:ForwardLimit", "1"));

        var first = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10, 203.0.113.20", "http,https");
        var sameEffectiveClient = await SendFromProxy(factory, "192.0.2.200", "192.0.2.40, 203.0.113.20", "http,https");
        var malformed = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10,not-an-ip", "http,https");
        var repeatedMalformed = await SendFromProxy(factory, "192.0.2.200", "192.0.2.40,also-not-an-ip", "http,https");

        Assert.Equal(StatusCodes.Status201Created, first.StatusCode);
        Assert.Equal(StatusCodes.Status429TooManyRequests, sameEffectiveClient.StatusCode);
        Assert.Equal(StatusCodes.Status201Created, malformed.StatusCode);
        Assert.Equal(StatusCodes.Status429TooManyRequests, repeatedMalformed.StatusCode);
    }

    [Fact]
    public async Task Trusted_forwarding_requires_symmetric_header_counts()
    {
        using var factory = CreateFactory(
            ("RequestsPerIpPerMinute", "1"),
            ("SessionCreationPerMinute", "100"),
            ("DropLink:ReverseProxy:Enabled", "true"),
            ("DropLink:ReverseProxy:KnownProxies:0", "192.0.2.200"));

        var first = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10", "http,https");
        var second = await SendFromProxy(factory, "192.0.2.200", "203.0.113.20", "http,https");

        Assert.Equal(StatusCodes.Status201Created, first.StatusCode);
        Assert.Equal(StatusCodes.Status429TooManyRequests, second.StatusCode);
    }

    [Fact]
    public async Task Trusted_proxy_network_is_accepted_and_host_filtering_ignores_forwarded_host()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot.Path);
            builder.UseSetting("AllowedHosts", "example.test");
            builder.UseSetting("DropLink:ReverseProxy:Enabled", "true");
            builder.UseSetting("DropLink:ReverseProxy:KnownIPNetworks:0", "192.0.2.0/24");
        });

        var forwardedHost = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10", "https",
            forwardedHost: "attacker.example");
        var rejectedHost = await SendFromProxy(factory, "192.0.2.200", "198.51.100.10", "https",
            requestHost: "attacker.test");

        Assert.Equal(StatusCodes.Status201Created, forwardedHost.StatusCode);
        Assert.Equal(StatusCodes.Status400BadRequest, rejectedHost.StatusCode);
    }

    [Theory]
    [InlineData("DropLink:ReverseProxy:ForwardLimit", "0")]
    [InlineData("DropLink:ReverseProxy:ForwardLimit", "6")]
    [InlineData("DropLink:ReverseProxy:KnownProxies:0", "proxy.example")]
    [InlineData("DropLink:ReverseProxy:KnownIPNetworks:0", "192.0.2.0/33")]
    [InlineData("DropLink:ReverseProxy:KnownIPNetworks:0", "0.0.0.0/0")]
    [InlineData("DropLink:ReverseProxy:KnownIPNetworks:0", "::/0")]
    public void Invalid_enabled_reverse_proxy_configuration_fails_closed(string key, string value)
    {
        using var factory = CreateFactory(("DropLink:ReverseProxy:Enabled", "true"), (key, value));

        var exception = Assert.ThrowsAny<Exception>(() => factory.CreateClient(ClientOptions));

        Assert.True(exception.ToString().Contains("DropLink:ReverseProxy", StringComparison.OrdinalIgnoreCase) ||
            exception.ToString().Contains("Unrestricted /0", StringComparison.Ordinal));
    }

    [Fact]
    public void Enabled_forwarding_without_trusted_proxy_fails_closed()
    {
        using var factory = CreateFactory(("DropLink:ReverseProxy:Enabled", "true"));

        var exception = Assert.ThrowsAny<Exception>(() => factory.CreateClient(ClientOptions));

        Assert.Contains("requires at least one explicit trusted proxy", exception.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Enabled_forwarding_rejects_more_than_the_bounded_trusted_proxy_collection()
    {
        var values = new List<(string Key, string Value)> { ("DropLink:ReverseProxy:Enabled", "true") };
        values.AddRange(Enumerable.Range(0, 17).Select(index =>
            ($"DropLink:ReverseProxy:KnownProxies:{index}", $"192.0.2.{index + 1}")));
        using var factory = CreateFactory(values.ToArray());

        var exception = Assert.ThrowsAny<Exception>(() => factory.CreateClient(ClientOptions));

        Assert.Contains("KnownProxies", exception.ToString(), StringComparison.Ordinal);
        Assert.Contains("between zero and 16", exception.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Blanket_framework_forwarded_headers_environment_switch_is_rejected()
    {
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            builder.UseSetting("FORWARDEDHEADERS_ENABLED", "true"));

        var exception = Assert.ThrowsAny<Exception>(() => factory.CreateClient(ClientOptions));

        Assert.Contains("Blanket forwarded-header configuration is not permitted", exception.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Production_exception_response_is_generic_and_does_not_echo_synthetic_exception_data()
    {
        const string exceptionMarker = "synthetic-exception-message-marker";
        const string innerExceptionMarker = "synthetic-inner-exception-marker";
        const string dataMarker = "synthetic-exception-data-marker";
        const string clientCorrelationMarker = "synthetic-client-correlation-marker";
        using var capture = new CapturingLoggerProvider();
        using var positiveControlCapture = new CapturingLoggerProvider();
        using var diagnostics = new HandledExceptionDiagnosticCapture();
        var positiveControlException = CreateThrownSyntheticException(exceptionMarker, innerExceptionMarker, dataMarker);
        positiveControlCapture.CreateLogger("M1.4.PositiveControl").LogError(
            new EventId(9100, "PositiveControl"), positiveControlException, "Positive control {DataMarker}", dataMarker);
        var positiveText = positiveControlCapture.AllCapturedText;
        Assert.Contains(exceptionMarker, positiveText, StringComparison.Ordinal);
        Assert.Contains(innerExceptionMarker, positiveText, StringComparison.Ordinal);
        Assert.Contains(dataMarker, positiveText, StringComparison.Ordinal);
        Assert.Contains(nameof(ThrowWithSyntheticStackMarker), positiveText, StringComparison.Ordinal);

        var manager = new ThrowingCreateSessionManager(new InMemorySessionManager(SessionOptions.Default, TimeProvider.System,
            new SequentialCodeGenerator(), new CryptographicCredentialService()), exceptionMarker, innerExceptionMarker, dataMarker);
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot.Path);
            builder.ConfigureLogging(logging =>
            {
                logging.ClearProviders();
                logging.AddProvider(capture);
            });
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<ISessionManager>();
                services.AddSingleton<ISessionManager>(manager);
            });
        });
        using var client = factory.CreateClient(ClientOptions);

        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/sessions");
        request.Headers.TryAddWithoutValidation("X-Request-ID", clientCorrelationMarker);
        request.Headers.TryAddWithoutValidation("X-Correlation-ID", clientCorrelationMarker);
        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
        var body = await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.InternalServerError, response.StatusCode);
        Assert.Contains("application/problem+json", response.Content.Headers.ContentType?.MediaType, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("An unexpected error occurred.", body, StringComparison.Ordinal);
        Assert.Contains("The request could not be completed.", body, StringComparison.Ordinal);
        Assert.DoesNotContain(exceptionMarker, body, StringComparison.Ordinal);
        Assert.DoesNotContain("StackTrace", body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain(" at ", body, StringComparison.Ordinal);

        Assert.DoesNotContain(exceptionMarker, capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain(innerExceptionMarker, capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain(dataMarker, capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain(nameof(ThrowWithSyntheticStackMarker), capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain(clientCorrelationMarker, capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain("Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddleware", capture.AllCapturedText, StringComparison.Ordinal);

        var sanitizedEvent = Assert.Single(capture.Entries, entry => entry.Category == "DropLink.Api.ProductionExceptionDiagnostics");
        Assert.Equal("DropLink.Api.ProductionExceptionDiagnostics", sanitizedEvent.Category);
        Assert.Equal(LogLevel.Error, sanitizedEvent.Level);
        Assert.Equal(9101, sanitizedEvent.EventId.Id);
        Assert.Equal("SanitizedUnhandledRequest", sanitizedEvent.EventId.Name);
        Assert.Null(sanitizedEvent.Exception);
        Assert.Equal("System.InvalidOperationException", sanitizedEvent.Properties["ExceptionType"]);
        var requestId = Assert.IsType<string>(sanitizedEvent.Properties["RequestId"]);
        Assert.NotEmpty(requestId);
        Assert.InRange(requestId.Length, 1, 128);
        Assert.All(requestId, character => Assert.True(char.IsAsciiLetterOrDigit(character) || character is ':' or '-' or '_'));
        Assert.Equal($"Unexpected request failure. ExceptionType=System.InvalidOperationException; RequestId={requestId}.", sanitizedEvent.Message);

        Assert.Empty(diagnostics.HandledExceptionEvents);
    }

    [Fact]
    public async Task Development_exception_diagnostics_are_unchanged()
    {
        const string exceptionMarker = "synthetic-development-exception-marker";
        const string innerExceptionMarker = "synthetic-development-inner-marker";
        const string dataMarker = "synthetic-development-data-marker";
        using var capture = new CapturingLoggerProvider();
        var manager = new ThrowingCreateSessionManager(new InMemorySessionManager(SessionOptions.Default, TimeProvider.System,
            new SequentialCodeGenerator(), new CryptographicCredentialService()), exceptionMarker, innerExceptionMarker, dataMarker);
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Development");
            builder.ConfigureLogging(logging =>
            {
                logging.ClearProviders();
                logging.AddProvider(capture);
            });
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<ISessionManager>();
                services.AddSingleton<ISessionManager>(manager);
            });
        });
        using var client = factory.CreateClient(ClientOptions);

        using var response = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        var body = await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.InternalServerError, response.StatusCode);
        Assert.Contains(exceptionMarker, body, StringComparison.Ordinal);
        Assert.Contains(exceptionMarker, capture.AllCapturedText, StringComparison.Ordinal);
        Assert.Contains(innerExceptionMarker, capture.AllCapturedText, StringComparison.Ordinal);
        Assert.Contains(nameof(ThrowWithSyntheticStackMarker), capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain("SanitizedUnhandledRequest", capture.AllCapturedText, StringComparison.Ordinal);
        Assert.DoesNotContain("An unexpected error occurred.", body, StringComparison.Ordinal);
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
                builder.UseSetting(key.StartsWith("DropLink:", StringComparison.Ordinal)
                    ? key
                    : $"DropLink:RateLimiting:{key}", value);
        });

    private static Task<HttpResponseMessage> Create(HttpClient client, string forwardedFor)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/sessions");
        request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private static Task<HttpResponseMessage> ForwardedCreate(HttpClient client, string forwardedFor, string forwardedProto)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/sessions");
        request.Headers.TryAddWithoutValidation("X-Forwarded-For", forwardedFor);
        request.Headers.TryAddWithoutValidation("X-Forwarded-Proto", forwardedProto);
        return client.SendAsync(request, TestContext.Current.CancellationToken);
    }

    private sealed record SimulatedProxyResponse(int StatusCode, string Hsts);

    private static async Task<SimulatedProxyResponse> SendFromProxy(
        WebApplicationFactory<Program> factory, string proxyAddress, string forwardedFor, string forwardedProto,
        string requestScheme = "https", string? forwardedHost = null, string requestHost = "example.test")
    {
        var context = await factory.Server.SendAsync(context =>
        {
            context.Connection.RemoteIpAddress = IPAddress.Parse(proxyAddress);
            context.Request.Method = HttpMethods.Post;
            context.Request.Path = "/api/sessions";
            context.Request.Scheme = requestScheme;
            context.Request.Host = new HostString(requestHost);
            context.Request.Headers["X-Forwarded-For"] = forwardedFor;
            context.Request.Headers["X-Forwarded-Proto"] = forwardedProto;
            if (forwardedHost is not null) context.Request.Headers["X-Forwarded-Host"] = forwardedHost;
            context.Response.Body = new MemoryStream();
        });
        return new SimulatedProxyResponse(context.Response.StatusCode,
            context.Response.Headers.StrictTransportSecurity.ToString());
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

    private sealed class ThrowingCreateSessionManager(ISessionManager inner, string exceptionMarker, string innerExceptionMarker,
        string dataMarker) : ISessionManager
    {
        public SessionOperationResult Create() => ThrowWithSyntheticStackMarker(CreateSyntheticException(exceptionMarker, innerExceptionMarker, dataMarker));
        public SessionOperationResult Join(string? pairingCode) => inner.Join(pairingCode);
        public SessionOperationResult Approve(Guid sessionId, Guid actorId, Guid pendingParticipantId, string? credential, bool approve) =>
            inner.Approve(sessionId, actorId, pendingParticipantId, credential, approve);
        public SessionOperationResult Withdraw(Guid sessionId, Guid participantId, string? credential) => inner.Withdraw(sessionId, participantId, credential);
        public SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential) => inner.Connect(sessionId, participantId, credential);
        public int CleanupExpiredSessions() => inner.CleanupExpiredSessions();
        public IReadOnlyList<SessionCleanupEvent> CleanupExpiredSessionsWithEvents() => inner.CleanupExpiredSessionsWithEvents();
        public SessionOperationResult Validate(Guid sessionId, Guid participantId, string? credential) => inner.Validate(sessionId, participantId, credential);
        public AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential) => inner.Authenticate(sessionId, credential);
        public AuthenticatedParticipant? ResolveTicketParticipant(Guid sessionId, Guid participantId) => inner.ResolveTicketParticipant(sessionId, participantId);
        public SignalingParticipantContext? ResolveSignalingContext(Guid sessionId, Guid participantId) => inner.ResolveSignalingContext(sessionId, participantId);
        public SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential) => inner.ReadStatus(sessionId, participantId, credential);
        public SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false) => inner.Close(sessionId, participantId, credential, failed);
    }

    private sealed class SequentialCodeGenerator : IPairingCodeGenerator
    {
        private int _value;
        public string Generate() => Interlocked.Increment(ref _value).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
    }

    private sealed class TemporaryProductionWebRoot : IDisposable
    {
        public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"droplink-production-test-{Guid.NewGuid():N}");

        public TemporaryProductionWebRoot()
        {
            Directory.CreateDirectory(Path);
            File.WriteAllText(System.IO.Path.Combine(Path, "index.html"), "<main>test shell</main>");
        }

        public void Dispose()
        {
            if (Directory.Exists(Path)) Directory.Delete(Path, recursive: true);
        }
    }

    private static InvalidOperationException CreateSyntheticException(string exceptionMarker, string innerExceptionMarker, string dataMarker)
    {
        var exception = new InvalidOperationException(exceptionMarker, new InvalidOperationException(innerExceptionMarker));
        exception.Data["SyntheticMarker"] = dataMarker;
        return exception;
    }

    private static SessionOperationResult ThrowWithSyntheticStackMarker(Exception exception) => throw exception;

    private static Exception CreateThrownSyntheticException(string exceptionMarker, string innerExceptionMarker, string dataMarker)
    {
        try
        {
            ThrowWithSyntheticStackMarker(CreateSyntheticException(exceptionMarker, innerExceptionMarker, dataMarker));
        }
        catch (Exception exception)
        {
            return exception;
        }
        throw new InvalidOperationException("The synthetic exception was not thrown.");
    }

    private sealed record CapturedLogEntry(string Category, LogLevel Level, EventId EventId, string Message,
        IReadOnlyDictionary<string, object?> Properties, IReadOnlyList<object?> Scopes, Exception? Exception);

    private sealed class CapturingLoggerProvider : ILoggerProvider, ISupportExternalScope
    {
        private readonly ConcurrentQueue<CapturedLogEntry> _entries = new();
        private IExternalScopeProvider _scopes = new LoggerExternalScopeProvider();

        public IReadOnlyList<CapturedLogEntry> Entries => _entries.ToArray();
        public string AllCapturedText => string.Join(Environment.NewLine, _entries.Select(entry =>
            string.Join(" | ", entry.Category, entry.Level, entry.EventId.Id, entry.EventId.Name, entry.Message,
                string.Join(";", entry.Properties.Select(property => $"{property.Key}={property.Value}")),
                string.Join(";", entry.Scopes), entry.Exception?.ToString())));

        public ILogger CreateLogger(string categoryName) => new CapturingLogger(this, categoryName);
        public void SetScopeProvider(IExternalScopeProvider scopeProvider) => _scopes = scopeProvider;
        public void Dispose() { }

        private void Capture<TState>(string category, LogLevel level, EventId eventId, TState state, Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            var properties = state is IEnumerable<KeyValuePair<string, object?>> values
                ? values.ToDictionary(property => property.Key, property => property.Value, StringComparer.Ordinal)
                : new Dictionary<string, object?>(StringComparer.Ordinal);
            var scopes = new List<object?>();
            _scopes.ForEachScope((scope, list) => list.Add(scope), scopes);
            _entries.Enqueue(new(category, level, eventId, formatter(state, exception), properties, scopes, exception));
        }

        private sealed class CapturingLogger(CapturingLoggerProvider owner, string categoryName) : ILogger
        {
            public IDisposable? BeginScope<TState>(TState state) where TState : notnull => owner._scopes.Push(state);
            public bool IsEnabled(LogLevel logLevel) => true;
            public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception,
                Func<TState, Exception?, string> formatter) => owner.Capture(categoryName, logLevel, eventId, state, exception, formatter);
        }
    }

    private sealed class HandledExceptionDiagnosticCapture : IObserver<DiagnosticListener>,
        IObserver<KeyValuePair<string, object?>>, IDisposable
    {
        private readonly ConcurrentBag<IDisposable> _subscriptions = new();
        private readonly ConcurrentQueue<object?> _events = new();
        private readonly IDisposable _allListenersSubscription;

        public HandledExceptionDiagnosticCapture() => _allListenersSubscription = DiagnosticListener.AllListeners.Subscribe(this);
        public IReadOnlyList<object?> HandledExceptionEvents => _events.ToArray();

        public void OnNext(DiagnosticListener listener)
        {
            if (listener.Name == "Microsoft.AspNetCore")
                _subscriptions.Add(listener.Subscribe(this, eventName => eventName == "Microsoft.AspNetCore.Diagnostics.HandledException"));
        }

        public void OnNext(KeyValuePair<string, object?> value)
        {
            if (value.Key == "Microsoft.AspNetCore.Diagnostics.HandledException") _events.Enqueue(value.Value);
        }

        public void OnCompleted() { }
        public void OnError(Exception error) { }

        public void Dispose()
        {
            _allListenersSubscription.Dispose();
            while (_subscriptions.TryTake(out var subscription)) subscription.Dispose();
        }
    }
}
