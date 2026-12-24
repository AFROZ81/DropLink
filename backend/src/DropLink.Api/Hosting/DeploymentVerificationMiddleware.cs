using System.Text.Json;

namespace DropLink.Api.Hosting;

public sealed class DeploymentVerificationMiddleware(RequestDelegate next)
{
    private static readonly PathString HealthPath = new("/health");
    private static readonly PathString DiagnosticPath = new("/deployment-verification");

    public async Task InvokeAsync(HttpContext context)
    {
        if (IsReadOnlyMethod(context.Request.Method) && context.Request.Path.Equals(HealthPath, StringComparison.OrdinalIgnoreCase))
        {
            await next(context);
            return;
        }

        if (IsReadOnlyMethod(context.Request.Method) &&
            context.Request.Path.Equals(DiagnosticPath, StringComparison.OrdinalIgnoreCase) &&
            !context.Request.QueryString.HasValue)
        {
            await WriteDiagnosticAsync(context);
            return;
        }

        context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
        context.Response.ContentType = "application/problem+json";
        context.Response.Headers.CacheControl = "no-store";
        await JsonSerializer.SerializeAsync(context.Response.Body, new
        {
            type = "about:blank",
            title = "Service temporarily unavailable",
            status = StatusCodes.Status503ServiceUnavailable,
            detail = "The requested service is unavailable.",
            code = "temporarily_unavailable"
        }, new JsonSerializerOptions(JsonSerializerDefaults.Web), context.RequestAborted);
    }

    private static async Task WriteDiagnosticAsync(HttpContext context)
    {
        context.Response.StatusCode = StatusCodes.Status200OK;
        context.Response.ContentType = "application/json";
        context.Response.Headers.CacheControl = "no-store";

        if (HttpMethods.IsHead(context.Request.Method)) return;

        await JsonSerializer.SerializeAsync(context.Response.Body, new
        {
            requestScheme = context.Request.Scheme,
            managedEdgeEnabled = true,
            deploymentVerificationEnabled = true
        }, new JsonSerializerOptions(JsonSerializerDefaults.Web), context.RequestAborted);
    }

    private static bool IsReadOnlyMethod(string method) => HttpMethods.IsGet(method) || HttpMethods.IsHead(method);
}
