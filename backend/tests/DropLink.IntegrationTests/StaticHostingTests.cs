using System.Net;
using System.Text;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class StaticHostingTests
{
    [Fact]
    public async Task Production_can_emit_report_only_csp_and_restrict_unused_browser_capabilities()
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "<main>production-shell</main>");
        webRoot.Write("offline.html", "<main>offline</main>");
        using var factory = CreateProductionFactory(webRoot.Path,
            ("DropLink:SecurityHeaders:CspReportOnly:Enabled", "true"),
            ("DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin", "https://example.test"));
        using var client = factory.CreateClient(ClientOptions);

        using var root = await client.GetAsync("/", TestContext.Current.CancellationToken);
        using var offline = await client.GetAsync("/offline.html", TestContext.Current.CancellationToken);
        using var health = await client.GetAsync("/health", TestContext.Current.CancellationToken);

        foreach (var response in new[] { root, offline, health })
        {
            var policy = Assert.Single(response.Headers.GetValues("Content-Security-Policy-Report-Only"));
            Assert.Contains("default-src 'none'", policy, StringComparison.Ordinal);
            Assert.Contains("script-src 'self'", policy, StringComparison.Ordinal);
            Assert.DoesNotContain("script-src 'self' 'unsafe-inline'", policy, StringComparison.Ordinal);
            Assert.Contains("style-src 'self' 'unsafe-inline'", policy, StringComparison.Ordinal);
            Assert.Contains("connect-src 'self' wss://example.test", policy, StringComparison.Ordinal);
            Assert.DoesNotContain("report-uri", policy, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("webrtc", policy, StringComparison.OrdinalIgnoreCase);
            Assert.False(response.Headers.Contains("Content-Security-Policy"));
            Assert.Equal("camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), display-capture=()",
                response.Headers.GetValues("Permissions-Policy").Single());
        }
    }

    [Theory]
    [InlineData("http://example.test")]
    [InlineData("https://example.test/path")]
    [InlineData("https://user@example.test")]
    [InlineData("https://example.test?query=1")]
    public void Report_only_csp_rejects_non_exact_or_non_https_websocket_origins(string origin)
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "shell");
        using var factory = CreateProductionFactory(webRoot.Path,
            ("DropLink:SecurityHeaders:CspReportOnly:Enabled", "true"),
            ("DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin", origin));

        var exception = Assert.ThrowsAny<Exception>(() => factory.CreateClient(ClientOptions));

        Assert.Contains("WebSocketOrigin must be an exact HTTPS origin", exception.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Production_serves_root_and_known_assets_with_expected_types_headers_and_cache_policy()
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "<main>production-shell</main>");
        webRoot.Write("sw.js", "self.addEventListener('fetch', () => {});");
        webRoot.Write("offline.html", "<main>offline</main>");
        webRoot.Write("manifest.webmanifest", "{\"name\":\"DropLink\"}");
        webRoot.Write("theme-bootstrap.js", "window.theme = 'daylight';");
        webRoot.Write("favicon.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
        webRoot.Write("icons/droplink-192.png", "png-marker");
        webRoot.Write("assets/index-AbCd1234.js", "export default 1;");
        webRoot.Write("assets/index-AbCd1234.css", "body { color: black; }");
        webRoot.Write("assets/readable.js", "export default 2;");
        using var factory = CreateProductionFactory(webRoot.Path);
        using var client = factory.CreateClient(ClientOptions);
        var cancellationToken = TestContext.Current.CancellationToken;

        using var root = await client.GetAsync("/", cancellationToken);
        using var explicitIndex = await client.GetAsync("/index.html", cancellationToken);
        using var worker = await client.GetAsync("/sw.js", cancellationToken);
        using var offline = await client.GetAsync("/offline.html", cancellationToken);
        using var manifest = await client.GetAsync("/manifest.webmanifest", cancellationToken);
        using var bootstrap = await client.GetAsync("/theme-bootstrap.js", cancellationToken);
        using var favicon = await client.GetAsync("/favicon.svg", cancellationToken);
        using var icon = await client.GetAsync("/icons/droplink-192.png", cancellationToken);
        using var js = await client.GetAsync("/assets/index-AbCd1234.js", cancellationToken);
        using var css = await client.GetAsync("/assets/index-AbCd1234.css", cancellationToken);
        using var stable = await client.GetAsync("/assets/readable.js", cancellationToken);

        Assert.Equal(HttpStatusCode.OK, root.StatusCode);
        Assert.Equal("<main>production-shell</main>", await root.Content.ReadAsStringAsync(cancellationToken));
        Assert.Equal(HttpStatusCode.OK, explicitIndex.StatusCode);
        Assert.Equal("no-cache", root.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", explicitIndex.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", worker.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", offline.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", manifest.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", bootstrap.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", icon.Headers.CacheControl?.ToString());
        Assert.Contains("manifest+json", manifest.Content.Headers.ContentType?.MediaType, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("image/svg+xml", favicon.Content.Headers.ContentType?.MediaType);
        Assert.Equal("image/png", icon.Content.Headers.ContentType?.MediaType);
        Assert.Contains("javascript", js.Content.Headers.ContentType?.MediaType, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("text/css", css.Content.Headers.ContentType?.MediaType);
        Assert.Equal("public, max-age=31536000, immutable", js.Headers.CacheControl?.ToString());
        Assert.Equal("public, max-age=31536000, immutable", css.Headers.CacheControl?.ToString());
        Assert.Equal("no-cache", stable.Headers.CacheControl?.ToString());
        foreach (var response in new[] { root, offline }) AssertSecurityHeaders(response, includeHsts: true);
    }

    [Fact]
    public async Task Production_missing_assets_unknown_paths_and_unsupported_methods_do_not_serve_the_shell()
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "<main>production-shell</main>");
        webRoot.Write("folder/nested.txt", "nested");
        webRoot.Write("unknown.private", "secret");
        var outside = Path.Combine(Path.GetTempPath(), $"droplink-outside-{Guid.NewGuid():N}.txt");
        var cancellationToken = TestContext.Current.CancellationToken;
        await File.WriteAllTextAsync(outside, "outside-marker", cancellationToken);
        try
        {
            using var factory = CreateProductionFactory(webRoot.Path);
            using var client = factory.CreateClient(ClientOptions);

            using var missing = await client.GetAsync("/assets/missing.js", cancellationToken);
            using var unknown = await client.GetAsync("/unrecognized/path", cancellationToken);
            using var unsupported = await client.PostAsync("/index.html", new StringContent("request"), cancellationToken);
            using var directory = await client.GetAsync("/folder/", cancellationToken);
            using var unknownType = await client.GetAsync("/unknown.private", cancellationToken);
            using var traversal = await client.GetAsync($"/%2e%2e/{Path.GetFileName(outside)}", cancellationToken);

            Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, unsupported.StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, directory.StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, unknownType.StatusCode);
            Assert.DoesNotContain("outside-marker", await traversal.Content.ReadAsStringAsync(cancellationToken));
            Assert.NotEqual(HttpStatusCode.OK, traversal.StatusCode);
        }
        finally
        {
            File.Delete(outside);
        }
    }

    [Fact]
    public async Task Reserved_backend_namespaces_are_not_shadowed_by_physical_files_and_health_is_preserved()
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "<main>production-shell</main>");
        webRoot.Write("health", "shadow-health");
        webRoot.Write("api/missing.txt", "shadow-api");
        webRoot.Write("hubs/session", "shadow-hub");
        webRoot.Write("apiary/missing.txt", "outside-api-namespace");
        webRoot.Write("healthz.txt", "outside-health-namespace");
        using var factory = CreateProductionFactory(webRoot.Path);
        using var client = factory.CreateClient(ClientOptions);
        var cancellationToken = TestContext.Current.CancellationToken;

        using var health = await client.GetAsync("/health", cancellationToken);
        using var upperHealth = await client.GetAsync("/HEALTH", cancellationToken);
        using var api = await client.GetAsync("/API/missing.txt", cancellationToken);
        using var hub = await client.GetAsync("/Hubs/session", cancellationToken);
        using var apiary = await client.GetAsync("/apiary/missing.txt", cancellationToken);
        using var healthz = await client.GetAsync("/healthz.txt", cancellationToken);

        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.DoesNotContain("shadow-health", await health.Content.ReadAsStringAsync(cancellationToken));
        Assert.Equal(HttpStatusCode.OK, upperHealth.StatusCode);
        Assert.DoesNotContain("shadow-health", await upperHealth.Content.ReadAsStringAsync(cancellationToken));
        Assert.Equal(HttpStatusCode.NotFound, api.StatusCode);
        Assert.DoesNotContain("shadow-api", await api.Content.ReadAsStringAsync(cancellationToken));
        Assert.NotEqual(HttpStatusCode.OK, hub.StatusCode);
        Assert.DoesNotContain("shadow-hub", await hub.Content.ReadAsStringAsync(cancellationToken));
        Assert.Equal(HttpStatusCode.OK, apiary.StatusCode);
        Assert.Equal("outside-api-namespace", await apiary.Content.ReadAsStringAsync(cancellationToken));
        Assert.Equal(HttpStatusCode.OK, healthz.StatusCode);
        Assert.Equal("outside-health-namespace", await healthz.Content.ReadAsStringAsync(cancellationToken));
    }

    [Fact]
    public async Task Static_requests_do_not_consume_the_dynamic_per_ip_request_allowance()
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "shell");
        webRoot.Write("asset.js", "asset");
        using var factory = CreateProductionFactory(webRoot.Path, ("DropLink:RateLimiting:SessionCreationPerMinute", "1"));
        using var client = factory.CreateClient(ClientOptions);
        var cancellationToken = TestContext.Current.CancellationToken;

        using var asset = await client.GetAsync("/asset.js", cancellationToken);
        using var firstDynamic = await client.PostAsync("/api/sessions", content: null, cancellationToken);
        using var secondDynamic = await client.PostAsync("/api/sessions", content: null, cancellationToken);

        Assert.Equal(HttpStatusCode.OK, asset.StatusCode);
        Assert.Equal(HttpStatusCode.Created, firstDynamic.StatusCode);
        Assert.Equal(HttpStatusCode.TooManyRequests, secondDynamic.StatusCode);
    }

    [Fact]
    public void Production_requires_the_frontend_shell_at_startup()
    {
        using var webRoot = new TemporaryWebRoot();
        using var factory = CreateProductionFactory(webRoot.Path);

        var exception = Assert.ThrowsAny<Exception>(() => factory.CreateClient(ClientOptions));

        Assert.Contains("Production frontend web root is missing the required index.html file.", exception.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Development_starts_without_a_web_root_and_does_not_serve_the_production_shell()
    {
        using var webRoot = new TemporaryWebRoot();
        webRoot.Write("index.html", "<main>development-must-not-serve-this</main>");
        using var factory = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Development");
            builder.UseWebRoot(Path.Combine(webRoot.Path, "missing"));
        });
        using var client = factory.CreateClient(ClientOptions);
        var cancellationToken = TestContext.Current.CancellationToken;

        using var response = await client.GetAsync("/", cancellationToken);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
        Assert.DoesNotContain("development-must-not-serve-this", await response.Content.ReadAsStringAsync(cancellationToken));
    }

    private static WebApplicationFactory<Program> CreateProductionFactory(string webRoot, params (string Key, string Value)[] settings) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Production");
            builder.UseWebRoot(webRoot);
            foreach (var (key, value) in settings) builder.UseSetting(key, value);
        });

    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://example.test"),
        AllowAutoRedirect = false
    };

    private static void AssertSecurityHeaders(HttpResponseMessage response, bool includeHsts)
    {
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("no-referrer", response.Headers.GetValues("Referrer-Policy").Single());
        Assert.Equal("DENY", response.Headers.GetValues("X-Frame-Options").Single());
        Assert.False(response.Headers.Contains("Content-Security-Policy"));
        Assert.False(response.Headers.Contains("Content-Security-Policy-Report-Only"));
        Assert.Equal("camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), display-capture=()",
            response.Headers.GetValues("Permissions-Policy").Single());
        if (includeHsts)
            Assert.Contains("max-age=", response.Headers.GetValues("Strict-Transport-Security").Single(), StringComparison.Ordinal);
    }

    private sealed class TemporaryWebRoot : IDisposable
    {
        public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"droplink-webroot-{Guid.NewGuid():N}");

        public TemporaryWebRoot() => Directory.CreateDirectory(Path);

        public void Write(string relativePath, string contents)
        {
            var fullPath = System.IO.Path.GetFullPath(System.IO.Path.Combine(Path, relativePath));
            var rootPrefix = System.IO.Path.GetFullPath(Path) + System.IO.Path.DirectorySeparatorChar;
            if (!fullPath.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Test fixture path escapes its temporary web root.");
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(fullPath)!);
            File.WriteAllText(fullPath, contents, new UTF8Encoding(false));
        }

        public void Dispose()
        {
            if (Directory.Exists(Path)) Directory.Delete(Path, recursive: true);
        }
    }
}
