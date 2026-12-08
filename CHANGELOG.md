# Changelog

## Unreleased

- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.

## 0.2.1

- Redaction of answers: only whole secrets and their encoded forms (as they are, URL-encoded, JSON-escaped) are
  removed from what goes back to the caller: results, their data, error texts and the values `resolveChange` gives
  for the host's log. Xero's data is otherwise passed on as it came, and a result is withheld only when it still
  holds a whole secret. Pieces of a secret are redacted only in audit records, log lines and construction errors
  (`SecretRedactor.forRecords`).
- `SecretRedactor.addDerived`: a value derived from a secret and something that is not secret is matched whole only.
  The Basic credentials (base64 of the client id and secret) are added this way, in the gateway and in the client,
  and stay so when an earlier access token is let go (`removeSecret`).
- When one secret contains another, the longer one is replaced first.
- New `test/gateway-whole-secret.test.ts`, with a case for each secret: the refresh token and the one Xero rotates
  to, the client secret, the access token, the pseudonym key and the Basic credentials.

## 0.2.0

- New tool `xero_create_invoice_draft`: a sales invoice (ACCREC) as a draft and nothing else. Its type and status are
  fixed, so a host can give it to a role that makes invoice drafts without letting that role approve an invoice or
  make a bill.
- The host keeps a rotated refresh token before anything else is sent: `onRefreshToken` is awaited, and a callback
  that fails fails the call with nothing sent to the API (before, the call went on and a failed save was ignored).
  For the standalone server this means a call fails when the new token cannot be written to `XERO_REFRESH_TOKEN_FILE`.

## 0.1.0

First version, built from Xero's public OpenAPI document for the Accounting API.

- Reads: the organization, contacts, invoices and bills, credit notes, payments, bank transactions, the chart of
  accounts (read only), tax rates, tracking categories, items, quotes, purchase orders, manual journals,
  attachments, the balance sheet, profit and loss, the trial balance and aged receivables and payables per contact.
- Changes in everyday work (off unless writes are enabled): create and change contacts (never bank details); create,
  change, approve and e-mail invoices and bills; create, change, approve and allocate credit notes; register a
  payment in the accounts; create and change quotes, purchase orders and manual journals, approve purchase orders,
  post manual journals; create and change items; attach a file.
- Deletion only of drafts (invoices, credit notes, quotes, purchase orders, manual journals), checked right before
  the delete. Nothing is voided; the chart of accounts, tax rates, users and settings are never changed; no tool
  names a receiver of money or mail; bank details are neither shown nor sent.
- One organization per instance: its tenant id goes on every request, and no tool can name another.
- Xero's limits: at most 4 requests at once and 55 a minute per instance; GETs retried on 429 and 5xx within a
  budget; a write carries an Idempotency-Key and is sent again only on 429; the day limit is not waited out.
- OAuth 2.0 with a refresh token that Xero rotates at every renewal: the new token is handed to the host
  (`onRefreshToken`) or written back to `XERO_REFRESH_TOKEN_FILE`.
- `check_connection` gives `connected: false` with a fixed reason code and a sentence when the connection fails.
- Embeddable gateway (`./gateway`) with the tool catalog, the upstream requests each tool makes, and what each
  change is for a host log (`resolveXeroChange`).
