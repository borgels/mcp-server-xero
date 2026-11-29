# Changelog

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
