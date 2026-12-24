FROM node:26.15.0-bookworm-slim AS frontend-build
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM mcr.microsoft.com/dotnet/sdk:10.0.405-noble AS backend-publish
WORKDIR /src
COPY global.json ./global.json
COPY backend/src/ ./backend/src/
RUN dotnet restore backend/src/DropLink.Api/DropLink.Api.csproj
RUN dotnet publish backend/src/DropLink.Api/DropLink.Api.csproj --configuration Release --no-restore --self-contained false -p:UseAppHost=false --output /publish

FROM node:26.15.0-bookworm-slim AS artifact-validation
WORKDIR /validation
COPY scripts/validate-published-artifact.mjs ./validate-published-artifact.mjs
COPY --from=backend-publish /publish/ /artifact/
COPY --from=frontend-build /src/frontend/dist/ /artifact/wwwroot/
COPY scripts/container-entrypoint.sh /container-entrypoint.sh
RUN node ./validate-published-artifact.mjs --mode linux --artifact /artifact \
    && rm -f /artifact/web.config \
    && sed -i 's/\r$//' /container-entrypoint.sh \
    && install -m 0555 /container-entrypoint.sh /artifact/container-entrypoint.sh

FROM mcr.microsoft.com/dotnet/aspnet:10.0.16-noble AS runtime
WORKDIR /app
ENV ASPNETCORE_ENVIRONMENT=Production \
    DOTNET_ENVIRONMENT=Production \
    ASPNETCORE_HTTP_PORTS= \
    PORT=10000
EXPOSE 10000
COPY --from=artifact-validation --chown=0:0 /artifact/ ./
USER app
ENTRYPOINT ["/app/container-entrypoint.sh"]
