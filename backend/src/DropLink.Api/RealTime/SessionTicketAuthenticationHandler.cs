using System.Security.Claims;
using System.Text.Json;
using System.Text.Encodings.Web;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Primitives;

namespace DropLink.Api.RealTime;

public sealed class SessionTicketAuthenticationHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    IConnectionTicketStore tickets)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        if (!Request.Path.Equals("/hubs/session", StringComparison.OrdinalIgnoreCase) ||
            !HttpMethods.IsGet(Request.Method) || !Context.WebSockets.IsWebSocketRequest)
            return Task.FromResult(AuthenticateResult.NoResult());

        var query = Request.Query;
        var sessionValues = query["sessionId"];
        var ticket = Context.Items[SessionTicketTransport.TicketItemKey] as string;
        Context.Items.Remove(SessionTicketTransport.TicketItemKey);

        if (Request.Headers.Authorization.Count != 0 || ticket is null || sessionValues.Count != 1 ||
            !Guid.TryParse(sessionValues[0], out var sessionId))
            return InvalidTicket();

        var consumed = tickets.ConsumeForConnection(sessionId, ticket);
        if (consumed is null) return InvalidTicket();
        var participant = consumed.Participant;
        if (consumed.RecoveryCycleId is { } authenticatedCycleId)
            Context.Items[SessionTicketTransport.RecoveryCycleItemKey] = authenticatedCycleId;

        var claims = new[]
        {
            new Claim(ClaimTypes.NameIdentifier, participant.ParticipantId.ToString("D")),
            new Claim("session_id", participant.SessionId.ToString("D")),
            new Claim(ClaimTypes.Role, participant.Role.ToString()),
            new Claim("permission", participant.Permission.ToString())
        };
        if (consumed.RecoveryCycleId is { } recoveryCycleId)
            claims = [.. claims, new Claim("recovery_cycle_id", recoveryCycleId.ToString("D"))];
        var identity = new ClaimsIdentity(claims, Scheme.Name);
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name)));
    }

    protected override async Task HandleChallengeAsync(AuthenticationProperties properties)
    {
        Response.StatusCode = StatusCodes.Status401Unauthorized;
        Response.ContentType = "application/problem+json";
        Response.Headers.CacheControl = "no-store";
        Response.Headers.WWWAuthenticate = "DropLinkSessionTicket";
        var problem = new ProblemDetails
        {
            Status = StatusCodes.Status401Unauthorized,
            Title = "Authentication required",
            Detail = "A valid session connection ticket is required.",
            Type = "about:blank"
        };
        problem.Extensions["code"] = "authentication_required";
        await JsonSerializer.SerializeAsync(Response.Body, problem, new JsonSerializerOptions(JsonSerializerDefaults.Web), Context.RequestAborted);
    }

    private static Task<AuthenticateResult> InvalidTicket() =>
        Task.FromResult(AuthenticateResult.Fail("Invalid session connection ticket."));

}

public static class SessionTicketTransport
{
    public static readonly object TicketItemKey = new();
    public static readonly object RecoveryCycleItemKey = new();

    public static void CaptureAndRedact(HttpContext context)
    {
        var query = context.Request.Query;
        if (!query.ContainsKey("access_token")) return;

        var values = query["access_token"];
        if (context.Request.Path.Equals("/hubs/session", StringComparison.OrdinalIgnoreCase) &&
            context.WebSockets.IsWebSocketRequest && HttpMethods.IsGet(context.Request.Method) && values.Count == 1)
            context.Items[TicketItemKey] = values[0];

        var sanitized = query.Where(entry => !entry.Key.Equals("access_token", StringComparison.OrdinalIgnoreCase))
            .ToDictionary(entry => entry.Key, entry => entry.Value, StringComparer.OrdinalIgnoreCase);
        var sanitizedQuery = new QueryCollection(sanitized);
        context.Request.QueryString = QueryString.Create(sanitizedQuery);
        if (context.Features.Get<IQueryFeature>() is { } queryFeature)
            queryFeature.Query = sanitizedQuery;
        if (context.Features.Get<IHttpRequestFeature>() is { } requestFeature)
            requestFeature.RawTarget = string.Concat(context.Request.PathBase, context.Request.Path, context.Request.QueryString);
    }
}
