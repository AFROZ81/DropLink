using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading.RateLimiting;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Mvc;

namespace DropLink.Api.Sessions;

public sealed record ApiRateLimitOptions(int SessionCreationPerMinute, int PairingAttemptsPerMinute, int AuthenticatedOperationsPerMinute, int RequestsPerIpPerMinute, int GlobalRequestsPerMinute)
{
    // Provisional request defaults; configured caps also keep rate-limiter work bounded.
    public static ApiRateLimitOptions Default { get; } = new(5, 10, 120, 120, 10_000);

    public void Validate()
    {
        // Supported configuration ranges prevent accidental disabling or unbounded throughput.
        if (SessionCreationPerMinute is < 1 or > 1_000 || PairingAttemptsPerMinute is < 1 or > 2_000 ||
            AuthenticatedOperationsPerMinute is < 1 or > 5_000 || RequestsPerIpPerMinute is < 1 or > 5_000 ||
            GlobalRequestsPerMinute is < 1 or > 100_000)
            throw new InvalidOperationException("Rate limits are outside supported bounds.");
    }
}

public static class HttpSecurityRegistration
{
    private const int IpBucketCount = 1_024;
    private const int ParticipantBucketCount = 4_096;
    private const int ProgressRequestsPerParticipantPerMinute = 30;

    public static IServiceCollection AddDropLinkHttpSecurity(this IServiceCollection services, IConfiguration configuration)
    {
        var section = configuration.GetSection("DropLink:RateLimiting");
        var defaults = ApiRateLimitOptions.Default;
        var limits = new ApiRateLimitOptions(
            ReadInt(section, "SessionCreationPerMinute", defaults.SessionCreationPerMinute),
            ReadInt(section, "PairingAttemptsPerMinute", defaults.PairingAttemptsPerMinute),
            ReadInt(section, "AuthenticatedOperationsPerMinute", defaults.AuthenticatedOperationsPerMinute),
            ReadInt(section, "RequestsPerIpPerMinute", defaults.RequestsPerIpPerMinute),
            ReadInt(section, "GlobalRequestsPerMinute", defaults.GlobalRequestsPerMinute));
        limits.Validate();
        services.AddSingleton(limits);
        services.AddSingleton<PartitionedRateLimiter<HttpContext>>(_ => PartitionedRateLimiter.CreateChained(
            // Progress traffic is capped before it can consume shared global/IP capacity.
            // Accepted progress requests still pass through both existing shared limits.
            PartitionedRateLimiter.Create<HttpContext, string>(context => IsTransferProgress(context)
                ? RateLimitPartition.GetFixedWindowLimiter("transfer-progress-global", _ => FixedWindow(Math.Max(1, limits.GlobalRequestsPerMinute / 2)))
                : RateLimitPartition.GetNoLimiter("not-transfer-progress-global")),
            PartitionedRateLimiter.Create<HttpContext, int>(context => IsTransferProgress(context)
                ? RateLimitPartition.GetFixedWindowLimiter(GetIpBucket(context), _ => FixedWindow(Math.Max(1, limits.RequestsPerIpPerMinute / 2)))
                : RateLimitPartition.GetNoLimiter(-1)),
            PartitionedRateLimiter.Create<HttpContext, string>(_ => RateLimitPartition.GetFixedWindowLimiter("global", _ => FixedWindow(limits.GlobalRequestsPerMinute))),
            PartitionedRateLimiter.Create<HttpContext, int>(context => RateLimitPartition.GetFixedWindowLimiter(GetIpBucket(context), _ => FixedWindow(limits.RequestsPerIpPerMinute)))));

        services.AddRateLimiter(options =>
        {
            options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
            options.OnRejected = (context, cancellationToken) => new ValueTask(WriteRateLimitProblemAsync(context.HttpContext, context.Lease, cancellationToken));

            options.AddPolicy("session-create", context => RateLimitPartition.GetFixedWindowLimiter(GetIpBucket(context), _ => FixedWindow(limits.SessionCreationPerMinute)));
            options.AddPolicy("session-pair", context => RateLimitPartition.GetFixedWindowLimiter(GetIpBucket(context), _ => FixedWindow(limits.PairingAttemptsPerMinute)));
            options.AddPolicy("session-participant", context => RateLimitPartition.GetFixedWindowLimiter(GetParticipantBucket(context), _ => FixedWindow(limits.AuthenticatedOperationsPerMinute)));
            options.AddPolicy("transfer-progress-participant", context => RateLimitPartition.GetFixedWindowLimiter(GetParticipantBucket(context), _ => FixedWindow(ProgressRequestsPerParticipantPerMinute)));
        });
        return services;
    }

    internal static async Task WriteRateLimitProblemAsync(HttpContext context, RateLimitLease lease, CancellationToken cancellationToken)
    {
        context.Response.StatusCode = StatusCodes.Status429TooManyRequests;
        context.Response.Headers.CacheControl = "no-store";
        if (lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
            context.Response.Headers.RetryAfter = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds)).ToString(System.Globalization.CultureInfo.InvariantCulture);
        context.Response.ContentType = "application/problem+json";
        var problem = new ProblemDetails
        {
            Status = StatusCodes.Status429TooManyRequests,
            Title = "Too many requests",
            Detail = "Request rate limit exceeded. Retry later.",
            Type = "about:blank"
        };
        problem.Extensions["code"] = "rate_limit_exceeded";
        await JsonSerializer.SerializeAsync(context.Response.Body, problem, new JsonSerializerOptions(JsonSerializerDefaults.Web), cancellationToken);
    }

    private static FixedWindowRateLimiterOptions FixedWindow(int permitLimit) => new()
    {
        PermitLimit = permitLimit,
        Window = TimeSpan.FromMinutes(1),
        QueueLimit = 0,
        AutoReplenishment = true
    };

    private static int GetIpBucket(HttpContext context)
    {
        var address = context.Connection.RemoteIpAddress;
        var bytes = address?.MapToIPv6().GetAddressBytes() ?? IPAddress.None.GetAddressBytes();
        return StableBucket(bytes, IpBucketCount);
    }

    private static int GetParticipantBucket(HttpContext context)
    {
        var value = context.User.FindFirstValue(ClaimTypes.NameIdentifier);
        return Guid.TryParse(value, out var participantId)
            ? StableBucket(participantId.ToByteArray(), ParticipantBucketCount)
            : ParticipantBucketCount;
    }

    private static bool IsTransferProgress(HttpContext context)
    {
        if (!HttpMethods.IsPost(context.Request.Method)) return false;
        var segments = context.Request.Path.Value?.Split('/', StringSplitOptions.RemoveEmptyEntries);
        return segments is { Length: 6 } &&
            segments[0].Equals("api", StringComparison.OrdinalIgnoreCase) &&
            segments[1].Equals("sessions", StringComparison.OrdinalIgnoreCase) &&
            Guid.TryParse(segments[2], out _) &&
            segments[3].Equals("transfers", StringComparison.OrdinalIgnoreCase) &&
            Guid.TryParse(segments[4], out _) &&
            segments[5].Equals("progress", StringComparison.OrdinalIgnoreCase);
    }

    private static int StableBucket(byte[] value, int bucketCount)
    {
        var digest = SHA256.HashData(value);
        return (int)(BitConverter.ToUInt32(digest, 0) % (uint)bucketCount);
    }

    private static int ReadInt(IConfigurationSection section, string key, int fallback) =>
        string.IsNullOrWhiteSpace(section[key]) ? fallback : int.TryParse(section[key], out var value)
            ? value
            : throw new InvalidOperationException($"DropLink:RateLimiting:{key} must be an integer.");
}
