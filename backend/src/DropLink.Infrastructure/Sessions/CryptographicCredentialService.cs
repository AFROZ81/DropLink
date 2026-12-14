using System.Security.Cryptography;
using DropLink.Core.Sessions;

namespace DropLink.Infrastructure.Sessions;

public sealed class CryptographicCredentialService : ICredentialService
{
    public IssuedCredential Issue(Guid sessionId, Guid participantId, ParticipantRole role)
    {
        var secret = RandomNumberGenerator.GetBytes(32);
        try
        {
            var token = Convert.ToBase64String(secret).TrimEnd('=').Replace('+', '-').Replace('/', '_');
            var verifier = Convert.ToHexString(SHA256.HashData(secret));
            return new IssuedCredential(token, new SessionCredential(sessionId, participantId, role, verifier));
        }
        finally { CryptographicOperations.ZeroMemory(secret); }
    }

    public bool Verify(string? presented, SessionCredential stored)
    {
        if (presented is null || presented.Length != 43 || presented.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '-' or '_'))) return false;
        try
        {
            var bytes = Convert.FromBase64String(presented.Replace('-', '+').Replace('_', '/') + "=");
            try
            {
                if (bytes.Length != 32) return false;
                var canonical = Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
                if (!string.Equals(canonical, presented, StringComparison.Ordinal)) return false;
                var actual = SHA256.HashData(bytes);
                var expected = Convert.FromHexString(stored.Verifier);
                try { return CryptographicOperations.FixedTimeEquals(actual, expected); }
                finally { CryptographicOperations.ZeroMemory(actual); CryptographicOperations.ZeroMemory(expected); }
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
        catch (FormatException) { return false; }
    }
}
