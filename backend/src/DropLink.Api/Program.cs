using DropLink.Api.Sessions;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Http.Connections;
using Microsoft.Extensions.Logging;
using System.Buffers;
using System.Text.Json;
using System.Threading.RateLimiting;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddDropLinkSessions(builder.Configuration);
builder.Services.AddDropLinkHttpSecurity(builder.Configuration);
builder.Services.AddSingleton(sp => SignalRConnectionOptions.FromConfiguration(
    builder.Configuration, sp.GetRequiredService<DropLink.Core.Sessions.SessionOptions>().MaximumSessions));
builder.Services.AddSingleton<IConnectionTicketStore>(sp => new InMemoryConnectionTicketStore(
    sp.GetRequiredService<SignalRConnectionOptions>().MaximumConnections,
    sp.GetRequiredService<TimeProvider>(),
    sp.GetRequiredService<ISessionManager>()));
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
    app.UseHsts();
}

app.Use(async (context, next) =>
{
    context.Response.Headers["X-Content-Type-Options"] = "nosniff";
    context.Response.Headers["Referrer-Policy"] = "no-referrer";
    context.Response.Headers["X-Frame-Options"] = "DENY";
    if (context.Request.Path.StartsWithSegments("/api"))
    {
        context.Response.Headers.CacheControl = "no-store";
    }

    await next();
});

app.UseWebSockets();
app.Use(async (context, next) =>
{
    SessionTicketTransport.CaptureAndRedact(context);
    await next();
});

app.UseHttpsRedirection();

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

app.Run();

public partial class Program
{
}
