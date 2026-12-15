using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace DropLink.Api.RealTime;

/// <summary>Maps malformed strings and wrong-shaped values to a sentinel rejected by payload validation.</summary>
public sealed class StrictSignalRStringJsonConverter : JsonConverter<string>
{
    private const string InvalidStringSentinel = "\0";
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    public override string? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.Null) return null;
        if (reader.TokenType != JsonTokenType.String)
        {
            reader.Skip();
            return InvalidStringSentinel;
        }
        var raw = reader.HasValueSequence ? reader.ValueSequence.ToArray() : reader.ValueSpan.ToArray();
        return HasValidUnicode(raw) ? reader.GetString() : InvalidStringSentinel;
    }

    public override void Write(Utf8JsonWriter writer, string value, JsonSerializerOptions options) => writer.WriteStringValue(value);

    private static bool HasValidUnicode(ReadOnlySpan<byte> raw)
    {
        var segmentStart = 0;
        var index = 0;
        while (index < raw.Length)
        {
            if (raw[index] != (byte)'\\')
            {
                index++;
                continue;
            }

            if (!IsValidUtf8(raw[segmentStart..index]) || index + 1 >= raw.Length) return false;
            var escape = raw[index + 1];
            if (escape == (byte)'u')
            {
                if (index + 6 > raw.Length || !TryReadHex(raw.Slice(index + 2, 4), out var codeUnit)) return false;
                if (codeUnit is >= 0xD800 and <= 0xDBFF)
                {
                    if (index + 12 > raw.Length || raw[index + 6] != (byte)'\\' || raw[index + 7] != (byte)'u' ||
                        !TryReadHex(raw.Slice(index + 8, 4), out var lowSurrogate) || lowSurrogate is < 0xDC00 or > 0xDFFF)
                        return false;
                    index += 12;
                }
                else
                {
                    if (codeUnit is >= 0xDC00 and <= 0xDFFF) return false;
                    index += 6;
                }
            }
            else if (escape is (byte)'"' or (byte)'\\' or (byte)'/' or (byte)'b' or (byte)'f' or (byte)'n' or (byte)'r' or (byte)'t')
            {
                index += 2;
            }
            else
            {
                return false;
            }
            segmentStart = index;
        }

        return IsValidUtf8(raw[segmentStart..]);
    }

    private static bool IsValidUtf8(ReadOnlySpan<byte> bytes)
    {
        try
        {
            _ = StrictUtf8.GetCharCount(bytes);
            return true;
        }
        catch (DecoderFallbackException)
        {
            return false;
        }
    }

    private static bool TryReadHex(ReadOnlySpan<byte> bytes, out int value)
    {
        return int.TryParse(bytes, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out value);
    }
}
