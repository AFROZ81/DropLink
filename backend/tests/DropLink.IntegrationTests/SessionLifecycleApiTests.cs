using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using DropLink.Core.Sessions;
using DropLink.Infrastructure.Sessions;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;

namespace DropLink.IntegrationTests;

public sealed class SessionLifecycleApiTests
{
    [Fact]
    public async Task Creator_can_approve_current_pending_participant_and_status_exposes_only_that_id()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var pair=await Pair(client);
        using var status=await Send(client,HttpMethod.Get,$"/api/sessions/{pair.Creator.SessionId}",pair.Creator.Credential);using var json=JsonDocument.Parse(await status.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));
        Assert.Equal(pair.Joiner.ParticipantId,json.RootElement.GetProperty("pendingParticipantId").GetGuid());
        using var approval=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/approve",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});
        Assert.Equal(HttpStatusCode.OK,approval.StatusCode);Assert.Equal("no-store",approval.Headers.CacheControl!.ToString());
        using var responseJson=JsonDocument.Parse(await approval.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));Assert.Equal("Connecting",responseJson.RootElement.GetProperty("status").GetString());
        using var removedCode=JsonContent.Create(new{pairingCode=pair.Code});using var unavailable=await client.PostAsync("/api/sessions/join",removedCode,TestContext.Current.CancellationToken);Assert.Equal(HttpStatusCode.NotFound,unavailable.StatusCode);
    }

    [Fact]
    public async Task Reject_withdraw_revoke_credentials_and_allow_rejoining_with_original_code()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var pair=await Pair(client);
        using var reject=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/reject",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.OK,reject.StatusCode);
        using var revoked=await Send(client,HttpMethod.Get,$"/api/sessions/{pair.Joiner.SessionId}",pair.Joiner.Credential);Assert.Equal(HttpStatusCode.Unauthorized,revoked.StatusCode);
        var replacement=await Join(client,pair.Code);Assert.NotEqual(pair.Joiner.ParticipantId,replacement.ParticipantId);
        using var withdraw=await Send(client,HttpMethod.Post,$"/api/sessions/{replacement.SessionId}/withdraw",replacement.Credential);Assert.Equal(HttpStatusCode.NoContent,withdraw.StatusCode);
        using var withdrawn=await Send(client,HttpMethod.Get,$"/api/sessions/{replacement.SessionId}",replacement.Credential);Assert.Equal(HttpStatusCode.Unauthorized,withdrawn.StatusCode);
        Assert.True(f.Clock.GetUtcNow()<pair.Expiry);
        Assert.True(f.Factory.Services.GetRequiredService<ISessionManager>().Join(pair.Code).Succeeded);
    }

    [Fact]
    public async Task Stale_and_non_creator_approval_or_rejection_are_denied()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var pair=await Pair(client);
        using var forbidden=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/approve",pair.Joiner.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.Forbidden,forbidden.StatusCode);
        using var forbiddenReject=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/reject",pair.Joiner.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.Forbidden,forbiddenReject.StatusCode);
        using var reject=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/reject",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.OK,reject.StatusCode);
        var replacement=await Join(client,pair.Code);
        using var stale=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/approve",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.Conflict,stale.StatusCode);
        using var staleReject=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/reject",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.Conflict,staleReject.StatusCode);
        using var stillPending=await Send(client,HttpMethod.Get,$"/api/sessions/{replacement.SessionId}",replacement.Credential);using var json=JsonDocument.Parse(await stillPending.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));Assert.Equal("Pending",json.RootElement.GetProperty("permission").GetString());
    }

    [Fact]
    public async Task Pending_participant_cannot_connect_or_close_and_both_approved_participants_report_connected()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var pair=await Pair(client);
        using var pendingConnect=await Send(client,HttpMethod.Post,$"/api/sessions/{pair.Joiner.SessionId}/connected",pair.Joiner.Credential);Assert.Equal(HttpStatusCode.Forbidden,pendingConnect.StatusCode);
        using var pendingClose=await Send(client,HttpMethod.Post,$"/api/sessions/{pair.Joiner.SessionId}/close",pair.Joiner.Credential);Assert.Equal(HttpStatusCode.Forbidden,pendingClose.StatusCode);
        using var approve=await SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/approve",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});Assert.Equal(HttpStatusCode.OK,approve.StatusCode);
        using var first=await Send(client,HttpMethod.Post,$"/api/sessions/{pair.Joiner.SessionId}/connected",pair.Joiner.Credential);using var firstJson=JsonDocument.Parse(await first.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));Assert.Equal("Connecting",firstJson.RootElement.GetProperty("status").GetString());var firstRevision=firstJson.RootElement.GetProperty("revision").GetInt64();
        using var duplicate=await Send(client,HttpMethod.Post,$"/api/sessions/{pair.Joiner.SessionId}/connected",pair.Joiner.Credential);using var duplicateJson=JsonDocument.Parse(await duplicate.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));Assert.Equal(HttpStatusCode.OK,duplicate.StatusCode);Assert.Equal("Connecting",duplicateJson.RootElement.GetProperty("status").GetString());Assert.Equal(firstRevision,duplicateJson.RootElement.GetProperty("revision").GetInt64());
        using var second=await Send(client,HttpMethod.Post,$"/api/sessions/{pair.Creator.SessionId}/connected",pair.Creator.Credential);using var secondJson=JsonDocument.Parse(await second.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));Assert.Equal("Connected",secondJson.RootElement.GetProperty("status").GetString());
        using var closed=await Send(client,HttpMethod.Post,$"/api/sessions/{pair.Creator.SessionId}/close",pair.Creator.Credential);Assert.Equal(HttpStatusCode.OK,closed.StatusCode);
        using var revoked=await Send(client,HttpMethod.Get,$"/api/sessions/{pair.Creator.SessionId}",pair.Creator.Credential);Assert.Equal(HttpStatusCode.Unauthorized,revoked.StatusCode);
    }

    [Fact]
    public async Task Concurrent_approve_and_reject_have_only_one_successful_transition()
    {
        using var f=Create();using var client=f.Factory.CreateClient(ClientOptions);var pair=await Pair(client);
        var approve=SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/approve",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});
        var reject=SendJson(client,$"/api/sessions/{pair.Creator.SessionId}/reject",pair.Creator.Credential,new{pendingParticipantId=pair.Joiner.ParticipantId});
        using var a=await approve;using var r=await reject;
        Assert.Single(new[]{a.StatusCode,r.StatusCode},status=>status==HttpStatusCode.OK);
        Assert.Contains(new[]{a.StatusCode,r.StatusCode},status=>status==HttpStatusCode.Conflict);
    }

    private static readonly WebApplicationFactoryClientOptions ClientOptions=new(){BaseAddress=new Uri("https://localhost"),AllowAutoRedirect=false};
    private static Fixture Create(){var clock=new TestClock();var manager=new InMemorySessionManager(SessionOptions.Default,clock,new CodeGenerator(),new CryptographicCredentialService());var factory=new WebApplicationFactory<Program>().WithWebHostBuilder(b=>b.ConfigureTestServices(s=>{s.RemoveAll<ISessionManager>();s.AddSingleton<ISessionManager>(manager);}));return new(factory,clock);}
    private static async Task<PairData> Pair(HttpClient client){var creator=await CreateSession(client);var joiner=await Join(client,creator.Code);return new(creator,joiner,creator.Code,creator.Expiry);}
    private static async Task<ParticipantData> CreateSession(HttpClient client){using var response=await client.PostAsync("/api/sessions",null,TestContext.Current.CancellationToken);using var json=JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));var e=json.RootElement;return new(e.GetProperty("sessionId").GetGuid(),e.GetProperty("participantId").GetGuid(),e.GetProperty("credential").GetString()!,e.GetProperty("pairingCode").GetString()!,e.GetProperty("expiresAt").GetDateTimeOffset());}
    private static async Task<ParticipantData> Join(HttpClient client,string code){using var request=JsonContent.Create(new{pairingCode=code});using var response=await client.PostAsync("/api/sessions/join",request,TestContext.Current.CancellationToken);using var json=JsonDocument.Parse(await response.Content.ReadAsStringAsync(TestContext.Current.CancellationToken));var e=json.RootElement;return new(e.GetProperty("sessionId").GetGuid(),e.GetProperty("participantId").GetGuid(),e.GetProperty("credential").GetString()!,code,DateTimeOffset.MinValue);}
    private static Task<HttpResponseMessage> Send(HttpClient client,HttpMethod method,string path,string credential){var request=new HttpRequestMessage(method,path);request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",credential);return client.SendAsync(request,TestContext.Current.CancellationToken);}
    private static Task<HttpResponseMessage> SendJson(HttpClient client,string path,string credential,object body){var request=new HttpRequestMessage(HttpMethod.Post,path){Content=JsonContent.Create(body)};request.Headers.Authorization=new AuthenticationHeaderValue("Bearer",credential);return client.SendAsync(request,TestContext.Current.CancellationToken);}
    private sealed record ParticipantData(Guid SessionId,Guid ParticipantId,string Credential,string Code,DateTimeOffset Expiry);
    private sealed record PairData(ParticipantData Creator,ParticipantData Joiner,string Code,DateTimeOffset Expiry);
    private sealed record Fixture(WebApplicationFactory<Program> Factory,TestClock Clock):IDisposable{public void Dispose()=>Factory.Dispose();}
    private sealed class TestClock:TimeProvider{private DateTimeOffset _now=new(2026,8,1,0,0,0,TimeSpan.Zero);public override DateTimeOffset GetUtcNow()=>_now;}
    private sealed class CodeGenerator:IPairingCodeGenerator{private int _value;public string Generate()=>Interlocked.Increment(ref _value).ToString("D6",System.Globalization.CultureInfo.InvariantCulture);}
}
