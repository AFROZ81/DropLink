namespace DropLink.Api.RealTime;

public sealed class SignalRConnectionOptions
{
    private readonly HashSet<string> _trustedOrigins;

    private SignalRConnectionOptions(int maximumConnections, IEnumerable<string> trustedOrigins)
    {
        MaximumConnections = maximumConnections;
        _trustedOrigins = new HashSet<string>(trustedOrigins, StringComparer.OrdinalIgnoreCase);
    }

    public int MaximumConnections { get; }

    public static SignalRConnectionOptions FromConfiguration(IConfiguration configuration, int maximumSessions)
    {
        if (maximumSessions <= 0 || maximumSessions > int.MaxValue / 2)
            throw new InvalidOperationException("SignalR connection capacity cannot be derived from the session limit.");

        var origins = configuration.GetSection("DropLink:SignalR:TrustedOrigins").GetChildren()
            .Select(section => section.Value ?? string.Empty).ToArray();
        if (origins.Any(origin => !IsValidOrigin(origin)))
            throw new InvalidOperationException("DropLink:SignalR:TrustedOrigins must contain explicit HTTP or HTTPS origins without paths, wildcards, query strings, or fragments.");

        return new SignalRConnectionOptions(maximumSessions * 2, origins);
    }

    public bool AllowsOrigin(string? origin) =>
        origin is not null && IsValidOrigin(origin) && _trustedOrigins.Contains(origin);

    private static bool IsValidOrigin(string value)
    {
        if (value.Contains('*') || !Uri.TryCreate(value, UriKind.Absolute, out var uri)) return false;
        if ((uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps) ||
            !string.IsNullOrEmpty(uri.UserInfo) || uri.AbsolutePath != "/" ||
            !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) return false;
        return string.Equals(value, uri.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase);
    }
}
