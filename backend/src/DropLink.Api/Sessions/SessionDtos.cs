using System.Text.Json.Serialization;
using DropLink.Core.Sessions;

namespace DropLink.Api.Sessions;

public sealed class JoinSessionRequest
{
    public string? PairingCode { get; init; }
}

public sealed class PendingParticipantRequest
{
    public Guid PendingParticipantId { get; init; }
}

public sealed record CreateSessionResponse(Guid SessionId, Guid ParticipantId, string Credential, string PairingCode, DateTimeOffset ExpiresAt, string Status)
{
    public override string ToString() => $"{nameof(CreateSessionResponse)} {{ SessionId = {SessionId}, ParticipantId = {ParticipantId}, Status = {Status} }}";
}

public sealed record JoinSessionResponse(Guid SessionId, Guid ParticipantId, string Credential, string Status, string Permission)
{
    public override string ToString() => $"{nameof(JoinSessionResponse)} {{ SessionId = {SessionId}, ParticipantId = {ParticipantId}, Status = {Status}, Permission = {Permission} }}";
}

public sealed record SessionStatusResponse(Guid SessionId, string Status, Guid ParticipantId, string Role, string Permission, DateTimeOffset CreatedAt, long Revision, Guid? PendingParticipantId = null)
{
    public override string ToString() => $"{nameof(SessionStatusResponse)} {{ SessionId = {SessionId}, Status = {Status}, ParticipantId = {ParticipantId}, Role = {Role}, Permission = {Permission} }}";
}

public sealed record ConnectionTicketResponse(string Ticket, DateTimeOffset ExpiresAt)
{
    public override string ToString() => $"{nameof(ConnectionTicketResponse)} {{ ExpiresAt = {ExpiresAt} }}";
}
