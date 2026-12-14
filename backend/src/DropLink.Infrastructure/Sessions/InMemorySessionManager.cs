using DropLink.Core.Sessions;
namespace DropLink.Infrastructure.Sessions;

public sealed class InMemorySessionManager : ISessionManager
{
    private readonly SessionOptions options;
    private readonly TimeProvider time;
    private readonly IPairingCodeGenerator codes;
    private readonly ICredentialService credentials;
    private readonly object _gate = new();
    private readonly Dictionary<Guid, Session> _sessions = [];
    private readonly Dictionary<string, Guid> _codes = new(StringComparer.Ordinal);
    public InMemorySessionManager(SessionOptions options, TimeProvider time, IPairingCodeGenerator codes, ICredentialService credentials) { options.Validate(); this.options = options; this.time = time; this.codes = codes; this.credentials = credentials; }
    public SessionOperationResult Create()
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (_sessions.Count >= options.MaximumSessions) return SessionOperationResult.Fail(SessionError.CapacityReached);
            for (var i = 0; i < options.CodeAttempts; i++)
            {
                var code = codes.Generate(); if (code.Length != 6 || code.Any(c => c < '0' || c > '9')) continue;
                if (_codes.ContainsKey(code)) continue;
                var id = Guid.NewGuid(); var pid = Guid.NewGuid(); var issued = credentials.Issue(id, pid, ParticipantRole.Creator);
                var session = new Session(id, code, now, issued.StoredCredential, options.PairingCodeLifetime); _sessions.Add(id, session); _codes.Add(code, id);
                return new(SessionError.None, session.Snapshot(), new(id, pid, issued.RawCredential, session.Snapshot()), code);
            }
            return SessionOperationResult.Fail(SessionError.CodeUnavailable);
        }
    }
    public SessionOperationResult Join(string? pairingCode)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now);
            if (pairingCode is null || pairingCode.Length != 6 || pairingCode.Any(c => c < '0' || c > '9') || !_codes.TryGetValue(pairingCode, out var id) || !_sessions.TryGetValue(id, out var s)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (now >= s.PairingCodeExpiresAt) { s.Terminate(SessionStatus.Expired, now); _codes.Remove(pairingCode); return SessionOperationResult.Fail(SessionError.NotFound); }
            if (s.Status != SessionStatus.WaitingForPeer) return SessionOperationResult.Fail(SessionError.Conflict);
            var pid = Guid.NewGuid(); var issued = credentials.Issue(id, pid, ParticipantRole.Joiner); s.Reserve(pid, issued.StoredCredential, now, options.ApprovalLifetime);
            return new(SessionError.None, s.Snapshot(), new(id, pid, issued.RawCredential, s.Snapshot()));
        }
    }
    public SessionOperationResult Approve(Guid sessionId, Guid actorId, Guid pendingParticipantId, string? credential, bool approve)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound);
            if (!Authorized(s, actorId, credential, ParticipantRole.Creator, ParticipantPermission.Approved)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            if (s.Status != SessionStatus.AwaitingApproval || s.JoinerId != pendingParticipantId || s.JoinerCredential is null) return SessionOperationResult.Fail(SessionError.InvalidState);
            if (!approve) { s.Withdraw(now); return new(SessionError.None, s.Snapshot()); }
            RemoveCode(s.Id); s.Approve(now, options.ConnectionLifetime); return new(SessionError.None, s.Snapshot());
        }
    }
    public SessionOperationResult Withdraw(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); if (s.Status != SessionStatus.AwaitingApproval || s.JoinerId != participantId || !Authorized(s, participantId, credential, ParticipantRole.Joiner, ParticipantPermission.Pending)) return SessionOperationResult.Fail(SessionError.Unauthorized); s.Withdraw(now); return new(SessionError.None, s.Snapshot()); }
    }
    public SessionOperationResult Connect(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate)
        {
            var now = time.GetUtcNow();
            Sweep(now);
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            var role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner;
            var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : session.JoinerPermission;
            if (permission != ParticipantPermission.Approved || !Authorized(session, participantId, credential, role, permission))
                return SessionOperationResult.Fail(SessionError.Unauthorized);
            if (session.Status != SessionStatus.Connecting) return SessionOperationResult.Fail(SessionError.InvalidState);
            if (!session.ReportConnected(role, now)) return SessionOperationResult.Fail(SessionError.InvalidState);
            return new(SessionError.None, session.Snapshot());
        }
    }
    public SessionOperationResult Validate(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); var role = s.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner; var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : s.JoinerPermission; if (!Authorized(s, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized); return new(SessionError.None, s.Snapshot()); }
    }
    public AuthenticatedParticipant? Authenticate(Guid sessionId, string? credential)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session) || session.Terminal) return null;
            if (session.Creator is { } creator && credentials.Verify(credential, creator))
                return new(session.Id, creator.ParticipantId, ParticipantRole.Creator, ParticipantPermission.Approved);
            if (session.JoinerCredential is { } joiner && credentials.Verify(credential, joiner))
                return new(session.Id, joiner.ParticipantId, ParticipantRole.Joiner, session.JoinerPermission);
            return null;
        }
    }
    public SessionOperationResult ReadStatus(Guid sessionId, Guid participantId, string? credential)
    {
        lock (_gate)
        {
            Sweep(time.GetUtcNow());
            if (!_sessions.TryGetValue(sessionId, out var session)) return SessionOperationResult.Fail(SessionError.NotFound);
            var role = session.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner;
            var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : session.JoinerPermission;
            if (!Authorized(session, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized);
            return new(SessionError.None, session.Snapshot());
        }
    }
    public SessionOperationResult Close(Guid sessionId, Guid participantId, string? credential, bool failed = false)
    {
        lock (_gate) { var now = time.GetUtcNow(); Sweep(now); if (!_sessions.TryGetValue(sessionId, out var s)) return SessionOperationResult.Fail(SessionError.NotFound); var role = s.Creator?.ParticipantId == participantId ? ParticipantRole.Creator : ParticipantRole.Joiner; var permission = role == ParticipantRole.Creator ? ParticipantPermission.Approved : s.JoinerPermission; if (permission != ParticipantPermission.Approved || !Authorized(s, participantId, credential, role, permission)) return SessionOperationResult.Fail(SessionError.Unauthorized); s.Terminate(failed ? SessionStatus.Failed : SessionStatus.Closed, now); RemoveCode(s.Id); Sweep(now); return new(SessionError.None, s.Snapshot()); }
    }
    private bool Authorized(Session s, Guid pid, string? token, ParticipantRole role, ParticipantPermission permission)
    {
        var stored = role == ParticipantRole.Creator ? s.Creator : s.JoinerCredential;
        return stored is not null && stored.SessionId == s.Id && stored.ParticipantId == pid && stored.Role == role && (role == ParticipantRole.Creator || s.JoinerPermission == permission) && !s.Terminal && credentials.Verify(token, stored);
    }
    private void Sweep(DateTimeOffset now)
    {
        foreach (var s in _sessions.Values.ToArray())
        {
            if (s.Terminal) { _sessions.Remove(s.Id); RemoveCode(s.Id); continue; }
            // The original code deadline takes precedence over a pending approval deadline.
            if ((s.Status is SessionStatus.WaitingForPeer or SessionStatus.AwaitingApproval) && now >= s.PairingCodeExpiresAt) { s.Terminate(SessionStatus.Expired, now); RemoveCode(s.Id); continue; }
            if (s.Status == SessionStatus.AwaitingApproval && s.ApprovalDeadline <= now) { s.Withdraw(now); continue; }
            if (s.Status == SessionStatus.Connecting && s.ConnectionDeadline <= now) { s.Terminate(SessionStatus.Failed, now); RemoveCode(s.Id); continue; }
            if (s.Status != SessionStatus.Connecting && now - s.LastActivityAt >= options.InactivityLifetime) { s.Terminate(SessionStatus.Expired, now); RemoveCode(s.Id); }
        }
        foreach (var s in _sessions.Values.Where(s => s.Terminal).ToArray()) _sessions.Remove(s.Id);
    }
    private void RemoveCode(Guid sessionId) { var entry = _codes.FirstOrDefault(p => p.Value == sessionId); if (entry.Key is not null) _codes.Remove(entry.Key); }
    public int CleanupExpiredSessions()
    {
        lock (_gate) { var before = _sessions.Count; Sweep(time.GetUtcNow()); return before - _sessions.Count; }
    }
}
