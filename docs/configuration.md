# Configuration

How the server gets access to Xero, every setting it reads, and the Docker image.

## Access to Xero

The server uses Xero's OAuth 2.0 authorization code flow for a web app ([Xero's guide](https://developer.xero.com/documentation/guides/oauth2/auth-flow)):

1. The integrator creates an app at [developer.xero.com](https://developer.xero.com/app/manage) as a *Web app* with a redirect URI. The client id and secret are kept in the host's secret store or the server environment, never in a repository.
2. A person with access to the organization signs in to Xero and connects the organization to the app, with the scopes `offline_access` and the accounting scopes the tools need: `accounting.settings`, `accounting.contacts`, `accounting.attachments`, `accounting.reports.read`, and for apps created after 2 March 2026 the granular `accounting.invoices`, `accounting.payments`, `accounting.banktransactions` and `accounting.manualjournals` (older apps use `accounting.transactions`) ([scopes](https://developer.xero.com/documentation/guides/oauth2/scopes/)).
3. The host keeps the refresh token from that and the organization's tenant id from `GET https://api.xero.com/connections`.

The server exchanges the refresh token for an access token of 30 minutes at `identity.xero.com`. **Xero hands out a new refresh token at every renewal, and the old one stops working** (after a grace period of 30 minutes); a refresh token not used for 60 days expires. The server uses the new token at once and gives it to the host (`onRefreshToken` on the gateway), or writes it back to `XERO_REFRESH_TOKEN_FILE`. A refresh token belongs to the connection, and one connection can cover several organizations: a host should keep one renewal at a time per refresh token, so two instances (also for two organizations of the same connection) never renew the same one.

Xero has no Danish edition; Danish companies use the global edition with their own tax rates.

## Environment variables

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Upstream API

| Variable | Default | Description |
|---|---|---|
| `XERO_TENANT_ID` | – | **Required.** The organization's tenant id (a GUID from `https://api.xero.com/connections`). |
| `XERO_CLIENT_ID` | – | **Required.** Client id of the Xero app. |
| `XERO_CLIENT_SECRET` | – | **Required.** Client secret of the Xero app. |
| `XERO_REFRESH_TOKEN` | – | The refresh token. Set this or `XERO_REFRESH_TOKEN_FILE`. |
| `XERO_REFRESH_TOKEN_FILE` | – | A file that holds the refresh token; each new one is written back to it (owner-only). |
| `XERO_BASE_URL` | `https://api.xero.com` | Base URL of the API. Must be `https` (loopback `http` is allowed for local mocks). |
| `XERO_TOKEN_URL` | `https://identity.xero.com/connect/token` | Token address. |
| `XERO_ALLOW_CUSTOM_BASE_URL` | `false` | Allow addresses other than Xero's. |
| `XERO_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `XERO_MAX_CONCURRENCY` | `4` | Maximum concurrent requests (Xero allows 5 per organization). |
| `XERO_MAX_CALLS_PER_MINUTE` | `55` | Most requests in any 60 seconds (Xero allows 60 per organization). |
| `XERO_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `XERO_ENABLE_WRITES` | `false` | Enable the write tools. |
| `XERO_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `xero_` prefix. |
| `XERO_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with GUIDs, dates, codes and flags in clear text, no free text or search, the number of lines of a document, duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-xero`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name xero-mcp -p 127.0.0.1:3000:3000 \
  -v xero-data:/data -e XERO_REFRESH_TOKEN_FILE=/data/refresh-token \
  -e XERO_TENANT_ID=<tenant id> -e XERO_CLIENT_ID=<client id> -e XERO_CLIENT_SECRET=<client secret> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-xero:latest

claude mcp add --transport http xero http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `XERO_AUDIT_LOG` into it (e.g. `-v xero-audit:/audit -e XERO_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.
