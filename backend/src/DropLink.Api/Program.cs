using DropLink.Api.Sessions;
using DropLink.Api.RealTime;
using DropLink.Api.Hosting;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Logging;
using System.Net;
using System.Buffers;
using System.Text.Json;
using System.Threading.RateLimiting;

var builder = WebApplication.CreateBuilder(args);

var hostingOptions = ManagedEdgeHostingOptions.FromConfiguration(builder.Configuration, builder.Environment.IsProduction());
var forwardedHeaders = CreateForwardedHeadersOptions(builder.Configuration, out var forwardingEnabled);
var contentSecurityPolicy = CreateReportOnlyPolicy(builder.Configuration);

builder.Services.AddDropLinkSessions(builder.Configuration);
builder.Services.AddDropLinkHttpSecurity(builder.Configuration);
builder.Services.AddSingleton(sp => SignalRConnectionOptions.FromConfiguration(
    builder.Configuration, sp.GetRequiredService<DropLink.Core.Sessions.SessionOptions>().MaximumSessions));
builder.Services.AddSingleton<IConnectionTicketStore>(sp => new InMemoryConnectionTicketStore(
    sp.GetRequiredService<SignalRConnectionOptions>().MaximumConnections,
    sp.GetRequiredService<TimeProvider>(),
    sp.GetRequiredService<ISessionManager>(),
    sp.GetRequiredService<SessionSynchronization>()));
builder.Services.AddSingleton(sp => new ParticipantConnectionRegistry(
    sp.GetRequiredService<SignalRConnectionOptions>().MaximumConnections));
builder.Services.AddSingleton<SessionSignalingRelay>();
builder.Services.AddSingleton<SessionNotificationPublisher>();

builder.Services.AddControllers();
builder.Services.Configure<Microsoft.AspNetCore.Mvc.ApiBehaviorOptions>(options =>
    options.InvalidModelStateResponseFactory = _ =>
    {
        var problem = new Microsoft.AspNetCore.Mvc.ProblemDetails
        {
            Status = StatusCodes.Status400BadRequest,
            Title = "Invalid request",
            Detail = "The request body is malformed or does not match the expected format.",
            Type = "about:blank"
        };
        problem.Extensions["code"] = "invalid_request";
        return new Microsoft.AspNetCore.Mvc.BadRequestObjectResult(problem);
    });
builder.Services.AddHealthChecks();
builder.Services.AddAuthentication(SessionAuthenticationDefaults.Scheme)
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, SessionBearerHandler>(SessionAuthenticationDefaults.Scheme, _ => { })
    .AddScheme<Microsoft.AspNetCore.Authentication.AuthenticationSchemeOptions, SessionTicketAuthenticationHandler>(SessionHubAuthorization.AuthenticationScheme, _ => { });
builder.Services.AddAuthorization(options => options.AddPolicy(SessionHubAuthorization.Policy, policy =>
    policy.AddAuthenticationSchemes(SessionHubAuthorization.AuthenticationScheme).RequireAuthenticatedUser()));
builder.Logging.AddFilter("Microsoft.AspNetCore.Hosting.Diagnostics", LogLevel.Warning);
builder.Services.AddSignalR(options =>
{
    options.EnableDetailedErrors = false;
    options.MaximumReceiveMessageSize = 32 * 1024;
    options.MaximumParallelInvocationsPerClient = 1;
    options.HandshakeTimeout = TimeSpan.FromSeconds(15);
    options.KeepAliveInterval = TimeSpan.FromSeconds(15);
    options.ClientTimeoutInterval = TimeSpan.FromSeconds(30);
});

var app = builder.Build();

// This must run before any middleware that consumes scheme or client IP. Trust is
// explicitly configured per deployment and remains disabled unless requested.
if (forwardingEnabled)
{
    app.UseForwardedHeaders(forwardedHeaders);
}

if (app.Environment.IsProduction())
{
    var webRoot = app.Environment.WebRootPath;
    if (string.IsNullOrWhiteSpace(webRoot) ||
        !Directory.Exists(webRoot) ||
        !File.Exists(Path.Combine(webRoot, "index.html")))
    {
        throw new InvalidOperationException("Production frontend web root is missing the required index.html file.");
    }
}

if (!app.Environment.IsDevelopment())
{
    const int sanitizedUnhandledRequestEventId = 9101;
    const string sanitizedUnhandledRequestEventName = "SanitizedUnhandledRequest";
    var exceptionLogger = app.Services.GetRequiredService<ILoggerFactory>()
        .CreateLogger("DropLink.Api.ProductionExceptionDiagnostics");

    app.UseExceptionHandler(new ExceptionHandlerOptions
    {
        ExceptionHandler = async context =>
        {
            context.Response.StatusCode = StatusCodes.Status500InternalServerError;
            context.Response.ContentType = "application/problem+json";
            var problem = new Microsoft.AspNetCore.Mvc.ProblemDetails
            {
                Status = StatusCodes.Status500InternalServerError,
                Title = "An unexpected error occurred.",
                Detail = "The request could not be completed.",
                Type = "about:blank"
            };
            problem.Extensions["code"] = "internal_error";
            await JsonSerializer.SerializeAsync(context.Response.Body, problem, new JsonSerializerOptions(JsonSerializerDefaults.Web), context.RequestAborted);
        },
        SuppressDiagnosticsCallback = context =>
        {
            exceptionLogger.LogError(new EventId(sanitizedUnhandledRequestEventId, sanitizedUnhandledRequestEventName),
                "Unexpected request failure. ExceptionType={ExceptionType}; RequestId={RequestId}.",
                context.Exception.GetType().FullName ?? context.Exception.GetType().Name,
                context.HttpContext.TraceIdentifier);
            return true;
        }
    });
    if (hostingOptions.Enabled)
    {
        app.Use(async (context, next) =>
        {
            context.Response.OnStarting(static state =>
            {
                var response = (HttpResponse)state;
                response.Headers.StrictTransportSecurity = "max-age=2592000";
                return Task.CompletedTask;
            }, context.Response);
            await next();
        });
    }
    else
    {
        app.UseHsts();
    }
}

app.Use(async (context, next) =>
{
    context.Response.Headers["X-Content-Type-Options"] = "nosniff";
    context.Response.Headers["Referrer-Policy"] = "no-referrer";
    context.Response.Headers["X-Frame-Options"] = "DENY";
    context.Response.Headers["Permissions-Policy"] =
        "camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), display-capture=()";
    if (contentSecurityPolicy is not null)
    {
        context.Response.Headers["Content-Security-Policy-Report-Only"] = contentSecurityPolicy;
    }
    if (context.Request.Path.StartsWithSegments("/api"))
    {
        context.Response.Headers.CacheControl = "no-store";
    }

    await next();
});

// Verification mode serves only the validated production static shell before its
// default-deny gate. WebSocket tickets are never issued or consumed in this mode.
if (hostingOptions.VerificationEnabled)
    UseProductionStaticFiles(app);

app.UseWebSockets();
app.Use(async (context, next) =>
{
    SessionTicketTransport.CaptureAndRedact(context);
    await next();
});

if (!hostingOptions.Enabled)
    app.UseHttpsRedirection();

if (!hostingOptions.VerificationEnabled)
    UseProductionStaticFiles(app);

var globalRateLimiter = app.Services.GetRequiredService<PartitionedRateLimiter<HttpContext>>();
app.Use(async (context, next) =>
{
    using var lease = await globalRateLimiter.AcquireAsync(context, 1, context.RequestAborted);
    if (!lease.IsAcquired)
    {
        await HttpSecurityRegistration.WriteRateLimitProblemAsync(context, lease, context.RequestAborted);
        return;
    }
    await next();
});

// Place the default-deny gate after the shared rate limiter but before request
// body parsing, authentication, ticket consumption, and SignalR endpoint execution.
if (hostingOptions.VerificationEnabled)
    app.UseMiddleware<DeploymentVerificationMiddleware>();

app.Use(async (context, next) =>
{
    if (context.Request.Path.StartsWithSegments("/api/sessions") && context.Request.ContentLength is > 4096)
    {
        await WriteRequestTooLarge(context);
        return;
    }
    if (context.Request.Path.StartsWithSegments("/api/sessions"))
    {
        const int maximumBodyBytes = 4096;
        var buffer = ArrayPool<byte>.Shared.Rent(maximumBodyBytes + 1);
        var originalBody = context.Request.Body;
        var boundedBody = new MemoryStream(maximumBodyBytes);
        try
        {
            var total = 0;
            while (total <= maximumBodyBytes)
            {
                var read = await context.Request.Body.ReadAsync(buffer.AsMemory(0, maximumBodyBytes + 1 - total), context.RequestAborted);
                if (read == 0) break;
                total += read;
                if (total > maximumBodyBytes)
                {
                    await WriteRequestTooLarge(context);
                    return;
                }
                await boundedBody.WriteAsync(buffer.AsMemory(0, read), context.RequestAborted);
            }

            boundedBody.Position = 0;
            context.Request.Body = boundedBody;
            await next();
        }
        finally
        {
            context.Request.Body = originalBody;
            boundedBody.Dispose();
            ArrayPool<byte>.Shared.Return(buffer, clearArray: true);
        }
        return;
    }

    await next();
});

var signalRConnectionOptions = app.Services.GetRequiredService<SignalRConnectionOptions>();
app.Use(async (context, next) =>
{
    if (context.Request.Path.Equals("/hubs/session", StringComparison.OrdinalIgnoreCase) &&
        context.WebSockets.IsWebSocketRequest &&
        !signalRConnectionOptions.AllowsOrigin(context.Request.Headers.Origin.ToString()))
    {
        context.Response.StatusCode = StatusCodes.Status403Forbidden;
        return;
    }

    await next();
});

app.UseRouting();
app.UseAuthentication();
app.UseRateLimiter();
app.UseAuthorization();

app.MapControllers();
app.MapHub<SessionHub>("/hubs/session", options => options.Transports = HttpTransportType.WebSockets);
app.MapHealthChecks("/health");

static async Task WriteRequestTooLarge(HttpContext context)
{
    context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
    context.Response.ContentType = "application/problem+json";
    var problem = new Microsoft.AspNetCore.Mvc.ProblemDetails
    {
        Status = StatusCodes.Status413PayloadTooLarge,
        Title = "Request body too large",
        Detail = "The request body exceeds the permitted size.",
        Type = "about:blank"
    };
    problem.Extensions["code"] = "request_too_large";
    await JsonSerializer.SerializeAsync(context.Response.Body, problem, new JsonSerializerOptions(JsonSerializerDefaults.Web), context.RequestAborted);
}

static bool IsReservedBackendPath(PathString path) =>
    path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase) ||
    path.StartsWithSegments("/hubs", StringComparison.OrdinalIgnoreCase) ||
    path.StartsWithSegments("/health", StringComparison.OrdinalIgnoreCase) ||
    path.StartsWithSegments("/deployment-verification", StringComparison.OrdinalIgnoreCase);

static void UseProductionStaticFiles(WebApplication app)
{
    if (!app.Environment.IsProduction()) return;

    app.UseWhen(context => !IsReservedBackendPath(context.Request.Path), staticFiles =>
    {
        staticFiles.UseWhen(
            context => context.Request.Path == "/" &&
                (HttpMethods.IsGet(context.Request.Method) || HttpMethods.IsHead(context.Request.Method)),
            rootNavigation =>
            {
                var defaults = new DefaultFilesOptions();
                defaults.DefaultFileNames.Clear();
                defaults.DefaultFileNames.Add("index.html");
                rootNavigation.UseDefaultFiles(defaults);
            });

        var contentTypeProvider = new FileExtensionContentTypeProvider();
        contentTypeProvider.Mappings[".webmanifest"] = "application/manifest+json";

        staticFiles.UseStaticFiles(new StaticFileOptions
        {
            ContentTypeProvider = contentTypeProvider,
            OnPrepareResponse = context => ApplyStaticCachePolicy(context.Context)
        });
    });
}

static ForwardedHeadersOptions CreateForwardedHeadersOptions(IConfiguration configuration, out bool enabled)
{
    const int maximumConfiguredEntriesPerKind = 16;
    const int maximumForwardLimit = 5;
    var section = configuration.GetSection("DropLink:ReverseProxy");
    enabled = ManagedEdgeHostingOptions.ReadBoolean(configuration, "DropLink:ReverseProxy:Enabled", defaultValue: false);
    var options = new ForwardedHeadersOptions
    {
        ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto,
        ForwardLimit = section.GetValue("ForwardLimit", 1),
        RequireHeaderSymmetry = true
    };

    if (!enabled)
    {
        return options;
    }

    // Remove framework loopback defaults: enabled forwarding trusts only the
    // explicit addresses and networks configured for this deployment.
    options.KnownProxies.Clear();
    options.KnownIPNetworks.Clear();
    if (options.ForwardLimit is < 1 or > maximumForwardLimit)
    {
        throw new InvalidOperationException($"DropLink:ReverseProxy:ForwardLimit must be between 1 and {maximumForwardLimit}.");
    }

    var proxyValues = ReadBoundedValues(section.GetSection("KnownProxies"), maximumConfiguredEntriesPerKind,
        "DropLink:ReverseProxy:KnownProxies");
    var networkValues = ReadBoundedValues(section.GetSection("KnownIPNetworks"), maximumConfiguredEntriesPerKind,
        "DropLink:ReverseProxy:KnownIPNetworks");
    if (proxyValues.Count == 0 && networkValues.Count == 0)
    {
        throw new InvalidOperationException("Enabled reverse-proxy forwarding requires at least one explicit trusted proxy address or network.");
    }

    foreach (var value in proxyValues)
    {
        if (!IPAddress.TryParse(value, out var address))
        {
            throw new InvalidOperationException("DropLink:ReverseProxy:KnownProxies contains an invalid IP address.");
        }
        if (options.KnownProxies.Contains(address))
        {
            throw new InvalidOperationException("DropLink:ReverseProxy:KnownProxies contains a duplicate address.");
        }
        options.KnownProxies.Add(address);
    }

    foreach (var value in networkValues)
    {
        if (!System.Net.IPNetwork.TryParse(value, out var network))
        {
            throw new InvalidOperationException("DropLink:ReverseProxy:KnownIPNetworks contains an invalid CIDR network.");
        }
        if (network.PrefixLength == 0)
        {
            throw new InvalidOperationException("Unrestricted /0 reverse-proxy networks are not permitted.");
        }
        if (options.KnownIPNetworks.Contains(network))
        {
            throw new InvalidOperationException("DropLink:ReverseProxy:KnownIPNetworks contains a duplicate network.");
        }
        options.KnownIPNetworks.Add(network);
    }

    return options;
}

static List<string> ReadBoundedValues(IConfigurationSection section, int maximumCount, string settingName)
{
    var values = section.GetChildren().Select(child => child.Value?.Trim() ?? string.Empty).ToList();
    if (values.Count == 0 && section.Value is { } scalarValue)
    {
        values.Add(scalarValue.Trim());
    }
    if (values.Count > maximumCount || values.Any(string.IsNullOrWhiteSpace))
    {
        throw new InvalidOperationException($"{settingName} must contain between zero and {maximumCount} non-empty entries.");
    }
    if (values.Distinct(StringComparer.OrdinalIgnoreCase).Count() != values.Count)
    {
        throw new InvalidOperationException($"{settingName} must not contain duplicates.");
    }
    return values;
}

static string? CreateReportOnlyPolicy(IConfiguration configuration)
{
    var section = configuration.GetSection("DropLink:SecurityHeaders:CspReportOnly");
    if (!ManagedEdgeHostingOptions.ReadBoolean(configuration, "DropLink:SecurityHeaders:CspReportOnly:Enabled", defaultValue: false))
    {
        return null;
    }

    var configuredOrigin = section["WebSocketOrigin"];
    if (!Uri.TryCreate(configuredOrigin, UriKind.Absolute, out var origin) ||
        origin.Scheme != Uri.UriSchemeHttps ||
        !string.IsNullOrEmpty(origin.UserInfo) ||
        origin.AbsolutePath != "/" ||
        !string.IsNullOrEmpty(origin.Query) ||
        !string.IsNullOrEmpty(origin.Fragment) ||
        origin.HostNameType == UriHostNameType.Unknown)
    {
        throw new InvalidOperationException("DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin must be an exact HTTPS origin without credentials, path, query, or fragment.");
    }

    var websocketOrigin = $"wss://{origin.Authority}";
    return "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; " +
        "script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; " +
        $"connect-src 'self' {websocketOrigin}; worker-src 'self'; manifest-src 'self'";
}

static void ApplyStaticCachePolicy(HttpContext context)
{
    var path = context.Request.Path.Value ?? string.Empty;
    var isFingerprintAsset = System.Text.RegularExpressions.Regex.IsMatch(
        path,
        "^/assets/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\\.(?:js|css)$",
        System.Text.RegularExpressions.RegexOptions.CultureInvariant);

    context.Response.Headers.CacheControl = isFingerprintAsset
        ? "public, max-age=31536000, immutable"
        : "no-cache";
}

app.Run();

public partial class Program
{
}
