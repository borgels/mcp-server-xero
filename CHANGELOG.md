# Changelog

## 0.5.0

- Attachments in and out the same way as in the other servers (`src/attachments.ts` and
  `test/attachments.test.ts`, shared with the template, v0.10.1).
- New tool `xero_get_attachment` (read): one attachment of an invoice, credit note, bank transaction, contact,
  manual journal, quote or purchase order (`attachmentId` from `xero_list_attachments`) as a short-lived link from
  the host, with its name, type and size: `{ attachment: { fileName, contentType, sizeBytes?, url, expiresAt } }`.
  The bytes are never in the answer. A JPEG or PNG of at most 100 KB is also shown as an MCP image (`shown` on the
  gateway result). The host gives the links with the new gateway option `fileLinks` (ids: `recordType`, `recordId`,
  `attachmentId`); without it, and on the MCP server, the tool is refused (`FILE_LINKS_UNAVAILABLE`) before
  anything is sent.
- New gateway method `openFile(tool, ids, context?)`: the file behind a link, streamed from Xero
  (`GET .../Attachments/{AttachmentID}`, with the file's type as `Accept`), checked and audited as a call of
  `get_attachment` with the ids as its input; the name and type are read again. Redirects are not followed, the
  access token is renewed once on a 401, and the stream stops with our own text when the bytes hold a whole secret
  of the instance or Xero stops sending. A type a browser would run or render as a page (HTML, script, SVG, XML)
  is given on as `application/octet-stream`. Nothing is kept. `FILE_LINK_TOOLS` names the tools openFile opens
  files for.
- `xero_attach_file` checks the file with the shared `decodeFileInput`: strict base64 (base64 with line breaks,
  white space or a `data:` prefix is now refused), the size from its length before anything is decoded (at most
  10 MB; `contentBase64` has a `maxLength` to match), and the type of a PDF, JPEG, PNG, GIF or TIFF read from its
  first bytes, which must be the given `contentType`. Text, CSV, xlsx and docx are still taken: once the base64 and
  the size have passed, text must be UTF-8 without NUL characters and xlsx/docx a zip. The field names are as
  before. The catalog entry carries a `file` mark (`{ field: 'contentBase64', nameField: 'fileName', typeField:
  'contentType', maxBytes, types }`), so a host can fill the file in itself.
- `attachmentId` is logged in the audit (a GUID).
- Not in this version: Xero's Files API (the inbox). It needs the `files` scope, which a connection made for the
  accounting scopes does not have.

## 0.4.0

- The vendor's message on a refusal (`src/vendor-message.ts`, shared with every server): for HTTP 400 and 422 only,
  the answers that prove the call was refused and nothing was done, a gateway error result carries Xero's reasons as
  `failure.vendorMessage`, so the caller can put the call right. The body is read once: the text is built from the
  reasons already taken from it (`xeroMessages`: `Message`, a problem's `detail`, every `ValidationErrors[].Message`
  under `Elements`), cleaned again of the instance's key (whole only, so the text never shows which pieces are part
  of it), credentials, addresses, e-mail addresses, long ids, personal numbers, stack traces and control characters,
  and cut to 300 characters after it is cleaned. It is not an enumerable property of the error, so it is never in an
  audit record or a log line, also not when the error is serialised or printed, and never given for any other status.
  The error text and `structuredContent` are as before.
- New `test/vendor-message.test.ts`; `test/gateway-failure.test.ts` covers a validation error, a message that is
  cleaned, the key redacted whole only, other statuses without it, an error serialised
  without it and an audit record without it.

## 0.3.0

- New tool `xero_overdue_by_customer` ("who owes us money?"): the approved sales invoices (ACCREC, AUTHORISED) with
  an amount due and a due date before today, summed per customer (Xero contact: `customerId` is the ContactID, `name`
  the contact's name) in the base currency, largest first (`limit`, default 10, at most 50). The answer has a fixed
  form: `currency`, `asOf`, `complete`, `notInBaseCurrency`, `totals`, `byAge` (1-30, 31-60, 61-90, over 90 days),
  `ageUnknown` and `customers` with the oldest due date and days overdue. Sums are made in whole cents. "Today" is in
  the organisation's time zone (Organisation.Timezone: every zone in Xero's TimeZone list maps to its IANA name;
  Europe/Copenhagen only when it is missing or unknown). An invoice in
  another currency is counted in `notInBaseCurrency` and left out of the sums: Xero gives its amount due only in that
  currency, and it is not converted. At most 10 pages of 1,000 invoices are read; past that `complete` is false.
  Only sums per customer leave the server: no invoice numbers, lines, references or addresses.
- The gateway definitions and `xeroToolCatalog` give `outputSchema` for a tool whose answer has a fixed form; the
  `structuredContent` of a successful call always fits it. The stdio and HTTP server register the same
  `outputSchema` and answer with `structuredContent` too.
- The package is not on npm: README and server.json no longer offer `npx`; install from the tarball on the GitHub
  release. `release.yml` attaches the tarball to a release for the tag and skips npm and the MCP Registry until the
  repository variable `NPM_PUBLISH` is `true`.
- A request Xero refuses gives the caller a fixed form instead of only a generic failure: `status`, a short fixed
  `category` (`validation`, `access_refused`, `forbidden`, `not_found`, `conflict`, `too_large`, `rate_limited`,
  `unavailable`, `upstream_error`, `failed`), `retryAfterSeconds`, the rate limit reached, the calls left from Xero's
  limit headers, the request id, and `xeroMessages`: Xero's own reasons (`Message`, a problem's `detail`, every
  `ValidationErrors[].Message` under `Elements`) as data, each on one line, with the instance's secrets redacted, at
  most 300 characters and 10 messages. On the gateway it is the error result's `structuredContent`; in both the
  gateway and the MCP server it follows our own message in the text. The audit log still keeps only the status.
- A change (PUT or POST) that Xero answers with 401 is not sent again, also not with a new access token and its
  Idempotency-Key. The refused access token is dropped, so the next request renews it. A read is still renewed once
  and sent again.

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
