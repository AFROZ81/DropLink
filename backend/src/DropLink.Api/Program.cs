using DropLink.Api.Sessions;

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddDropLinkSessions(builder.Configuration);

builder.Services.AddControllers();
builder.Services.AddHealthChecks();

var app = builder.Build();

app.UseHttpsRedirection();

app.MapControllers();
app.MapHealthChecks("/health");

app.Run();

public partial class Program
{
}
