using Microsoft.Extensions.Configuration;

namespace DropLink.Api.Hosting;

public sealed record ManagedEdgeHostingOptions(bool Enabled, bool VerificationEnabled)
{
    private const string ManagedEdgeKey = "DropLink:Hosting:ManagedEdgeEnabled";
    private const string VerificationKey = "DropLink:DeploymentVerification:Enabled";
    private const string ReverseProxyKey = "DropLink:ReverseProxy:Enabled";

    public static ManagedEdgeHostingOptions FromConfiguration(IConfiguration configuration, bool isProduction)
    {
        ArgumentNullException.ThrowIfNull(configuration);

        var enabled = ReadBoolean(configuration, ManagedEdgeKey, defaultValue: false);
        var verificationEnabled = ReadBoolean(configuration, VerificationKey, defaultValue: false);
        var reverseProxyEnabled = ReadBoolean(configuration, ReverseProxyKey, defaultValue: false);

        foreach (var key in new[]
        {
            "ASPNETCORE_FORWARDEDHEADERS_ENABLED",
            "DOTNET_FORWARDEDHEADERS_ENABLED",
            "FORWARDEDHEADERS_ENABLED"
        })
        {
            if (ReadBoolean(configuration, key, defaultValue: false))
                throw new InvalidOperationException("Blanket forwarded-header configuration is not permitted.");
        }

        if (enabled && !isProduction)
            throw new InvalidOperationException("Managed-edge hosting is permitted only in Production.");
        if (enabled && reverseProxyEnabled)
            throw new InvalidOperationException("Managed-edge hosting cannot be combined with explicit reverse-proxy forwarding.");
        if (verificationEnabled && !enabled)
            throw new InvalidOperationException("Deployment verification requires managed-edge hosting.");

        if (enabled)
            ValidateManagedEdgeSecurityConfiguration(configuration);

        return new ManagedEdgeHostingOptions(enabled, verificationEnabled);
    }

    internal static bool ReadBoolean(IConfiguration configuration, string key, bool defaultValue)
    {
        var value = configuration[key];
        if (value is null) return defaultValue;
        if (bool.TryParse(value, out var parsed)) return parsed;
        throw new InvalidOperationException($"Configuration setting '{key}' must be 'true' or 'false'.");
    }

    private static void ValidateManagedEdgeSecurityConfiguration(IConfiguration configuration)
    {
        var allowedHosts = configuration["AllowedHosts"];
        if (string.IsNullOrWhiteSpace(allowedHosts))
            throw new InvalidOperationException("Managed-edge hosting requires exact AllowedHosts entries.");

        var permittedHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in allowedHosts.Split(';', StringSplitOptions.TrimEntries))
        {
            if (!IsExactHostEntry(entry, out var host) || !permittedHosts.Add(host))
                throw new InvalidOperationException("Managed-edge hosting requires unique, exact, non-wildcard AllowedHosts entries.");
        }

        var trustedOriginValues = configuration.GetSection("DropLink:SignalR:TrustedOrigins").GetChildren()
            .Select(section => section.Value ?? string.Empty)
            .ToArray();
        if (trustedOriginValues.Length == 0)
            throw new InvalidOperationException("Managed-edge hosting requires at least one exact HTTPS SignalR trusted origin.");

        var trustedOrigins = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var value in trustedOriginValues)
        {
            if (!TryParseExactHttpsOrigin(value, out var origin) ||
                !permittedHosts.Contains(origin.Host) ||
                !trustedOrigins.Add(origin.GetLeftPart(UriPartial.Authority)))
            {
                throw new InvalidOperationException("Managed-edge hosting requires unique exact HTTPS SignalR origins matching AllowedHosts.");
            }
        }

        if (!ReadBoolean(configuration, "DropLink:SecurityHeaders:CspReportOnly:Enabled", defaultValue: false))
            return;

        var cspOriginValue = configuration["DropLink:SecurityHeaders:CspReportOnly:WebSocketOrigin"];
        if (!TryParseExactHttpsOrigin(cspOriginValue, out var cspOrigin) ||
            !permittedHosts.Contains(cspOrigin.Host) ||
            !trustedOrigins.Contains(cspOrigin.GetLeftPart(UriPartial.Authority)))
        {
            throw new InvalidOperationException("Managed-edge CSP configuration must match an exact HTTPS SignalR trusted origin.");
        }
    }

    private static bool IsExactHostEntry(string entry, out string host)
    {
        host = string.Empty;
        if (string.IsNullOrWhiteSpace(entry) || entry.Contains('*') ||
            !Uri.TryCreate($"https://{entry}", UriKind.Absolute, out var uri) ||
            !string.IsNullOrEmpty(uri.UserInfo) || uri.AbsolutePath != "/" ||
            !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment) ||
            uri.HostNameType != UriHostNameType.Dns ||
            uri.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) ||
            uri.Host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        if (!string.Equals(entry, uri.Authority, StringComparison.OrdinalIgnoreCase))
            return false;

        host = uri.Host;
        return true;
    }

    private static bool TryParseExactHttpsOrigin(string? value, out Uri origin)
    {
        origin = null!;
        if (!Uri.TryCreate(value, UriKind.Absolute, out var parsed) ||
            parsed.Scheme != Uri.UriSchemeHttps ||
            !string.IsNullOrEmpty(parsed.UserInfo) ||
            parsed.AbsolutePath != "/" ||
            !string.IsNullOrEmpty(parsed.Query) ||
            !string.IsNullOrEmpty(parsed.Fragment) ||
            parsed.HostNameType != UriHostNameType.Dns ||
            parsed.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) ||
            parsed.Host.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(value, parsed.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        origin = parsed;
        return true;
    }
}
