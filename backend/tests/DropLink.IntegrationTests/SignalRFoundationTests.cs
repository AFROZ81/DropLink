using System.Net;
using System.Reflection;
using System.Security.Claims;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Hosting;
using DropLink.Api.RealTime;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SignalRFoundationTests
{
    private static readonly WebApplicationFactoryClientOptions ClientOptions = new()
    {
        BaseAddress = new Uri("https://localhost"),
        AllowAutoRedirect = false
    };

    [Fact]
    public async Task SignalR_services_options_and_hub_endpoint_are_registered()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);
        using var response = await Negotiate(client);

        var options = factory.Services.GetRequiredService<IOptions<HubOptions>>().Value;
        Assert.NotNull(factory.Services.GetRequiredService<IHubContext<SessionHub>>());
        Assert.False(options.EnableDetailedErrors);
        Assert.Equal(32 * 1024, options.MaximumReceiveMessageSize);
        Assert.Equal(1, options.MaximumParallelInvocationsPerClient);
        Assert.Equal(TimeSpan.FromSeconds(15), options.HandshakeTimeout);
        Assert.Equal(TimeSpan.FromSeconds(15), options.KeepAliveInterval);
        Assert.Equal(TimeSpan.FromSeconds(30), options.ClientTimeoutInterval);

        Assert.Contains(factory.Services.GetServices<EndpointDataSource>()
            .SelectMany(source => source.Endpoints)
            .OfType<RouteEndpoint>(), endpoint => endpoint.RoutePattern.RawText == "/hubs/session/negotiate");
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.All(typeof(SessionHub).GetMethods(BindingFlags.Public | BindingFlags.Instance | BindingFlags.DeclaredOnly),
            method => Assert.Contains(method.Name, new[]
            {
                nameof(SessionHub.OnConnectedAsync), nameof(SessionHub.OnDisconnectedAsync),
                nameof(SessionHub.SendOffer), nameof(SessionHub.SendAnswer), nameof(SessionHub.SendIceCandidate),
                nameof(SessionHub.ConfirmRecoveryConnection), nameof(SessionHub.AnnounceReplacementPeerReady)
            }));

        var authorization = factory.Services.GetRequiredService<IAuthorizationService>();
        var anonymous = await authorization.AuthorizeAsync(new ClaimsPrincipal(), resource: null, SessionHubAuthorization.Policy);
        Assert.False(anonymous.Succeeded);
        var policy = await factory.Services.GetRequiredService<IAuthorizationPolicyProvider>()
            .GetPolicyAsync(SessionHubAuthorization.Policy);
        Assert.NotNull(policy);
        Assert.Equal([SessionHubAuthorization.AuthenticationScheme], policy.AuthenticationSchemes);
    }

    [Fact]
    public async Task Anonymous_negotiation_is_denied_and_hub_traffic_is_not_subject_to_rest_body_limit()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);
        using var request = new HttpRequestMessage(HttpMethod.Post, "/hubs/session/negotiate?negotiateVersion=1")
        {
            Content = new StringContent(new string('x', 4097))
        };

        using var response = await client.SendAsync(request, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.NotEqual(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        Assert.Contains(response.Headers.WwwAuthenticate, header => header.Scheme == SessionHubAuthorization.AuthenticationScheme);
    }

    [Fact]
    public async Task Negotiation_is_bounded_by_pre_authentication_ip_rate_limit()
    {
        using var factory = CreateFactory(requestsPerIp: 1);
        using var client = factory.CreateClient(ClientOptions);

        using var first = await Negotiate(client);
        using var second = await Negotiate(client);
        Assert.Equal(HttpStatusCode.Unauthorized, first.StatusCode);
        Assert.Equal((HttpStatusCode)429, second.StatusCode);
    }

    [Fact]
    public async Task Existing_rest_and_health_endpoints_remain_available()
    {
        using var factory = CreateFactory();
        using var client = factory.CreateClient(ClientOptions);

        using var health = await client.GetAsync("/health", TestContext.Current.CancellationToken);
        using var createSession = await client.PostAsync("/api/sessions", null, TestContext.Current.CancellationToken);
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.Equal(HttpStatusCode.Created, createSession.StatusCode);
    }

    [Fact]
    public void Strict_json_converters_are_scoped_to_signaling_request_fields()
    {
        AssertConverter<SdpOfferRequest>(nameof(SdpOfferRequest.SessionId), typeof(StrictSignalRGuidJsonConverter));
        AssertConverter<SdpOfferRequest>(nameof(SdpOfferRequest.NegotiationEpoch), typeof(StrictSignalRStringJsonConverter));
        AssertConverter<SdpOfferRequest>(nameof(SdpOfferRequest.Sdp), typeof(StrictSignalRStringJsonConverter));
        AssertConverter<SdpAnswerRequest>(nameof(SdpAnswerRequest.NegotiationId), typeof(StrictSignalRGuidJsonConverter));
        AssertConverter<SdpAnswerRequest>(nameof(SdpAnswerRequest.NegotiationEpoch), typeof(StrictSignalRStringJsonConverter));
        AssertConverter<IceCandidateRequest>(nameof(IceCandidateRequest.Candidate), typeof(StrictSignalRStringJsonConverter));
        AssertConverter<IceCandidateRequest>(nameof(IceCandidateRequest.NegotiationEpoch), typeof(StrictSignalRStringJsonConverter));
        AssertConverter<IceCandidateRequest>(nameof(IceCandidateRequest.SdpMLineIndex), typeof(StrictSignalRNullableInt32JsonConverter));
    }

    private static void AssertConverter<T>(string propertyName, Type expectedType)
    {
        var property = typeof(T).GetProperty(propertyName);
        Assert.NotNull(property);
        Assert.Equal(expectedType, property.GetCustomAttributes(typeof(JsonConverterAttribute), inherit: true)
            .Cast<JsonConverterAttribute>().Single().ConverterType);
    }

    private static Task<HttpResponseMessage> Negotiate(HttpClient client) =>
        client.PostAsync("/hubs/session/negotiate?negotiateVersion=1", null, TestContext.Current.CancellationToken);

    private static WebApplicationFactory<Program> CreateFactory(int? requestsPerIp = null) =>
        new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.ConfigureLogging(logging => logging.ClearProviders());
            if (requestsPerIp is { } limit)
                builder.UseSetting("DropLink:RateLimiting:RequestsPerIpPerMinute", limit.ToString(System.Globalization.CultureInfo.InvariantCulture));
        });
}
