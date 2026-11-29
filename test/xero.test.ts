// The Xero tools against a fake Xero: what each tool sends, what it gives on, and what it refuses before anything is
// sent. Answers are shaped as in Xero's OpenAPI document (xero_accounting.yaml).
import { describe, expect, it } from 'vitest';
import { resolveXeroChange, xeroToolCatalog } from '../src/gateway.js';
import { API, stubFetch, testGateway, texts, TENANT, g, type Stub } from './helpers.js';

const KEY = 'rT9-qq7Lm2-Zp4Vw8Jk'; // gitleaks:allow (a test value, not a key)
const XERO_DATE = '/Date(1795132800000+0000)/'; // 2026-11-20

function fake(routes: Record<string, Stub>, policy: { enableWrites?: boolean } = { enableWrites: true }) {
  const fetchImpl = stubFetch(routes);
  const gw = testGateway({ accessToken: KEY, fetchImpl, policy, maxAttempts: 1 });
  const calls = () =>
    (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
      method: init?.method ?? 'GET',
      url,
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : init?.body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    }));
  return { gw, fetchImpl, calls };
}

const invoice = (id: string, extra: Record<string, unknown> = {}) => ({
  InvoiceID: id,
  InvoiceNumber: 'INV-0001',
  Type: 'ACCREC',
  Status: 'DRAFT',
  Contact: { ContactID: g(21), Name: 'Kunde A/S' },
  Date: XERO_DATE,
  DateString: '2026-11-20T00:00:00',
  Total: 1250,
  CurrencyCode: 'DKK',
  ...extra,
});

describe('reads', () => {
  it('lists invoices with filters built from enums, GUIDs and dates only', async () => {
    const { gw, calls } = fake({ [`GET ${API}/Invoices`]: { body: { Invoices: [invoice(g(1))], pagination: { page: 1, pageSize: 50, pageCount: 1, itemCount: 1 } } } });
    const result = await gw.callTool('list_invoices', {
      type: 'ACCPAY',
      statuses: ['AUTHORISED', 'PAID'],
      contactId: g(21).toUpperCase(),
      from: '2026-01-01',
      to: '2026-03-31',
      search: 'INV-0001',
      pageSize: 20,
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const url = new URL(calls()[0]!.url);
    expect(url.searchParams.get('where')).toBe('Type=="ACCPAY" AND Date>=DateTime(2026, 01, 01) AND Date<=DateTime(2026, 03, 31)');
    expect(url.searchParams.get('Statuses')).toBe('AUTHORISED,PAID');
    expect(url.searchParams.get('ContactIDs')).toBe(g(21));
    expect(url.searchParams.get('searchTerm')).toBe('INV-0001');
    expect(url.searchParams.get('summaryOnly')).toBe('true');
    expect(url.searchParams.get('page')).toBe('1');
    expect(url.searchParams.get('pageSize')).toBe('20');
    // Dates as ISO dates, the duplicate date strings dropped, Xero's paging passed on.
    const data = result.structuredContent as { invoices: Array<Record<string, unknown>>; pagination: unknown };
    expect(data.invoices[0]).toMatchObject({ InvoiceID: g(1), Date: '2026-11-20' });
    expect(data.invoices[0]).not.toHaveProperty('DateString');
    expect(data.pagination).toEqual({ page: 1, pageSize: 50, pageCount: 1, itemCount: 1 });
  });

  it('refuses a search with quotes or a period that ends before it starts, before sending anything', async () => {
    const { gw, fetchImpl } = fake({});
    expect((await gw.callTool('list_invoices', { search: 'a" OR Type=="ACCPAY' })).isError).toBe(true);
    expect((await gw.callTool('list_invoices', { from: '2026-03-01', to: '2026-02-01' })).isError).toBe(true);
    expect((await gw.callTool('list_contacts', { search: 'x\\y' })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never shows bank details: not on a contact, not on an account', async () => {
    const { gw } = fake({
      [`GET ${API}/Contacts/${g(21)}`]: {
        body: {
          Contacts: [
            {
              ContactID: g(21),
              Name: 'Leverandør ApS',
              BankAccountDetails: '1234 5678901234',
              BatchPayments: { BankAccountNumber: '1234 5678901234', BankAccountName: 'Leverandør', Details: 'x' },
              TaxNumber: 'DK12345678',
            },
          ],
        },
      },
      [`GET ${API}/Accounts`]: { body: { Accounts: [{ AccountID: g(5), Code: '090', Name: 'Bank', Type: 'BANK', BankAccountNumber: '1234 5678901234' }] } },
    });
    const contact = await gw.callTool('get_contact', { contactId: g(21) });
    const accounts = await gw.callTool('list_accounts', { bankAccountsOnly: true });
    for (const result of [contact, accounts]) {
      expect(result.isError).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/5678901234|BankAccount|BatchPayments/);
    }
    expect(contact.structuredContent).toEqual({ contact: { ContactID: g(21), Name: 'Leverandør ApS', TaxNumber: 'DK12345678' } });
  });

  it('refuses an answer that holds another record than the one asked for', async () => {
    const { gw } = fake({ [`GET ${API}/Invoices/${g(1)}`]: { body: { Invoices: [invoice(g(2))] } } });
    const result = await gw.callTool('get_invoice', { invoiceId: g(1) });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toContain('without the expected data');
  });

  it('reads a report and an aged report for one contact', async () => {
    const { gw, calls } = fake({
      [`GET ${API}/Reports/ProfitAndLoss`]: { body: { Reports: [{ ReportID: 'ProfitAndLoss', ReportName: 'Profit and Loss', Rows: [] }] } },
      [`GET ${API}/Reports/AgedReceivablesByContact`]: { body: { Reports: [{ ReportID: 'AgedReceivablesByContact', Rows: [] }] } },
    });
    const pl = await gw.callTool('get_profit_and_loss', { from: '2026-01-01', to: '2026-10-31', periods: 2, timeframe: 'QUARTER' });
    expect(pl.structuredContent).toEqual({ report: { ReportID: 'ProfitAndLoss', ReportName: 'Profit and Loss', Rows: [] } });
    const aged = await gw.callTool('get_aged_receivables', { contactId: g(21) });
    expect(aged.isError).toBeUndefined();
    const [first, second] = calls().map(call => new URL(call.url));
    expect(Object.fromEntries(first!.searchParams)).toEqual({ fromDate: '2026-01-01', toDate: '2026-10-31', periods: '2', timeframe: 'QUARTER' });
    expect(second!.searchParams.get('contactId')).toBe(g(21));
  });

  it('checks the connection and gives a reason when Xero throttles', async () => {
    const ok = fake({
      'GET https://api.xero.com/connections': { body: [{ tenantId: TENANT.toUpperCase(), tenantType: 'ORGANISATION', tenantName: 'Demo' }] },
      [`GET ${API}/Organisation`]: { body: { Organisations: [{ Name: 'Demo Company (Global)', CountryCode: 'NZ', BaseCurrency: 'NZD', IsDemoCompany: true }] } },
    });
    expect((await ok.gw.callTool('check_connection', {})).structuredContent).toEqual({
      connected: true,
      tenantType: 'ORGANISATION',
      organisation: {
        Name: 'Demo Company (Global)',
        LegalName: null,
        CountryCode: 'NZ',
        BaseCurrency: 'NZD',
        Version: null,
        OrganisationStatus: null,
        IsDemoCompany: true,
      },
    });
    const throttled = fake({
      'GET https://api.xero.com/connections': { body: [{ tenantId: TENANT }] },
      [`GET ${API}/Organisation`]: { status: 429, body: {}, headers: { 'x-rate-limit-problem': 'minute' } },
    });
    expect((await throttled.gw.callTool('check_connection', {})).structuredContent).toMatchObject({
      connected: false,
      reason: 'throttled',
      httpStatus: 429,
    });
  });
});

describe('invoices', () => {
  const line = { description: 'Rådgivning', quantity: 2, unitAmount: 1000, accountCode: '200', taxType: 'OUTPUT2' };

  it('creates an invoice as a draft by default, with the lines mapped to Xero', async () => {
    const { gw, calls } = fake({ [`PUT ${API}/Invoices`]: { body: { Invoices: [invoice(g(3))] } } });
    const result = await gw.callTool('create_invoice', { type: 'ACCREC', contactId: g(21), date: '2026-11-20', dueDate: '2026-12-04', lines: [line] });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(calls()[0]!.body).toEqual({
      Invoices: [
        {
          Contact: { ContactID: g(21) },
          Date: '2026-11-20',
          DueDate: '2026-12-04',
          LineItems: [{ Description: 'Rådgivning', Quantity: 2, UnitAmount: 1000, AccountCode: '200', TaxType: 'OUTPUT2' }],
          Type: 'ACCREC',
          Status: 'DRAFT',
        },
      ],
    });
    expect((result.structuredContent as { invoice: Record<string, unknown> }).invoice.InvoiceID).toBe(g(3));
  });

  it('creates only a draft sales invoice with create_invoice_draft, whatever the input says', async () => {
    const { gw, calls } = fake({ [`PUT ${API}/Invoices`]: { body: { Invoices: [invoice(g(3))] } } });
    const result = await gw.callTool('create_invoice_draft', { contactId: g(21), date: '2026-11-20', lines: [line] });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(calls()[0]!.body).toMatchObject({ Invoices: [{ Contact: { ContactID: g(21) }, Type: 'ACCREC', Status: 'DRAFT' }] });
    // A type or a status in the input is not one of the tool's fields: it is refused, never sent.
    const { gw: other, fetchImpl } = fake({});
    for (const extra of [{ type: 'ACCPAY' }, { status: 'AUTHORISED' }, { invoiceNumber: 'INV-1' }] as Array<Record<string, string>>) {
      const refused = await other.callTool('create_invoice_draft', { contactId: g(21), lines: [line], ...extra });
      if (!refused.isError) throw new Error(`accepted ${JSON.stringify(extra)}`);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    const spec = xeroToolCatalog.find(t => t.name === 'create_invoice_draft')!;
    expect(spec.change).toMatchObject({ action: 'create', record: 'invoice', movesMoney: false });
    expect(Object.keys(spec.inputSchema.properties as object)).not.toContain('status');
  });

  it('refuses a line without a text or an item, and a status that voids', async () => {
    const { gw, fetchImpl } = fake({});
    expect((await gw.callTool('create_invoice', { type: 'ACCREC', contactId: g(21), lines: [{ quantity: 1 }] })).isError).toBe(true);
    expect((await gw.callTool('create_invoice', { type: 'ACCREC', contactId: g(21), status: 'VOIDED', lines: [line] })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('changes a draft and gives the old values; refuses an approved invoice without writing', async () => {
    const draft = fake({
      [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Reference: 'Gammel' })] } },
      [`POST ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Reference: 'Ny' })] } },
    });
    const changed = await draft.gw.callTool('update_invoice', { invoiceId: g(3), reference: 'Ny' });
    expect(changed.structuredContent).toMatchObject({ before: { Reference: 'Gammel' }, invoice: { Reference: 'Ny' } });
    expect(draft.calls()[1]!.body).toEqual({ Invoices: [{ InvoiceID: g(3), Reference: 'Ny' }] });

    const approved = fake({ [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'AUTHORISED' })] } } });
    const refused = await approved.gw.callTool('update_invoice', { invoiceId: g(3), reference: 'Ny' });
    expect(refused.isError).toBe(true);
    expect(texts(refused)[0]).toContain('status AUTHORISED');
    expect(approved.calls().map(call => call.method)).toEqual(['GET']);
  });

  it('approves a draft', async () => {
    const { gw, calls } = fake({
      [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'SUBMITTED' })] } },
      [`POST ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'AUTHORISED' })] } },
    });
    const result = await gw.callTool('approve_invoice', { invoiceId: g(3) });
    expect(result.structuredContent).toMatchObject({ invoice: { Status: 'AUTHORISED' } });
    expect(calls()[1]!.body).toEqual({ Invoices: [{ InvoiceID: g(3), Status: 'AUTHORISED' }] });
  });

  it('deletes only a draft, checked right before the delete', async () => {
    const draft = fake({
      [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3))] } },
      [`POST ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'DELETED' })] } },
    });
    const deleted = await draft.gw.callTool('delete_invoice_draft', { invoiceId: g(3) });
    expect(deleted.structuredContent).toMatchObject({ deleted: true, before: { InvoiceNumber: 'INV-0001', Status: 'DRAFT' } });
    expect(draft.calls().map(call => call.method)).toEqual(['GET', 'POST']);
    expect(draft.calls()[1]!.body).toEqual({ Invoices: [{ InvoiceID: g(3), Status: 'DELETED' }] });

    for (const status of ['AUTHORISED', 'PAID', 'VOIDED']) {
      const booked = fake({ [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: status })] } } });
      const refused = await booked.gw.callTool('delete_invoice_draft', { invoiceId: g(3) });
      expect(refused.isError, status).toBe(true);
      expect(booked.calls().map(call => call.method)).toEqual(['GET']);
    }
  });

  it('e-mails an approved sales invoice to the contact, with no receiver given', async () => {
    const { gw, calls } = fake({
      [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'AUTHORISED' })] } },
      [`POST ${API}/Invoices/${g(3)}/Email`]: { status: 204 },
    });
    const result = await gw.callTool('send_invoice', { invoiceId: g(3) });
    expect(result.structuredContent).toEqual({ sent: true, invoiceId: g(3), invoiceNumber: 'INV-0001' });
    expect(calls()[1]!.body).toEqual({});
    // A receiver cannot be given.
    expect((await gw.callTool('send_invoice', { invoiceId: g(3), to: 'other@example.test' })).isError).toBe(true);

    for (const record of [invoice(g(3), { Type: 'ACCPAY', Status: 'AUTHORISED' }), invoice(g(3))]) {
      const refused = fake({ [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [record] } } });
      expect((await refused.gw.callTool('send_invoice', { invoiceId: g(3) })).isError).toBe(true);
      expect(refused.calls()).toHaveLength(1);
    }
  });

  it('registers a payment on an approved invoice in the accounts, never on a draft', async () => {
    const { gw, calls } = fake({
      [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'AUTHORISED' })] } },
      [`PUT ${API}/Payments`]: { body: { Payments: [{ PaymentID: g(12), Amount: 1250, Date: XERO_DATE, Status: 'AUTHORISED' }] } },
    });
    const result = await gw.callTool('register_payment', { invoiceId: g(3), accountCode: '090', date: '2026-11-20', amount: 1250 });
    expect(result.structuredContent).toEqual({ payment: { PaymentID: g(12), Amount: 1250, Date: '2026-11-20', Status: 'AUTHORISED' } });
    expect(calls()[1]!.body).toEqual({
      Payments: [{ Invoice: { InvoiceID: g(3) }, Account: { Code: '090' }, Date: '2026-11-20', Amount: 1250 }],
    });

    const draft = fake({ [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3))] } } });
    expect((await draft.gw.callTool('register_payment', { invoiceId: g(3), accountCode: '090', date: '2026-11-20', amount: 1 })).isError).toBe(true);
    expect(draft.calls()).toHaveLength(1);
    const both = fake({});
    expect((await both.gw.callTool('register_payment', { invoiceId: g(3), accountCode: '090', accountId: g(5), date: '2026-11-20', amount: 1 })).isError).toBe(true);
    expect((await both.gw.callTool('register_payment', { invoiceId: g(3), date: '2026-11-20', amount: 1 })).isError).toBe(true);
    expect((await both.gw.callTool('register_payment', { invoiceId: g(3), accountCode: '090', date: '2026-11-20', amount: -5 })).isError).toBe(true);
    expect(both.fetchImpl).not.toHaveBeenCalled();
  });
});

describe('credit notes, quotes, purchase orders and journals', () => {
  it('uses an approved credit note against an approved invoice only', async () => {
    const credit = { CreditNoteID: g(8), Type: 'ACCRECCREDIT', Status: 'AUTHORISED' };
    const { gw, calls } = fake({
      [`GET ${API}/CreditNotes/${g(8)}`]: { body: { CreditNotes: [credit] } },
      [`GET ${API}/Invoices/${g(3)}`]: { body: { Invoices: [invoice(g(3), { Status: 'AUTHORISED' })] } },
      [`PUT ${API}/CreditNotes/${g(8)}/Allocations`]: { body: { Allocations: [{ Amount: 100, Date: XERO_DATE }] } },
    });
    const result = await gw.callTool('allocate_credit_note', { creditNoteId: g(8), invoiceId: g(3), amount: 100, date: '2026-11-20' });
    expect(result.structuredContent).toEqual({ allocation: { Amount: 100, Date: '2026-11-20' } });
    expect(calls()[2]!.body).toEqual({ Allocations: [{ Invoice: { InvoiceID: g(3) }, Amount: 100, Date: '2026-11-20' }] });

    const draft = fake({ [`GET ${API}/CreditNotes/${g(8)}`]: { body: { CreditNotes: [{ ...credit, Status: 'DRAFT' }] } } });
    expect((await draft.gw.callTool('allocate_credit_note', { creditNoteId: g(8), invoiceId: g(3), amount: 100 })).isError).toBe(true);
    expect(draft.calls()).toHaveLength(1);
  });

  it('deletes a draft quote with the contact and date Xero needs', async () => {
    const quote = { QuoteID: g(9), Status: 'DRAFT', Contact: { ContactID: g(21) }, Date: XERO_DATE, QuoteNumber: 'QU-1' };
    const { gw, calls } = fake({
      [`GET ${API}/Quotes/${g(9)}`]: { body: { Quotes: [quote] } },
      [`POST ${API}/Quotes/${g(9)}`]: { body: { Quotes: [{ ...quote, Status: 'DELETED' }] } },
    });
    const result = await gw.callTool('delete_quote_draft', { quoteId: g(9) });
    expect(result.structuredContent).toMatchObject({ deleted: true });
    expect(calls()[1]!.body).toEqual({ Quotes: [{ QuoteID: g(9), Contact: { ContactID: g(21) }, Date: '2026-11-20', Status: 'DELETED' }] });

    const sent = fake({ [`GET ${API}/Quotes/${g(9)}`]: { body: { Quotes: [{ ...quote, Status: 'SENT' }] } } });
    expect((await sent.gw.callTool('delete_quote_draft', { quoteId: g(9) })).isError).toBe(true);
    expect(sent.calls()).toHaveLength(1);
  });

  it('never deletes a purchase order that was sent to the supplier', async () => {
    const order = { PurchaseOrderID: g(10), Status: 'SUBMITTED', SentToContact: true };
    const { gw, calls } = fake({ [`GET ${API}/PurchaseOrders/${g(10)}`]: { body: { PurchaseOrders: [order] } } });
    expect((await gw.callTool('delete_purchase_order_draft', { purchaseOrderId: g(10) })).isError).toBe(true);
    expect(calls()).toHaveLength(1);
  });

  it('creates a manual journal only when the lines balance', async () => {
    const { gw, calls, fetchImpl } = fake({
      [`PUT ${API}/ManualJournals`]: { body: { ManualJournals: [{ ManualJournalID: g(11), Status: 'DRAFT', Narration: 'Periodisering' }] } },
    });
    const unbalanced = await gw.callTool('create_manual_journal', {
      narration: 'Periodisering',
      lines: [
        { lineAmount: 100, accountCode: '400' },
        { lineAmount: -99.99, accountCode: '800' },
      ],
    });
    expect(unbalanced.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    const balanced = await gw.callTool('create_manual_journal', {
      narration: 'Periodisering',
      date: '2026-11-30',
      lines: [
        { lineAmount: 100.1, accountCode: '400' },
        { lineAmount: -100.1, accountCode: '800', description: 'Modpost' },
      ],
    });
    expect(balanced.isError, texts(balanced).join(' ')).toBeUndefined();
    expect(calls()[0]!.body).toEqual({
      ManualJournals: [
        {
          Narration: 'Periodisering',
          Date: '2026-11-30',
          JournalLines: [
            { LineAmount: 100.1, AccountCode: '400' },
            { LineAmount: -100.1, AccountCode: '800', Description: 'Modpost' },
          ],
          Status: 'DRAFT',
        },
      ],
    });
  });

  it('posts only a draft manual journal', async () => {
    const posted = fake({ [`GET ${API}/ManualJournals/${g(11)}`]: { body: { ManualJournals: [{ ManualJournalID: g(11), Status: 'POSTED' }] } } });
    expect((await posted.gw.callTool('post_manual_journal', { manualJournalId: g(11) })).isError).toBe(true);
    expect((await posted.gw.callTool('delete_manual_journal_draft', { manualJournalId: g(11) })).isError).toBe(true);
    expect(posted.calls().map(call => call.method)).toEqual(['GET', 'GET']);
  });
});

describe('contacts, items and files', () => {
  it('has no field for bank details on a contact', async () => {
    const { gw, fetchImpl } = fake({});
    for (const field of ['bankAccountDetails', 'BankAccountDetails', 'batchPayments']) {
      expect((await gw.callTool('update_contact', { contactId: g(21), [field]: '1234' })).isError, field).toBe(true);
    }
    expect((await gw.callTool('update_contact', { contactId: g(21) })).isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('changes a contact and gives the old values', async () => {
    const { gw, calls } = fake({
      [`GET ${API}/Contacts/${g(21)}`]: { body: { Contacts: [{ ContactID: g(21), Name: 'Kunde', EmailAddress: 'gammel@eksempel.test' }] } },
      [`POST ${API}/Contacts/${g(21)}`]: { body: { Contacts: [{ ContactID: g(21), Name: 'Kunde', EmailAddress: 'ny@eksempel.test' }] } },
    });
    const result = await gw.callTool('update_contact', { contactId: g(21), emailAddress: 'ny@eksempel.test', street: { city: 'Aarhus' } });
    expect(result.structuredContent).toMatchObject({ before: { EmailAddress: 'gammel@eksempel.test', Addresses: null } });
    expect(calls()[1]!.body).toEqual({
      Contacts: [
        {
          ContactID: g(21),
          EmailAddress: 'ny@eksempel.test',
          Addresses: [{ AddressType: 'STREET', AddressLine1: '', AddressLine2: '', City: 'Aarhus', PostalCode: '', Country: '', AttentionTo: '' }],
        },
      ],
    });
  });

  it('keeps the item code on a change, as Xero needs it', async () => {
    const { gw, calls } = fake({
      [`GET ${API}/Items/${g(22)}`]: { body: { Items: [{ ItemID: g(22), Code: 'KAFFE', Name: 'Kaffe' }] } },
      [`POST ${API}/Items/${g(22)}`]: { body: { Items: [{ ItemID: g(22), Code: 'KAFFE', Name: 'Kaffe' }] } },
    });
    await gw.callTool('update_item', { itemId: g(22), sales: { unitPrice: 60 } });
    expect(calls()[1]!.body).toEqual({ Items: [{ ItemID: g(22), Code: 'KAFFE', SalesDetails: { UnitPrice: 60 } }] });
  });

  it('attaches a file as its raw bytes with its type, and refuses bad base64 or a mismatched extension', async () => {
    const { gw, calls, fetchImpl } = fake({
      [`PUT ${API}/Invoices/${g(3)}/Attachments/kvittering%201.pdf`]: {
        body: { Attachments: [{ AttachmentID: g(30), FileName: 'kvittering 1.pdf', MimeType: 'application/pdf', ContentLength: 9 }] },
      },
    });
    const pdf = Buffer.from('%PDF-1.4\n').toString('base64');
    const result = await gw.callTool('attach_file', {
      recordType: 'Invoices',
      recordId: g(3),
      fileName: 'kvittering 1.pdf',
      contentType: 'application/pdf',
      contentBase64: pdf,
      includeOnline: true,
    });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    const call = calls()[0]!;
    expect(call.headers['Content-Type']).toBe('application/pdf');
    expect(Buffer.from(call.body as Uint8Array).toString()).toBe('%PDF-1.4\n');
    expect(new URL(call.url).searchParams.get('IncludeOnline')).toBe('true');
    expect(call.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);

    expect((await gw.callTool('attach_file', { recordType: 'Invoices', recordId: g(3), fileName: 'a.pdf', contentType: 'application/pdf', contentBase64: 'not base64!' })).isError).toBe(true);
    expect((await gw.callTool('attach_file', { recordType: 'Invoices', recordId: g(3), fileName: 'a.exe', contentType: 'application/pdf', contentBase64: pdf })).isError).toBe(true);
    expect((await gw.callTool('attach_file', { recordType: 'Invoices', recordId: g(3), fileName: '../a.pdf', contentType: 'application/pdf', contentBase64: pdf })).isError).toBe(true);
    expect((await gw.callTool('attach_file', { recordType: 'Accounts', recordId: g(3), fileName: 'a.pdf', contentType: 'application/pdf', contentBase64: pdf })).isError).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('policy and the host log', () => {
  it('refuses every write when writes are off, without sending anything', async () => {
    const { gw, fetchImpl } = fake({}, {});
    for (const entry of xeroToolCatalog.filter(tool => tool.riskLevel !== 'read')) {
      expect((await gw.callTool(entry.name, {})).isError, entry.name).toBe(true);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('resolves a change to ids, dates, kinds and counts only, never names, amounts or texts', () => {
    const resolution = resolveXeroChange('create_invoice', {
      type: 'ACCREC',
      contactId: g(21),
      date: '2026-11-20',
      reference: 'Kunde Jensen, CPR 010190-1234',
      lines: [{ description: 'Hemmelig tekst', unitAmount: 999 }],
    });
    expect(resolution).toEqual({
      ok: true,
      change: {
        tool: 'create_invoice',
        action: 'create',
        record: 'invoice',
        movesMoney: false,
        requiresConfirmation: false,
        values: { type: 'ACCREC', contactId: g(21), date: '2026-11-20', lines: 1 },
      },
    });
    const update = resolveXeroChange('update_contact', { contactId: g(21), name: 'Ny Navn', emailAddress: 'a@b.test' });
    expect(update.ok && update.change.values).toEqual({ contactId: g(21), fields: 'emailAddress,name' });
    expect(resolveXeroChange('list_invoices', {}).ok).toBe(false);
    expect(xeroToolCatalog.every(tool => tool.requiresConfirmation === false)).toBe(true);
    expect(xeroToolCatalog.filter(tool => tool.change).every(tool => tool.change!.movesMoney === false)).toBe(true);
  });
});
