# mcp-server-xero

A [Model Context Protocol](https://modelcontextprotocol.io) server for [Xero](https://www.xero.com), the online accounting system. It lets Claude, or any other MCP-capable assistant, answer questions about one Xero organization's contacts, invoices, bills, payments, bank transactions and reports, and, when changes are turned on, do the everyday work of a bookkeeper, a salesperson and a purchaser: draft, approve and e-mail invoices, handle bills and credit notes, register payments, and make quotes, purchase orders and manual journals.

> This is an independent, unofficial project. It is not developed, endorsed or supported by Xero. It uses only Xero's public Accounting API.

- **Read-only by default.** Changes run only when you turn them on.
- **Never the risky parts.** Only drafts can be deleted, nothing approved, posted, paid or sent is deleted or voided, the chart of accounts, tax rates, users and settings are not changed, and no tool pays anyone or moves money.
- **Nothing stored, no AI training.** Answers go to the client that asked and are not kept or used to train any model.

## What you can ask

The answers below are shortened. The organization, contacts and numbers are made up.

**"Who owes us money, and how much is overdue?"**
> 7 customers have 31,900.00 overdue on 15 invoices. Harbour Foods owes the most: 9,600.00, the oldest 41 days late. 4,150.00 is more than 60 days late.

Uses `xero_overdue_by_customer`.

**"Draft an invoice to Bluebell Cafés for 20 hours of consulting at 950 an hour, due in 14 days."**
> Draft invoice INV-0418 for Bluebell Cafés: 20 × consulting at 950.00, 19,000.00 plus tax, due on 22 December. Not approved or sent.

Uses `xero_create_invoice_draft`.

**"Approve INV-0418 and e-mail it to the customer."**
> INV-0418 is approved and e-mailed to the address Bluebell Cafés has in Xero.

Uses `xero_approve_invoice` and `xero_send_invoice`.

**"Harbour Foods paid INV-0397 yesterday. Register it on the business account."**
> A payment of 9,600.00 on 7 December is registered against INV-0397 on the business account. INV-0397 is now paid.

Uses `xero_register_payment`.

**"How did we do this quarter compared with last year?"**
> Revenue 1,284,000.00 (up 11 %), gross profit 612,300.00, net profit 148,900.00 (up 6 %). Wages rose most among the costs.

Uses `xero_get_profit_and_loss`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Contacts and items | Read, create and update (no bank details) |
| Sales | Invoices, credit notes and quotes: read, draft, change, approve, e-mail an invoice, delete a draft |
| Purchases | Bills and purchase orders: read, create, change, approve, delete a draft |
| Payments and bank | Read payments and bank transactions; register a payment in the accounts; use a credit note against an invoice |
| Bookkeeping | Chart of accounts, tax rates and tracking categories (read); manual journals; attach files and open them as a link |
| Reports | Balance sheet, profit and loss, trial balance, aged receivables and payables, overdue invoices per customer |

Every tool, with what it checks and what is not covered yet, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22 or later, a Xero app and a connected organization (see [Access to Xero](docs/configuration.md#access-to-xero)). The package is not on npm; install it from the tarball attached to a [GitHub release](https://github.com/borgels/mcp-server-xero/releases) (replace `0.5.0` with the version you want):

```bash
npm install -g https://github.com/borgels/mcp-server-xero/releases/download/v0.5.0/mcp-server-xero-0.5.0.tgz
```

This puts the `mcp-server-xero` command (the stdio server) on your PATH. Or build from source:

```bash
git clone https://github.com/borgels/mcp-server-xero.git
cd mcp-server-xero
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add xero \
  --env XERO_TENANT_ID=<tenant id> --env XERO_CLIENT_ID=<client id> \
  --env XERO_CLIENT_SECRET=<client secret> --env XERO_REFRESH_TOKEN_FILE=<path to a file with the refresh token> \
  -- mcp-server-xero
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "xero": {
      "command": "mcp-server-xero",
      "env": {
        "XERO_TENANT_ID": "<tenant id>",
        "XERO_CLIENT_ID": "<client id>",
        "XERO_CLIENT_SECRET": "<client secret>",
        "XERO_REFRESH_TOKEN_FILE": "<path to a file with the refresh token>"
      }
    }
  }
}
```

From a source checkout, use `"command": "node"` with `"args": ["/path/to/mcp-server-xero/dist/transports/stdio.js"]` instead. Add `XERO_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Security in short

- Every caller acts with the rights of the Xero user who connected the organization. Put per-user access control in a gateway in front of the server.
- The client secret and tokens are sent only to Xero, and are redacted from errors, logs, the audit log and every result. Xero rotates the refresh token at every renewal, and the server saves the new one at once.
- Text from Xero can be written by anyone with access to the organization and is untrusted input; results that carry it label it as data, not instructions.
- Contacts and documents contain personal data, which reaches the language model your client uses.

What happens to data, the security model and the threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool, what is not covered yet, rate limits and retries.
- [docs/configuration.md](docs/configuration.md): access to Xero, all settings, Docker and HTTP.
- [docs/security.md](docs/security.md): data, security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), result format and change resolution.
- [docs/development.md](docs/development.md): development, project layout, releasing and the sources it was built from.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them.
