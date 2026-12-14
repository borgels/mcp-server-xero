# Embedding (`./gateway`)

A host application can run the tools in-process instead of over MCP:

```ts
import { createXeroGateway, xeroToolCatalog } from 'mcp-server-xero/gateway';

const gateway = createXeroGateway({
  tenantId: connection.tenantId,
  clientId: app.clientId,
  clientSecret: app.clientSecret,
  refreshToken: connection.refreshToken,
  onRefreshToken: token => saveForConnection(token),
  policy: { enableWrites: true, disabledTools: [] },
});
const result = await gateway.callTool('list_invoices', { type: 'ACCREC', statuses: ['AUTHORISED'] }, { caller: 'user-1' });
```

- **Explicit credentials.** `tenantId`, `clientId`, `clientSecret` and `refreshToken` are required; a missing value throws when the gateway is created. The secrets pass key admission. A gateway never reads `XERO_*` credentials or addresses from the environment, so one tenant cannot silently fall back to the process's credentials. The stdio and HTTP transports still read them from the environment.
- **Save every new refresh token.** Xero rotates the refresh token at every renewal; `onRefreshToken` is called with the new one as soon as Xero hands it out, and nothing more is sent to Xero until it has returned (a promise is awaited). A callback that throws or rejects fails the call before the request is sent, and the access token is not used, so the next call renews again and offers the newer token. A host that does not save it loses the connection when the old token expires.
- **Several tenants in one process.** Create one gateway per organization; organizations that share a connection share its refresh token, so renew it for one of them at a time. The limits of calls at once and a minute are per instance. Each instance redacts error text, tool results and audit records with its own secrets only; no secret is kept in a process-wide registry, and a dropped instance releases them.
- **Instance policy from the host.** Pass `policy` to `createXeroGateway`: `enableWrites` (default false), `disabledTools` (must name known tools) and `audit`, a function that receives each audit record instead of `XERO_AUDIT_LOG` (without it the instance writes no audit; a write tool does not run if the sink throws on its start record). An instance with `policy` reads none of `XERO_ENABLE_WRITES`, `XERO_DISABLED_TOOLS`, `XERO_AUDIT_LOG` or `XERO_ALLOW_CUSTOM_BASE_URL`. Each call runs in a scope of its own, and every audit record is redacted as a whole with the instance's own secrets before the sink sees it. The limits (`XERO_TIMEOUT_MS`, ...) are still read from the environment. Per-user and per-tenant authorization is the host's job.
- **Result format.** A successful `callTool` result has `structuredContent` and one text block: a short summary, a blank line, and the same data as compact JSON. An error result has its text, and, when Xero answered with an HTTP error (or a redirect, which is refused), `failure: { httpStatus, requestId? }`: the status and Xero's correlation id when it is a hex id. When Xero refused the request, the result also has `structuredContent: { error: { status, category, retryAfterSeconds?, rateLimit?, limitsRemaining?, requestId?, xeroMessages } }`, and the text holds our own message followed by the same JSON. `category` is one of a fixed list (`validation`, `access_refused`, `forbidden`, `not_found`, `conflict`, `too_large`, `rate_limited`, `unavailable`, `upstream_error`, `failed`); `xeroMessages` are Xero's own reasons, as data: `Message`, a problem's `detail` and every `ValidationErrors[].Message` under `Elements`, each on one line, with the instance's secrets redacted, at most 300 characters and at most 10 of them. Nothing else of the body is used.
- **Changes for a host log.** `resolveXeroChange(tool, input)` (and `gateway.resolveChange`) says what a write will change before it is sent: the action (`create`, `update`, `approve`, `post`, `delete`, `send`, `register_payment`, `allocate`, `attach`), the record and only GUIDs, dates, counts, codes, flags and the names of changed fields, never names, amounts or texts. No tool moves money, so `movesMoney` and `requiresConfirmation` are false for all.
- **Tool catalog.** `xeroToolCatalog` is a frozen list of every tool: `name` (without the `xero_` prefix), `title`, `description`, `riskLevel` (`read`, `write` or `destructive`), `enabledByDefault`, `inputSchema` (JSON Schema), `outputSchema` (JSON Schema of the answer's fixed form, on `overdue_by_customer`; its `structuredContent` always fits it), `broad` (false for every tool here), `requiresConfirmation`, `change` and `upstream`, the API requests the tool may make (`access`, `method` and path template). It is generated from the same tool table as the MCP server.
