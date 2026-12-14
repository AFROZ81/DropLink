using System.Security.Claims;
using System.Text.Encodings.Web;
using System.Text.Json;
using DropLink.Core.Sessions;
using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace DropLink.Api.Sessions;

public static class SessionAuthenticationDefaults
{
    public const string Scheme = "DropLinkBearer";
    public static readonly object CredentialItemKey = new();
}

public sealed class SessionBearerHandler(
    IOptionsMonitor<AuthenticationSchemeOptions> options,
    ILoggerFactory logger,
    UrlEncoder encoder,
    ISessionManager sessions)
    : AuthenticationHandler<AuthenticationSchemeOptions>(options, logger, encoder)
{
    protected override Task<AuthenticateResult> HandleAuthenticateAsync()
    {
        var headers = Request.Headers.Authorization;
        if (headers.Count != 1) return Task.FromResult(AuthenticateResult.NoResult());
        var value = headers[0];
        if (string.IsNullOrWhiteSpace(value) || value.Contains(',') || value.Contains('\t'))
            return Task.FromResult(AuthenticateResult.Fail("Invalid authentication credentials."));

        var separator = value.IndexOf(' ');
        if (separator <= 0 || separator != value.LastIndexOf(' ') || !value[..separator].Equals("Bearer", StringComparison.OrdinalIgnoreCase))
            return Task.FromResult(AuthenticateResult.Fail("Invalid authentication credentials."));

        var credential = value[(separator + 1)..];
        if (credential.Length != 43 || credential.Any(character => !(char.IsAsciiLetterOrDigit(character) || character is '-' or '_')))
            return Task.FromResult(AuthenticateResult.Fail("Invalid authentication credentials."));
        if (!Guid.TryParse(Context.Request.RouteValues["id"]?.ToString(), out var sessionId))
            return Task.FromResult(AuthenticateResult.Fail("Invalid authentication credentials."));

        var participant = sessions.Authenticate(sessionId, credential);
        if (participant is null) return Task.FromResult(AuthenticateResult.Fail("Invalid authentication credentials."));

        Context.Items[SessionAuthenticationDefaults.CredentialItemKey] = credential;
        var claims = new[]
        {
            new Claim(ClaimTypes.NameIdentifier, participant.ParticipantId.ToString("D")),
            new Claim("session_id", participant.SessionId.ToString("D")),
            new Claim(ClaimTypes.Role, participant.Role.ToString()),
            new Claim("permission", participant.Permission.ToString())
        };
        var identity = new ClaimsIdentity(claims, Scheme.Name);
        return Task.FromResult(AuthenticateResult.Success(new AuthenticationTicket(new ClaimsPrincipal(identity), Scheme.Name)));
    }

    protected override async Task HandleChallengeAsync(AuthenticationProperties properties)
    {
        Response.StatusCode = StatusCodes.Status401Unauthorized;
        Response.ContentType = "application/problem+json";
        Response.Headers.CacheControl = "no-store";
        Response.Headers.WWWAuthenticate = "Bearer";
        var problem = new ProblemDetails
        {
            Status = StatusCodes.Status401Unauthorized,
            Title = "Authentication required",
            Detail = "Valid session credentials are required.",
            Type = "about:blank"
        };
        problem.Extensions["code"] = "authentication_required";
        await JsonSerializer.SerializeAsync(Response.Body, problem, new JsonSerializerOptions(JsonSerializerDefaults.Web), Context.RequestAborted);
    }
}
