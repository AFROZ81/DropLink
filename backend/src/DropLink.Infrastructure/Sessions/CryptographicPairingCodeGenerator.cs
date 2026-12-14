using System.Security.Cryptography;
using DropLink.Core.Sessions;
namespace DropLink.Infrastructure.Sessions;

public sealed class CryptographicPairingCodeGenerator : IPairingCodeGenerator
{
    public string Generate() => RandomNumberGenerator.GetInt32(0, 1_000_000).ToString("D6", System.Globalization.CultureInfo.InvariantCulture);
}
