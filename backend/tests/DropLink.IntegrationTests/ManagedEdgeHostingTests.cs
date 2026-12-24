using System.Net;
using System.Text.Json;
using DropLink.Api.Hosting;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class ManagedEdgeHostingTests
{
    [Fact]
    public void Hosting_modes_default_to_existing_secure_behavior()
    {
        var options = ManagedEdgeHostingOptions.FromConfiguration(Configuration(), isProduction: false);

        Assert.False(options.Enabled);
        Assert.False(options.VerificationEnabled);
    }

    [Fact]
    public void Valid_managed_edge_configuration_is_accepted()
    {
        var options = ManagedEdgeHostingOptions.FromConfiguration(ManagedConfiguration(), isProduction: true);

        Assert.True(options.Enabled);
        Assert.False(options.VerificationEnabled);
    }

    [Theory]
    [InlineData("DropLink:Hosting:ManagedEdgeEnabled", "yes")]
    [InlineData("DropLink:DeploymentVerification:Enabled", "enabled")]
    [InlineData("DropLink:ReverseProxy:Enabled", "sometimes")]
    [InlineData("ASPNETCORE_FORWARDEDHEADERS_ENABLED", "maybe")]
    public void Malformed_boolean_configuration_fails_with_sanitized_error(string key, string value)
    {
        var configuration = ManagedConfiguration((key, value));

        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(configuration, isProduction: true));

        Assert.Contains("must be 'true' or 'false'", exception.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(value, exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Managed_edge_is_rejected_outside_production()
    {
        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(ManagedConfiguration(), isProduction: false));

        Assert.Contains("only in Production", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Managed_edge_rejects_explicit_proxy_forwarding()
    {
        var configuration = ManagedConfiguration(("DropLink:ReverseProxy:Enabled", "true"),
            ("DropLink:ReverseProxy:KnownProxies:0", "192.0.2.10"));

        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(configuration, isProduction: true));

        Assert.Contains("cannot be combined", exception.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("ASPNETCORE_FORWARDEDHEADERS_ENABLED")]
    [InlineData("DOTNET_FORWARDEDHEADERS_ENABLED")]
    [InlineData("FORWARDEDHEADERS_ENABLED")]
    public void Blanket_forwarding_is_rejected(string key)
    {
        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(ManagedConfiguration((key, "true")), isProduction: true));

        Assert.Contains("Blanket forwarded-header", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Verification_requires_managed_edge()
    {
        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(Configuration(("DropLink:DeploymentVerification:Enabled", "true")), isProduction: true));

        Assert.Contains("requires managed-edge", exception.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("*")]
    [InlineData("*.example.test")]
    [InlineData("")]
    [InlineData("localhost")]
    [InlineData("127.0.0.1")]
    [InlineData("[::1]")]
    public void Managed_edge_rejects_missing_or_wildcard_allowed_hosts(string hosts)
    {
        var configuration = ManagedConfiguration(("AllowedHosts", hosts));

        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(configuration, isProduction: true));

        Assert.Contains("AllowedHosts", exception.Message, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("http://example.test")]
    [InlineData("https://other.test")]
    [InlineData("https://example.test/path")]
    [InlineData("https://*.example.test")]
    public void Managed_edge_rejects_invalid_or_mismatched_signalr_origins(string origin)
    {
        var configuration = ManagedConfiguration(("DropLink:SignalR:TrustedOrigins:0", origin));

        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(configuration, isProduction: true));

        Assert.Contains("SignalR", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Managed_edge_requires_a_signalr_origin()
    {
        var configuration = Configuration(
            ("DropLink:Hosting:ManagedEdgeEnabled", "true"),
            ("AllowedHosts", "example.test"));

        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(configuration, isProduction: true));

        Assert.Contains("at least one exact HTTPS SignalR", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void Enabled_report_only_csp_must_match_a_trusted_origin()
    {
        var configuration = ManagedConfiguration(
            ("DropLink:SecurityHeaders:CspReportOnly:Enabled", "true"),
            ("DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin", "https://other.test"));

        var exception = Assert.Throws<InvalidOperationException>(() =>
            ManagedEdgeHostingOptions.FromConfiguration(configuration, isProduction: true));

        Assert.Contains("CSP configuration", exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Managed_edge_does_not_redirect_internal_http_and_emits_exact_hsts_and_security_headers()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: false);
        using var client = CreateClient(factory, "http://example.test");

        using var response = await client.GetAsync("/health", TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("max-age=2592000", response.Headers.GetValues("Strict-Transport-Security").Single());
        AssertSecurityHeaders(response);
    }

    [Fact]
    public async Task Verification_gate_permits_health_and_production_static_assets()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true);
        using var client = CreateClient(factory, "http://example.test");

        using var health = await client.GetAsync("/health", TestContext.Current.CancellationToken);
        using var root = await client.GetAsync("/", TestContext.Current.CancellationToken);
        using var asset = await client.GetAsync("/assets/shell.js", TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.Equal(HttpStatusCode.OK, root.StatusCode);
        Assert.Equal("<main>verification shell</main>", await root.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK, asset.StatusCode);
        Assert.Equal("window.shell = true;", await asset.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
    }

    [Theory]
    [InlineData("POST", "/api/sessions")]
    [InlineData("POST", "/api/sessions/join")]
    [InlineData("GET", "/api/sessions/00000000-0000-0000-0000-000000000001")]
    [InlineData("POST", "/api/sessions/00000000-0000-0000-0000-000000000001/connection-ticket")]
    [InlineData("POST", "/api/sessions/00000000-0000-0000-0000-000000000001/approve")]
    [InlineData("POST", "/api/sessions/00000000-0000-0000-0000-000000000001/reject")]
    [InlineData("POST", "/api/sessions/00000000-0000-0000-0000-000000000001/withdraw")]
    [InlineData("POST", "/api/sessions/00000000-0000-0000-0000-000000000001/connected")]
    [InlineData("DELETE", "/api/sessions/00000000-0000-0000-0000-000000000001/close")]
    [InlineData("POST", "/api/sessions/00000000-0000-0000-0000-000000000001/transfers")]
    [InlineData("GET", "/api/sessions/00000000-0000-0000-0000-000000000001/transfers/current")]
    [InlineData("PATCH", "/api/sessions/00000000-0000-0000-0000-000000000001/transfers/00000000-0000-0000-0000-000000000002")]
    [InlineData("OPTIONS", "/api/sessions")]
    [InlineData("GET", "/API/SESSIONS/unknown")]
    [InlineData("GET", "/api/sessions/")]
    [InlineData("GET", "/hubs/session/negotiate")]
    [InlineData("GET", "/HUBS/SESSION/")]
    [InlineData("GET", "/unknown-dynamic-route")]
    [InlineData("POST", "/assets/shell.js")]
    [InlineData("POST", "/deployment-verification")]
    [InlineData("GET", "/deployment-verification/")]
    public async Task Verification_gate_denies_dynamic_routes_and_path_variants(string method, string path)
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true);
        using var client = CreateClient(factory, "http://example.test");
        using var request = new HttpRequestMessage(new HttpMethod(method), path);

        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);

        AssertBlocked(response);
    }

    [Fact]
    public async Task Verification_gate_denies_encoded_dynamic_path_variants()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true);

        foreach (var path in new[] { "/%61pi/sessions", "/api%2Fsessions", "/hubs%2Fsession" })
        {
            var result = await factory.Server.SendAsync(context =>
            {
                context.Request.Method = HttpMethods.Get;
                context.Request.Path = path;
            }, TestContext.Current.CancellationToken);

            Assert.Contains(result.Response.StatusCode,
                new[] { StatusCodes.Status400BadRequest, StatusCodes.Status503ServiceUnavailable });
            if (result.Response.StatusCode == StatusCodes.Status503ServiceUnavailable)
                Assert.Equal("no-store", result.Response.Headers.CacheControl.ToString());
        }
    }

    [Fact]
    public async Task Verification_diagnostic_is_sanitized_no_store_and_reports_internal_http()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true);
        using var client = CreateClient(factory, "http://example.test");

        using var response = await client.GetAsync("/deployment-verification", TestContext.Current.CancellationToken);
        using var document = JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var properties = document.RootElement.EnumerateObject().ToDictionary(property => property.Name, property => property.Value.Clone());

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal(3, properties.Count);
        Assert.Equal("http", properties["requestScheme"].GetString());
        Assert.True(properties["managedEdgeEnabled"].GetBoolean());
        Assert.True(properties["deploymentVerificationEnabled"].GetBoolean());

        using var head = await client.SendAsync(new HttpRequestMessage(HttpMethod.Head, "/deployment-verification"), TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, head.StatusCode);
        Assert.Empty(await head.Content.ReadAsByteArrayAsync(TestContext.Current.CancellationToken));

        using var queried = await client.GetAsync("/deployment-verification?probe=synthetic", TestContext.Current.CancellationToken);
        AssertBlocked(queried);
    }

    [Fact]
    public async Task Verification_gate_blocks_session_creation_and_does_not_consume_hub_ticket()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true, ("DropLink:Sessions:MaximumSessions", "1"));
        using var client = CreateClient(factory, "http://example.test");

        using var blockedCreate = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        AssertBlocked(blockedCreate);

        var sessions = factory.Services.GetRequiredService<ISessionManager>();
        var created = sessions.Create();
        Assert.True(created.Succeeded);
        var tickets = factory.Services.GetRequiredService<IConnectionTicketStore>();
        var issuedParticipant = created.IssuedCredential!;
        var issued = tickets.Issue(new AuthenticatedParticipant(issuedParticipant.SessionId, issuedParticipant.ParticipantId,
            ParticipantRole.Creator, ParticipantPermission.Approved));
        Assert.True(issued.Succeeded);

        var websocketClient = factory.Server.CreateWebSocketClient();
        var websocketUri = new Uri($"ws://example.test/hubs/session?sessionId={created.Session!.SessionId:D}&access_token={issued.Ticket!.Value}");
        var websocketFailure = await Assert.ThrowsAnyAsync<Exception>(async () =>
            await websocketClient.ConnectAsync(websocketUri, TestContext.Current.CancellationToken));
        Assert.Contains("status code: 503", websocketFailure.Message, StringComparison.Ordinal);

        Assert.NotNull(tickets.Consume(created.Session!.SessionId, issued.Ticket!.Value));
    }

    [Fact]
    public async Task Managed_edge_ignores_forged_forwarding_headers_for_scheme_and_ip_partition()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true);
        using var client = CreateClient(factory, "http://example.test");

        using var diagnostic = new HttpRequestMessage(HttpMethod.Get, "/deployment-verification");
        diagnostic.Headers.TryAddWithoutValidation("X-Forwarded-Proto", "https");
        diagnostic.Headers.TryAddWithoutValidation("X-Forwarded-For", "198.51.100.10");
        using var first = await client.SendAsync(diagnostic, TestContext.Current.CancellationToken);
        using var body = JsonDocument.Parse(await first.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal("http", body.RootElement.GetProperty("requestScheme").GetString());

        using var rateLimitWebRoot = new TemporaryProductionWebRoot();
        using var rateLimitFactory = CreateFactory(rateLimitWebRoot, verification: true,
            ("DropLink:RateLimiting:RequestsPerIpPerMinute", "1"));
        using var rateLimitClient = CreateClient(rateLimitFactory, "http://example.test");
        using var health = new HttpRequestMessage(HttpMethod.Get, "/health");
        health.Headers.TryAddWithoutValidation("X-Forwarded-For", "203.0.113.20");
        using var firstHealth = await rateLimitClient.SendAsync(health, TestContext.Current.CancellationToken);
        using var secondHealth = await rateLimitClient.GetAsync("/health", TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.OK, firstHealth.StatusCode);
        Assert.Equal((HttpStatusCode)429, secondHealth.StatusCode);
    }

    [Fact]
    public async Task Managed_edge_keeps_exact_host_filtering()
    {
        using var webRoot = new TemporaryProductionWebRoot();
        using var factory = CreateFactory(webRoot, verification: true);
        using var request = new HttpRequestMessage(HttpMethod.Get, "http://attacker.test/deployment-verification");

        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions { AllowAutoRedirect = false });
        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Diagnostic_is_not_mapped_when_verification_is_disabled()
    {
        using var factory = new WebApplicationFactory<Program>();
        using var client = factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri("https://localhost"),
            AllowAutoRedirect = false
        });

        using var response = await client.GetAsync("/deployment-verification", TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    private static WebApplicationFactory<Program> CreateFactory(
        TemporaryProductionWebRoot webRoot,
        bool verification,
        params (string Key, string Value)[] additionalSettings) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot.Path);
            builder.UseSetting("AllowedHosts", "example.test");
            builder.UseSetting("DropLink:SignalR:TrustedOrigins:0", "https://example.test");
            builder.UseSetting("DropLink:Hosting:ManagedEdgeEnabled", "true");
            builder.UseSetting("DropLink:DeploymentVerification:Enabled", verification.ToString());
            foreach (var (key, value) in additionalSettings) builder.UseSetting(key, value);
        });

    private static HttpClient CreateClient(WebApplicationFactory<Program> factory, string baseAddress) =>
        factory.CreateClient(new WebApplicationFactoryClientOptions
        {
            BaseAddress = new Uri(baseAddress),
            AllowAutoRedirect = false
        });

    private static IConfiguration ManagedConfiguration(params (string Key, string Value)[] additionalSettings)
    {
        var values = new Dictionary<string, string?>
        {
            ["DropLink:Hosting:ManagedEdgeEnabled"] = "true",
            ["AllowedHosts"] = "example.test",
            ["DropLink:SignalR:TrustedOrigins:0"] = "https://example.test"
        };
        foreach (var (key, value) in additionalSettings) values[key] = value;
        return new ConfigurationBuilder().AddInMemoryCollection(values).Build();
    }

    private static IConfiguration Configuration(params (string Key, string Value)[] values)
    {
        var settings = values.ToDictionary(value => value.Key, value => (string?)value.Value, StringComparer.Ordinal);
        return new ConfigurationBuilder().AddInMemoryCollection(settings).Build();
    }

    private static void AssertBlocked(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.ServiceUnavailable, response.StatusCode);
        Assert.Equal("no-store", response.Headers.CacheControl?.ToString());
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
    }

    private static void AssertSecurityHeaders(HttpResponseMessage response)
    {
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("no-referrer", response.Headers.GetValues("Referrer-Policy").Single());
        Assert.Equal("DENY", response.Headers.GetValues("X-Frame-Options").Single());
    }

    private sealed class TemporaryProductionWebRoot : IDisposable
    {
        public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"droplink-edge-test-{Guid.NewGuid():N}");

        public TemporaryProductionWebRoot()
        {
            Directory.CreateDirectory(System.IO.Path.Combine(Path, "assets"));
            File.WriteAllText(System.IO.Path.Combine(Path, "index.html"), "<main>verification shell</main>");
            File.WriteAllText(System.IO.Path.Combine(Path, "assets", "shell.js"), "window.shell = true;");
        }

        public void Dispose()
        {
            if (Directory.Exists(Path)) Directory.Delete(Path, recursive: true);
        }
    }
}
