using System.Text.Json;
using System.Text.Json.Serialization;

namespace DropLink.Api.RealTime;

/// <summary>Turns malformed identifier values into Guid.Empty for stable hub payload validation.</summary>
public sealed class StrictSignalRGuidJsonConverter : JsonConverter<Guid>
{
    public override Guid Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String && Guid.TryParse(reader.GetString(), out var value))
            return value;
        reader.Skip();
        return Guid.Empty;
    }

    public override void Write(Utf8JsonWriter writer, Guid value, JsonSerializerOptions options) => writer.WriteStringValue(value);
}
