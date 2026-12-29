using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using DropLink.Api.Sessions;
using DropLink.Api.RealTime;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SessionStatusApiTests
{
    [Fact]
    public async Task Creator_and_pending_joiner_can_read_only_their_scoped_status()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);
        var creator=await CreateSession(client);var join=await Join(client,creator.Code);
        using var creatorResponse=await Status(client,creator.SessionId,creator.Credential);
        using var creatorJson=JsonDocument.Parse(await creatorResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK,creatorResponse.StatusCode);Assert.Equal(creator.ParticipantId.ToString(),creatorJson.RootElement.GetProperty("participantId").GetString());
        Assert.Equal("Creator",creatorJson.RootElement.GetProperty("role").GetString());Assert.Equal("no-store",creatorResponse.Headers.CacheControl!.ToString());
        Assert.Equal(f.Factory.Services.GetRequiredService<ISessionManager>().ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!.Revision,
            creatorJson.RootElement.GetProperty("revision").GetInt64());
        using var joinResponse=await Status(client,join.SessionId,join.Credential);var body=await joinResponse.Content.ReadAsStringAsync(TestContext.Current.CancellationToken);
        using var joinJson=JsonDocument.Parse(body);Assert.Equal("Pending",joinJson.RootElement.GetProperty("permission").GetString());
        Assert.Equal(join.ParticipantId.ToString(),joinJson.RootElement.GetProperty("participantId").GetString());
        Assert.DoesNotContain("credential",body,StringComparison.OrdinalIgnoreCase);Assert.DoesNotContain("verifier",body,StringComparison.OrdinalIgnoreCase);Assert.DoesNotContain("pairingCode",body,StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Duplicate_connection_confirmation_preserves_revision_and_activity_time()
    {
        using var f = Create();
        using var client = f.Factory.CreateClient(ClientOptions);
        var creator = await CreateSession(client);
        var joiner = await Join(client, creator.Code);
        var manager = f.Factory.Services.GetRequiredService<ISessionManager>();
        Assert.True(manager.Approve(creator.SessionId, creator.ParticipantId, joiner.ParticipantId, creator.Credential, true).Succeeded);
        Assert.True(manager.Connect(creator.SessionId, creator.ParticipantId, creator.Credential).Succeeded);
        Assert.True(manager.Connect(joiner.SessionId, joiner.ParticipantId, joiner.Credential).Succeeded);
        var before = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        f.Clock.Advance(TimeSpan.FromSeconds(10));

        using var duplicate = await Lifecycle(client, creator, "connected", null);
        Assert.Equal(HttpStatusCode.OK, duplicate.StatusCode);
        using var duplicateJson = JsonDocument.Parse(await duplicate.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        var after = manager.ReadStatus(creator.SessionId, creator.ParticipantId, creator.Credential).Session!;
        Assert.Equal(before.Revision, after.Revision);
        Assert.Equal(before.LastActivityAt, after.LastActivityAt);
        Assert.Equal(before.Revision, duplicateJson.RootElement.GetProperty("revision").GetInt64());
    }

    [Fact]
    public async Task Approved_participant_can_read_status()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var creator=await CreateSession(client);var join=await Join(client,creator.Code);
        var manager=f.Factory.Services.GetRequiredService<ISessionManager>();Assert.True(manager.Approve(creator.SessionId,creator.ParticipantId,join.ParticipantId,creator.Credential,true).Succeeded);
        using var response=await Status(client,join.SessionId,join.Credential);using var json=JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(HttpStatusCode.OK,response.StatusCode);Assert.Equal("Approved",json.RootElement.GetProperty("permission").GetString());
    }

    [Fact]
    public async Task Missing_malformed_ambiguous_invalid_noncanonical_and_cross_session_credentials_are_rejected()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var one=await CreateSession(client);var two=await CreateSession(client);
        using var missing=await client.GetAsync($"/api/sessions/{one.SessionId}",TestContext.Current.CancellationToken);AssertBearerChallenge(missing);
        using var malformedRequest=new HttpRequestMessage(HttpMethod.Get,$"/api/sessions/{one.SessionId}");malformedRequest.Headers.TryAddWithoutValidation("Authorization","Bearer  abc");using var malformed=await client.SendAsync(malformedRequest,TestContext.Current.CancellationToken);AssertBearerChallenge(malformed);
        using var duplicateRequest=new HttpRequestMessage(HttpMethod.Get,$"/api/sessions/{one.SessionId}");duplicateRequest.Headers.TryAddWithoutValidation("Authorization",new[]{"Bearer "+one.Credential,"Bearer "+one.Credential});using var duplicate=await client.SendAsync(duplicateRequest,TestContext.Current.CancellationToken);AssertBearerChallenge(duplicate);
        using var invalid=await Status(client,one.SessionId,new string('A',43));AssertBearerChallenge(invalid);
        const string alphabet="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";var idx=alphabet.IndexOf(one.Credential[^1]);var noncanonical=one.Credential[..^1]+alphabet[idx|1];
        using var badCanonical=await Status(client,one.SessionId,noncanonical);AssertBearerChallenge(badCanonical);
        using var cross=await Status(client,two.SessionId,one.Credential);AssertBearerChallenge(cross);
    }

    [Fact]
    public async Task Controller_generated_authentication_failure_sets_bearer_challenge()
    {
        var manager = new InMemorySessionManager(SessionOptions.Default, new TestClock(), new Codes(), new CryptographicCredentialService());
        var controller = new SessionsController(manager, new InMemoryConnectionTicketStore(2000, new TestClock(), manager))
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };

        var action = await controller.GetStatus(Guid.NewGuid());
        var result = Assert.IsType<ObjectResult>(action.Result);
        Assert.Equal(StatusCodes.Status401Unauthorized, result.StatusCode);
        Assert.Equal("Bearer", controller.Response.Headers.WWWAuthenticate.ToString());
        var problem = Assert.IsType<ProblemDetails>(result.Value);
        Assert.Equal("authentication_required", problem.Extensions["code"]);
    }

    [Fact]
    public async Task Revoked_credentials_fail_and_connected_status_survives_former_inactivity_lifetime()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var creator=await CreateSession(client);var join=await Join(client,creator.Code);var manager=f.Factory.Services.GetRequiredService<ISessionManager>();
        Assert.True(manager.Approve(creator.SessionId,creator.ParticipantId,join.ParticipantId,creator.Credential,true).Succeeded);
        Assert.True(manager.Connect(creator.SessionId,creator.ParticipantId,creator.Credential).Succeeded);Assert.True(manager.Connect(join.SessionId,join.ParticipantId,join.Credential).Succeeded);
        f.Clock.Advance(TimeSpan.FromMinutes(14));using var status=await Status(client,creator.SessionId,creator.Credential);Assert.Equal(HttpStatusCode.OK,status.StatusCode);
        f.Clock.Advance(TimeSpan.FromHours(23) + TimeSpan.FromMinutes(45));using var alive=await Status(client,creator.SessionId,creator.Credential);Assert.Equal(HttpStatusCode.OK,alive.StatusCode);
        f.Clock.Advance(TimeSpan.FromMinutes(1));using var expired=await Status(client,creator.SessionId,creator.Credential);Assert.Equal(HttpStatusCode.Unauthorized,expired.StatusCode);
        Assert.True(manager.Close(join.SessionId,join.ParticipantId,join.Credential).Error==SessionError.NotFound);
    }

    [Fact]
    public async Task Revocation_and_session_expiration_are_enforced_by_status_authentication()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var creator=await CreateSession(client);var manager=f.Factory.Services.GetRequiredService<ISessionManager>();
        Assert.True(manager.Close(creator.SessionId,creator.ParticipantId,creator.Credential).Succeeded);
        using var revoked=await Status(client,creator.SessionId,creator.Credential);Assert.Equal(HttpStatusCode.Unauthorized,revoked.StatusCode);
        var next=await CreateSession(client);f.Clock.Advance(TimeSpan.FromMinutes(5));using var expired=await Status(client,next.SessionId,next.Credential);Assert.Equal(HttpStatusCode.Unauthorized,expired.StatusCode);
    }

    private static readonly WebApplicationFactoryClientOptions ClientOptions=new(){BaseAddress=new Uri("https://localhost"),AllowAutoRedirect=false};
    private static Fixture Create()
    {
        var clock=new TestClock();var manager=new InMemorySessionManager(SessionOptions.Default,clock,new Codes(),new CryptographicCredentialService());
        var factory=new WebApplicationFactory<Program>().WithWebHostBuilder(b=>b.ConfigureTestServices(s=>{s.RemoveAll<ISessionManager>();s.AddSingleton<ISessionManager>(manager);}));return new(factory,clock);
    }
    private static async Task<SessionData> CreateSession(HttpClient client)
    {using var response=await client.PostAsync("/api/sessions",null,TestContext.Current.CancellationToken);using var json=JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));var e=json.RootElement;return new(e.GetProperty("sessionId").GetGuid(),e.GetProperty("participantId").GetGuid(),e.GetProperty("credential").GetString()!,e.GetProperty("pairingCode").GetString()!);}
    private static async Task<SessionData> Join(HttpClient client,string code)
    {using var request=JsonContent.Create(new{pairingCode=code});using var response=await client.PostAsync("/api/sessions/join",request,TestContext.Current.CancellationToken);using var json=JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));var e=json.RootElement;return new(e.GetProperty("sessionId").GetGuid(),e.GetProperty("participantId").GetGuid(),e.GetProperty("credential").GetString()!,code);}
    private static Task<HttpResponseMessage> Status(HttpClient client,Guid id,string token)
    {var request=new HttpRequestMessage(HttpMethod.Get,$"/api/sessions/{id}");request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",token);return client.SendAsync(request,TestContext.Current.CancellationToken);}
    private static Task<HttpResponseMessage> Lifecycle(HttpClient client, SessionData actor, string operation, object? body)
    {var request=new HttpRequestMessage(HttpMethod.Post,$"/api/sessions/{actor.SessionId}/{operation}");request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",actor.Credential);if(body is not null)request.Content=JsonContent.Create(body);return client.SendAsync(request,TestContext.Current.CancellationToken);}
    private static void AssertBearerChallenge(HttpResponseMessage response)
    {
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Contains(response.Headers.WwwAuthenticate, value => value.Scheme == "Bearer");
        Assert.Equal("no-store", response.Headers.CacheControl!.ToString());
    }
    private sealed record SessionData(Guid SessionId,Guid ParticipantId,string Credential,string Code);
    private sealed record Fixture(WebApplicationFactory<Program> Factory,TestClock Clock):IDisposable{public void Dispose()=>Factory.Dispose();}
    private sealed class TestClock:TimeProvider{private DateTimeOffset _now=new(2026,7,1,0,0,0,TimeSpan.Zero);public override DateTimeOffset GetUtcNow()=>_now;public void Advance(TimeSpan duration)=>_now+=duration;}
    private sealed class Codes:IPairingCodeGenerator{private int _id;public string Generate()=>Interlocked.Increment(ref _id).ToString("D6",System.Globalization.CultureInfo.InvariantCulture);}
}
