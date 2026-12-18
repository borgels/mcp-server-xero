# Tools

Every tool the server offers, what it never does, and how it keeps within Xero's limits. The write tools run only with `XERO_ENABLE_WRITES=true` (or `enableWrites` in a host's policy); see [configuration.md](configuration.md#access-control).

- Read-only by default; writes are opt-in per instance. Which writes a person may make is the embedding host's decision; the server covers the API a bookkeeper, a salesperson and a purchaser use every day.
- Deletion is only of drafts, checked on the record right before the delete. Nothing approved, posted, paid or sent is deleted or voided. The chart of accounts, tax rates, users and the organization's settings are read only or not touched. No tool pays anyone or moves money, no tool takes a receiver of money or mail, and bank details are neither shown nor sent, whatever the configuration.
- One organization per instance: its tenant id goes on every request, and no tool input can name another.

## Tool list

| Tool | Purpose |
|---|---|
| `xero_check_connection` | Whether the connection covers the organization and Xero shows it; on failure a reason code and what to do. |
| `xero_get_organisation` | The organization: name, country, base currency, financial year, tax settings. |
| `xero_list_contacts` / `xero_get_contact` | Customers and suppliers, by name, number or e-mail. |
| `xero_create_contact` / `xero_update_contact` *(write)* | Create or change a contact (no bank details); the change answers with the old values. |
| `xero_list_invoices` / `xero_get_invoice` | Sales invoices (ACCREC) and bills (ACCPAY), by type, status, contact, date, due date or search. |
| `xero_create_invoice` *(write)* | Create an invoice or bill: a draft, submitted for approval or approved. |
| `xero_create_invoice_draft` *(write)* | Create a sales invoice as a draft, and only that: never a bill, never submitted or approved. For a role that makes drafts someone else approves. |
| `xero_update_invoice` *(write)* | Change an invoice or bill that is a draft or waiting for approval. |
| `xero_approve_invoice` *(write)* | Approve an invoice or bill. |
| `xero_send_invoice` *(write)* | E-mail an approved sales invoice to the contact's own address in Xero (no receiver can be given). |
| `xero_delete_invoice_draft` *(delete)* | Delete an invoice or bill that is a draft or waiting for approval. |
| `xero_list_credit_notes` / `xero_get_credit_note` | Credit notes to customers and from suppliers. |
| `xero_create_credit_note` / `xero_update_credit_note` / `xero_approve_credit_note` *(write)* | Make, change and approve a credit note. |
| `xero_allocate_credit_note` *(write)* | Use an approved credit note against an approved invoice or bill. |
| `xero_delete_credit_note_draft` *(delete)* | Delete a draft credit note. |
| `xero_list_payments` / `xero_get_payment` | Payments on invoices, bills and credit notes. |
| `xero_register_payment` *(write)* | Register in the accounts a payment made on an approved invoice or bill; moves no money. |
| `xero_list_bank_transactions` / `xero_get_bank_transaction` | Spend and receive money on the bank accounts. |
| `xero_list_accounts` | The chart of accounts, read only (bank account numbers left out). |
| `xero_list_tax_rates` / `xero_list_tracking_categories` | Tax rates and tracking categories, read only. |
| `xero_list_items` / `xero_get_item` | Items. |
| `xero_create_item` / `xero_update_item` *(write)* | Create or change an item. |
| `xero_list_quotes` / `xero_get_quote` | Quotes. |
| `xero_create_quote` / `xero_update_quote` *(write)* | Create a draft quote, change a draft. |
| `xero_delete_quote_draft` *(delete)* | Delete a draft quote. |
| `xero_list_purchase_orders` / `xero_get_purchase_order` | Purchase orders. |
| `xero_create_purchase_order` / `xero_update_purchase_order` / `xero_approve_purchase_order` *(write)* | Make, change and approve a purchase order. |
| `xero_delete_purchase_order_draft` *(delete)* | Delete a purchase order that is a draft or waiting for approval and was never sent. |
| `xero_list_manual_journals` / `xero_get_manual_journal` | Manual journals. |
| `xero_create_manual_journal` / `xero_update_manual_journal` / `xero_post_manual_journal` *(write)* | Make, change and post a manual journal; the lines must balance. |
| `xero_delete_manual_journal_draft` *(delete)* | Delete a draft manual journal. |
| `xero_list_attachments` | The files on an invoice, credit note, bank transaction, contact, manual journal, quote or purchase order. |
| `xero_get_attachment` | One of those files as a short-lived link from the host, with its name, type and size; a small JPEG or PNG is also shown. Embedded only: the host must give file links (see [embedding](embedding.md)); on the MCP server it is refused. |
| `xero_attach_file` *(write)* | Attach a file (PDF, image, CSV, text, Word or Excel; at most 10 MB) to one of those. The file is checked with the shared attachments code: strict base64 (no line breaks, no `data:` prefix), the size from its length before it is decoded, and a PDF or an image must be the type its first bytes say; text must be UTF-8 and xlsx/docx a zip. |
| `xero_get_balance_sheet` / `xero_get_profit_and_loss` / `xero_get_trial_balance` | Reports. |
| `xero_get_aged_receivables` / `xero_get_aged_payables` | What one customer owes, or what is owed to one supplier, by age. |
| `xero_overdue_by_customer` | Who owes us money: approved sales invoices with an amount due and a due date before today (in the organisation's time zone), summed per customer in the base currency, largest first, with totals, age brackets (1-30, 31-60, 61-90, over 90 days) and the oldest due date. Invoices in another currency are only counted (`notInBaseCurrency`): Xero gives their amount due in that currency only. The answer has a fixed form (`outputSchema`, `structuredContent` on the gateway); `complete` is false past 10 pages of 1,000 invoices. |

Every change to an existing record reads it first and checks its status: an approved, paid, posted or sent document is refused with our own text, and nothing is sent. A delete sets the status of a draft to DELETED and answers with `deleted` and the record's number and status under `before`. Answers keep Xero's field names, with Xero's dates (`/Date(...)/`) as ISO dates, the duplicate `...DateString` fields dropped, and Xero's `ValidationErrors` and `Warnings` reduced to their number.

Not covered yet: receive and spend money (creating bank transactions), bank transfers, prepayments and overpayments, repeating invoices, contact groups, archiving a contact, history and notes, an invoice as a PDF, and the Files (inbox), Assets and Projects APIs. Xero's expense claims and receipts endpoints are retired; use bills (ACCPAY) with an attached file.

## Rate limits and retries

Xero allows 5 concurrent calls, 60 calls a minute and 1,000 (Starter) or 5,000 calls a day per organization, and 10,000 a minute per app ([limits](https://developer.xero.com/documentation/guides/oauth2/limits/)). The client runs at most 4 requests at once and 55 in any minute, and waits for a free place when that fits in its retry budget. GETs are retried on 429, 502, 503 and 504 and on transient network errors, honouring `Retry-After`, within a budget of 10 seconds. Every write carries an `Idempotency-Key` and is sent again only on 429, with the same key; a write that timed out, failed on the network or got a 5xx is never sent again. A 429 for the day's limit is not retried, and the error says which limit was reached.
