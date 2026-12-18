import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, XeroClient } from '../src/xero/client.js';
import { createXeroGateway, xeroGatewayTools, xeroToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { XERO_TOOLS, pseudonym } from '../src/tools/xero.js';
import { accessTokenFor, rotatedFor, BASE, CLIENT_ID, CLIENT_SECRET, TOKEN_URL, auditLines, connect, stubFetch, texts, testGateway, testClient, withToken, CONTACT_CREATED, API, TENANT, g } from './helpers.js';

const originalEnv = { ...process.env };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'xero-mcp-'));
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('XERO_')) {
      delete process.env[name];
    }
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(dir, { recursive: true, force: true });
});

/** Placeholder credentials, built at runtime: long enough to be redacted by value. */
const fakeKey = (label: string) => `${label}-${'x'.repeat(12)}`;
// Keys with no piece of six characters in common: the redactor also removes any such piece of its own key.
const KEY_A = 'omega-0123456789-kq'; // gitleaks:allow (a test value, not a key)
const KEY_B = 'bravo-zyxwvutsrq-MP';
const ENV_KEY = 'envkey-ABCDEFGHIJ-77'; // gitleaks:allow (a test value, not a key)

/** Upstream that answers every request with an error body echoing `echo`. */
function echoingFetch(echo: string) {
  return vi.fn(
    async () =>
      new Response(`upstream rejected credentials ${echo}`, { status: 400, headers: { 'content-type': 'text/plain' } }),
  ) as unknown as typeof fetch;
}

function headersOf(init?: RequestInit): Record<string, string> {
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('explicit gateway credentials', () => {
  const base = { tenantId: TENANT, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
  it('requires the tenant, the client id and secret and the refresh token, and ignores the environment', () => {
    process.env.XERO_TENANT_ID = TENANT;
    process.env.XERO_CLIENT_ID = CLIENT_ID;
    process.env.XERO_CLIENT_SECRET = CLIENT_SECRET;
    process.env.XERO_REFRESH_TOKEN = ENV_KEY;

    expect(() => createXeroGateway({ ...base } as never)).toThrow(/requires options\.refreshToken/);
    expect(() => createXeroGateway({ ...base, refreshToken: '  ' })).toThrow(/requires options\.refreshToken/);
    expect(() => createXeroGateway({ ...base, clientSecret: '', refreshToken: KEY_A })).toThrow(/requires options\.clientSecret/);
    expect(() => createXeroGateway({ ...base, clientId: undefined, refreshToken: KEY_A } as never)).toThrow(/requires options\.clientId/);
    expect(() => createXeroGateway({ ...base, clientId: 'with space', refreshToken: KEY_A })).toThrow(/requires options\.clientId/);
    expect(() => createXeroGateway({ ...base, clientId: 'with:colon', refreshToken: KEY_A })).toThrow(/requires options\.clientId/);
    expect(() => createXeroGateway({ ...base, tenantId: '12345', refreshToken: KEY_A })).toThrow(/requires options\.tenantId/);
    expect(() => createXeroGateway({ ...base, tenantId: undefined, refreshToken: KEY_A } as never)).toThrow(/requires options\.tenantId/);
    expect(() => createXeroGateway({ ...base, refreshToken: CLIENT_SECRET })).toThrow();
    expect(() => createXeroGateway(undefined as never)).toThrow(/requires options\.clientSecret/);
  });

  it('names the instance’s own tenant on every API request, and none on the connections list', async () => {
    const fetchImpl = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith('/connections') ? Response.json([{ tenantId: TENANT }]) : Response.json({ Organisations: [{ Name: 'Testfirma' }] }),
    );
    const gw = testGateway({ accessToken: KEY_A, fetchImpl });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: true, organisation: { Name: 'Testfirma' } });
    const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
    expect(headersOf(calls[0]?.[1])['xero-tenant-id']).toBeUndefined();
    expect(headersOf(calls[1]?.[1])['xero-tenant-id']).toBe(TENANT);
    // No tool takes a tenant: an argument naming one is refused before anything is sent.
    expect((await gw.callTool('list_invoices', { tenantId: g(99) })).isError).toBe(true);
    expect(xeroGatewayTools.some(tool => 'tenantId' in ((tool.inputSchema.properties as object | undefined) ?? {}))).toBe(false);
  });

  it('gives a reason when the organization is no longer connected, without naming the others', async () => {
    const fetchImpl = vi.fn(async () => Response.json([{ tenantId: g(98), tenantName: 'Et andet firma' }]));
    const result = await testGateway({ accessToken: KEY_A, fetchImpl }).callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'organisation_not_connected', otherOrganisations: 1 });
    expect(JSON.stringify(result)).not.toContain('Et andet firma');
  });

  it('gives a reason when Xero refuses the refresh token', async () => {
    const fetchImpl = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as typeof fetch;
    const gw = createXeroGateway({ ...base, refreshToken: KEY_A, fetchImpl });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'access_refused', httpStatus: 400 });
    expect(JSON.stringify(result)).not.toContain('invalid_grant');
  });

  it('hands the host each new refresh token, as Xero rotates them', async () => {
    const saved: string[] = [];
    const fetchImpl = stubFetch({ [`GET ${API}/Items/${g(12)}`]: { body: { Items: [{ ItemID: g(12) }] } } });
    const gw = createXeroGateway({ ...base, refreshToken: KEY_A, fetchImpl: withToken(fetchImpl), onRefreshToken: token => void saved.push(token) });
    await gw.callTool('get_item', { itemId: g(12) });
    expect(saved).toEqual([rotatedFor(KEY_A)]);
  });

  it('never reads credential variables from process.env, even when they are set', async () => {
    const reads = new Set<string>();
    const env = {
      ...process.env,
      XERO_TENANT_ID: '0000bbbb-0000-4000-8000-00000000abcd',
      XERO_CLIENT_ID: 'env-client',
      XERO_CLIENT_SECRET: 'env-secret-0123456789', // gitleaks:allow (a test value, not a key)
      XERO_REFRESH_TOKEN: ENV_KEY,
      XERO_BASE_URL: BASE,
    };
    process.env = new Proxy(env, {
      get(target, property, receiver) {
        if (typeof property === 'string') {
          reads.add(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    expect(() => createXeroGateway({ clientId: CLIENT_ID } as never)).toThrow(/requires options.clientSecret/);

    const fetchImpl = stubFetch({ [`GET ${API}/Items/${g(12)}`]: { body: { Items: [{ ItemID: g(12)  }] } } });
    const gw = createXeroGateway({ ...base, refreshToken: KEY_A, fetchImpl: withToken(fetchImpl) });
    const result = await gw.callTool('get_item', { itemId: g(12) });
    expect(result.isError).toBeUndefined();
    expect(headersOf(fetchImpl.mock.calls[0]?.[1])[API_KEY_HEADER]).toBe(`Bearer ${accessTokenFor(KEY_A)}`);

    for (const name of [
      'XERO_TENANT_ID',
      'XERO_CLIENT_ID',
      'XERO_CLIENT_SECRET',
      'XERO_REFRESH_TOKEN',
      'XERO_BASE_URL',
      'XERO_TOKEN_URL',
    ]) {
      expect(reads.has(name), name).toBe(false);
    }
  });

  it('still reads credentials from the environment in the standalone client', async () => {
    process.env.XERO_TENANT_ID = TENANT;
    process.env.XERO_CLIENT_ID = 'env-client';
    process.env.XERO_CLIENT_SECRET = 'env-secret-0123456789'; // gitleaks:allow (a test value, not a key)
    process.env.XERO_REFRESH_TOKEN = ENV_KEY;
    const token = vi.fn(async (_input: unknown, init?: RequestInit) => {
      expect(String(init?.body)).toBe(`grant_type=refresh_token&refresh_token=${ENV_KEY}`);
      // The app's client id and secret go as Basic credentials, never in the body.
      expect((init?.headers as Record<string, string>).Authorization).toBe(
        `Basic ${Buffer.from('env-client:env-secret-0123456789').toString('base64')}`,
      );
      return Response.json({ access_token: accessTokenFor(ENV_KEY), expires_in: 1800 });
    });
    const api = vi.fn(async () => Response.json({}));
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === TOKEN_URL ? token(input, init) : api()) as typeof fetch;
    await new XeroClient({ fetchImpl }).get(`/api.xro/2.0/Items/${g(1)}`);
    expect(token).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledTimes(1);
  });
});

describe('per-instance redaction', () => {
  it('redacts each instance’s own key in its tool results', async () => {
    const a = testGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: echoingFetch(KEY_A) });
    const b = testGateway({ accessToken: KEY_B, baseUrl: BASE, fetchImpl: echoingFetch(KEY_B) });

    const resultA = texts(await a.callTool('get_item', { itemId: g(12) })).join(' ');
    const resultB = texts(await b.callTool('get_item', { itemId: g(12) })).join(' ');
    // The echoing error body is never read into the result; the key is not there in any form.
    expect(resultA).not.toContain(KEY_A);
    expect(resultB).not.toContain(KEY_B);
  });

  it('keeps redactors separate: an instance holds only its own secrets', () => {
    const a = testClient({ accessToken: KEY_A, baseUrl: BASE, credentialEnv: {} });
    const b = testClient({ accessToken: KEY_B, baseUrl: BASE, credentialEnv: {} });
    expect(a.redactor.hasSecret(KEY_A)).toBe(true);
    expect(a.redactor.hasSecret(KEY_B)).toBe(false);
    expect(b.redactor.hasSecret(KEY_B)).toBe(true);
    expect(b.redactor.hasSecret(KEY_A)).toBe(false);
    // B neither knows nor needs A's key: its text is only redacted for its own.
    expect(b.redactor.redact(`a=${KEY_A} b ${KEY_B}`)).toBe(`a=${KEY_A} b ‹redacted›`);
  });

  it('does not accumulate keys of earlier instances', () => {
    for (let index = 0; index < 200; index += 1) {
      testGateway({ accessToken: `short-lived-key-${index}`, baseUrl: BASE });
    }
    const fresh = testClient({ accessToken: KEY_A, baseUrl: BASE, credentialEnv: {} });
    expect(fresh.redactor.redact('short-lived-key-7')).toBe('short-lived-key-7');
  });

  it('redacts audit records with the key of the instance that ran the call', async () => {
    process.env.XERO_AUDIT_LOG = join(dir, 'audit.jsonl');
    const failing = (key: string) =>
      vi.fn(async () => {
        throw new TypeError(`connection refused while sending ${key}`);
      }) as unknown as typeof fetch;
    const a = testGateway({ accessToken: KEY_A, baseUrl: BASE, fetchImpl: failing(KEY_A), maxAttempts: 1 });
    const b = testGateway({ accessToken: KEY_B, baseUrl: BASE, fetchImpl: failing(KEY_B), maxAttempts: 1 });
    await a.callTool('get_item', { itemId: g(12) }, { requestId: 'a' });
    await b.callTool('get_item', { itemId: g(12) }, { requestId: 'b' });

    const errors = auditLines(process.env.XERO_AUDIT_LOG).filter(line => line.action === 'error');
    expect(errors.map(line => line.requestId)).toEqual([pseudonym('a'), pseudonym('b')]);
    const log = JSON.stringify(errors);
    expect(log).not.toContain(KEY_A);
    expect(log).not.toContain(KEY_B);
  });

  it('redacts with the server client’s key on the MCP path', async () => {
    const tool = XERO_TOOLS.find(t => t.name === 'xero_get_item')!;
    const original = tool.handler;
    tool.handler = async () => {
      throw new Error('failed with test-api-key-0001');
    };
    try {
      const { mcpClient } = await connect();
      const result = await mcpClient.callTool({ name: 'xero_get_item', arguments: { itemId: g(12) } });
      // The server client's refresh token, whole.
      expect(texts(result).join(' ')).not.toContain('test-api-key-0001');
    } finally {
      tool.handler = original;
    }
  });

  it('lets a dropped instance and its key be garbage collected', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    let gateway: ReturnType<typeof createXeroGateway> | undefined = testGateway({
      accessToken: fakeKey('collectable'),
      baseUrl: BASE,
    });
    const ref = new WeakRef(gateway);
    gateway = undefined;
    for (let attempt = 0; attempt < 10 && ref.deref(); attempt += 1) {
      await new Promise(resolve => setImmediate(resolve));
      gc();
    }
    expect(ref.deref()).toBeUndefined();
  });
});

/** An approved invoice and credit note in catalogFetch; every other document is a draft. */
const BOOKED = g(7);
/** The GUID a created record gets in catalogFetch. */
const CREATED = g(3);
/** Records read back after they are made, by the name of the path segment. */
const READ_BACK: Record<string, string> = {};

const line = { description: 'Rådgivning', quantity: 2, unitAmount: 1000, accountCode: '200' };

/** Sample input per tool, used to check each tool's declared upstream requests. */
const SAMPLE_INPUTS: Record<string, GatewayJsonObject> = {
  check_connection: {},
  get_organisation: {},
  list_contacts: { search: 'Hansen', kind: 'customer' },
  get_contact: { contactId: g(21) },
  create_contact: { name: 'Ny kunde' },
  update_contact: { contactId: g(21), emailAddress: 'kontakt@eksempel.test' },
  list_invoices: { type: 'ACCREC', from: '2026-01-01', to: '2026-03-31', statuses: ['AUTHORISED'] },
  get_invoice: { invoiceId: g(3) },
  create_invoice: { type: 'ACCREC', contactId: g(21), lines: [line] },
  create_invoice_draft: { contactId: g(21), lines: [line] },
  update_invoice: { invoiceId: g(3), reference: 'Ny reference' },
  approve_invoice: { invoiceId: g(3) },
  delete_invoice_draft: { invoiceId: g(3) },
  send_invoice: { invoiceId: BOOKED },
  list_credit_notes: { type: 'ACCRECCREDIT' },
  get_credit_note: { creditNoteId: g(8) },
  create_credit_note: { type: 'ACCRECCREDIT', contactId: g(21), lines: [line] },
  update_credit_note: { creditNoteId: g(8), reference: 'Ny reference' },
  approve_credit_note: { creditNoteId: g(8) },
  delete_credit_note_draft: { creditNoteId: g(8) },
  allocate_credit_note: { creditNoteId: BOOKED, invoiceId: BOOKED, amount: 100 },
  list_payments: { from: '2026-01-01', to: '2026-03-31' },
  get_payment: { paymentId: g(12) },
  register_payment: { invoiceId: BOOKED, accountCode: '090', date: '2026-11-20', amount: 1250 },
  list_bank_transactions: { type: 'SPEND' },
  get_bank_transaction: { bankTransactionId: g(13) },
  list_accounts: { bankAccountsOnly: true },
  list_tax_rates: {},
  list_tracking_categories: {},
  list_items: {},
  get_item: { itemId: g(21) },
  create_item: { code: 'KAFFE', name: 'Kaffe', sales: { unitPrice: 50, accountCode: '200' } },
  update_item: { itemId: g(22), sales: { unitPrice: 60 } },
  list_quotes: { status: 'DRAFT' },
  get_quote: { quoteId: g(9) },
  create_quote: { contactId: g(21), date: '2026-11-20', lines: [line] },
  update_quote: { quoteId: g(9), title: 'Montering' },
  delete_quote_draft: { quoteId: g(9) },
  list_purchase_orders: { status: 'DRAFT' },
  get_purchase_order: { purchaseOrderId: g(10) },
  create_purchase_order: { contactId: g(21), lines: [line] },
  update_purchase_order: { purchaseOrderId: g(10), reference: 'PO 1' },
  approve_purchase_order: { purchaseOrderId: g(10) },
  delete_purchase_order_draft: { purchaseOrderId: g(10) },
  list_manual_journals: { status: 'DRAFT' },
  get_manual_journal: { manualJournalId: g(11) },
  create_manual_journal: {
    narration: 'Periodisering',
    lines: [
      { lineAmount: 100, accountCode: '400' },
      { lineAmount: -100, accountCode: '800' },
    ],
  },
  update_manual_journal: { manualJournalId: g(11), narration: 'Ny tekst' },
  post_manual_journal: { manualJournalId: g(11) },
  delete_manual_journal_draft: { manualJournalId: g(11) },
  list_attachments: { recordType: 'Invoices', recordId: g(3) },
  get_attachment: { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) },
  attach_file: { recordType: 'Invoices', recordId: g(3), fileName: 'kvittering.pdf', contentType: 'application/pdf', contentBase64: 'JVBERi0xLjQK' },
  get_balance_sheet: { date: '2026-10-31' },
  get_profit_and_loss: { from: '2026-01-01', to: '2026-10-31' },
  get_trial_balance: { date: '2026-10-31' },
  get_aged_receivables: { contactId: g(21) },
  get_aged_payables: { contactId: g(21) },
  overdue_by_customer: { limit: 5 },
};

/** The id field of each collection's records. */
const ID_KEYS: Record<string, string> = {
  Invoices: 'InvoiceID',
  CreditNotes: 'CreditNoteID',
  Contacts: 'ContactID',
  Items: 'ItemID',
  Payments: 'PaymentID',
  BankTransactions: 'BankTransactionID',
  Quotes: 'QuoteID',
  PurchaseOrders: 'PurchaseOrderID',
  ManualJournals: 'ManualJournalID',
};

/** The record catalogFetch keeps for a collection and an id: approved when the id is BOOKED, else a draft. */
function recordFor(collection: string, id: string): Record<string, unknown> {
  const status = id === BOOKED ? 'AUTHORISED' : 'DRAFT';
  return {
    [ID_KEYS[collection] ?? 'ID']: id,
    Status: status,
    Type: collection === 'Invoices' ? 'ACCREC' : collection === 'CreditNotes' ? 'ACCRECCREDIT' : undefined,
    Contact: { ContactID: g(21) },
    Date: '/Date(1763596800000+0000)/',
    Narration: 'Tekst',
    Code: 'KAFFE',
  };
}

/** Answers that let every tool run to its end: the record asked for, an empty list, a draft for contact 21. */
async function catalogFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input)).pathname;
  const method = init?.method ?? 'GET';
  if (path === '/connections') return Response.json([{ tenantId: TENANT, tenantType: 'ORGANISATION', tenantName: 'Testfirma' }]);
  const rest = path.replace(/^\/api\.xro\/2\.0/, '');
  if (rest === '/Organisation') return Response.json({ Organisations: [{ Name: 'Testfirma', CountryCode: 'DK', BaseCurrency: 'DKK' }] });
  if (rest.startsWith('/Reports/')) return Response.json({ Reports: [{ ReportID: rest.slice(9), Rows: [] }] });
  if (/\/Attachments(\/[^/]+)?$/.test(rest)) return Response.json({ Attachments: [{ AttachmentID: g(30), FileName: 'kvittering.pdf' }] });
  if (rest.endsWith('/Email')) return new Response(null, { status: 204 });
  if (rest.endsWith('/Allocations')) return Response.json({ Allocations: [{ Amount: 100, Date: '/Date(1763596800000+0000)/' }] });
  const record = /^\/(\w+)\/([0-9a-f-]{36})$/.exec(rest);
  if (record) {
    const [, collection, id] = record as unknown as [string, string, string];
    const sent = method === 'POST' ? ((JSON.parse(String(init?.body)) as Record<string, Array<Record<string, unknown>>>)[collection]?.[0] ?? {}) : {};
    return Response.json({ [collection]: [{ ...recordFor(collection, id), ...sent }] });
  }
  const list = /^\/(\w+)$/.exec(rest);
  if (list && method === 'PUT') {
    const collection = list[1] as string;
    const sent = (JSON.parse(String(init?.body)) as Record<string, Array<Record<string, unknown>>>)[collection]?.[0] ?? {};
    return Response.json({ [collection]: [{ ...sent, [ID_KEYS[collection] ?? 'ID']: CREATED }] });
  }
  if (list) return Response.json({ [list[1] as string]: [] });
  return Response.json({}, { status: 404 });
}

describe('tool catalog', () => {
  it('lists every registered tool, matching the gateway definitions', async () => {
    expect(xeroToolCatalog.map(entry => entry.name)).toEqual(xeroGatewayTools.map(tool => tool.name));
    for (const entry of xeroToolCatalog) {
      const { upstream, broad, requiresConfirmation, change, ...definition } = entry;
      expect(typeof requiresConfirmation).toBe('boolean');
      expect(change === undefined).toBe(entry.riskLevel === 'read');
      if (requiresConfirmation) expect(entry.riskLevel).toBe('write');
      expect(typeof broad).toBe('boolean');
      if (broad) expect(entry.riskLevel).toBe('read');
      expect(definition).toEqual(xeroGatewayTools.find(tool => tool.name === entry.name));
      expect(upstream.length).toBeGreaterThan(0);
      for (const operation of upstream) {
        expect(operation.access === 'read' ? operation.method === 'GET' : true).toBe(true);
        if (entry.riskLevel === 'read') {
          expect(operation.access).toBe('read');
        }
      }
    }

    const { mcpClient } = await connect();
    const { tools } = await mcpClient.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual(
      xeroToolCatalog.map(entry => `xero_${entry.name}`).sort(),
    );
    for (const tool of tools) {
      const entry = xeroToolCatalog.find(e => `xero_${e.name}` === tool.name)!;
      expect(entry.title).toBe(tool.title);
      expect(entry.description).toBe(tool.description);
      expect(Object.keys(entry.inputSchema.properties as object).sort()).toEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
      );
    }
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(xeroToolCatalog)).toBe(true);
    const visit = (value: unknown) => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(visit);
      }
    };
    visit(xeroToolCatalog);
    expect(() => {
      (xeroToolCatalog[0] as { name: string }).name = 'changed';
    }).toThrow(TypeError);
  });

  it('declares exactly the upstream requests each tool makes', async () => {
    process.env.XERO_ENABLE_WRITES = 'true';
    for (const entry of xeroToolCatalog) {
      const input = SAMPLE_INPUTS[entry.name];
      expect(input, `sample input for ${entry.name}`).toBeDefined();
      const fetchImpl = vi.fn(catalogFetch);
      // A host with file links, so a tool that shows a file runs to its end.
      const fileLinks = async () => ({ url: 'https://host.test/f/abc', expiresAt: '2026-12-18T12:15:00Z' });
      const gw = testGateway({ accessToken: KEY_A, fetchImpl, fileLinks });
      const result = await gw.callTool(entry.name, input!);
      expect(result.isError, texts(result).join(' ')).toBeUndefined();

      const declared = entry.upstream.map(op => ({
        method: op.method,
        path: op.path.replace(/\{(\w+)\}/g, (_, name: string) =>
          encodeURIComponent(String((input![name] ?? READ_BACK[name] ?? ''))),
        ),
      }));
      const made = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
        method: init.method,
        path: new URL(url).pathname,
      }));
      for (const request of made) {
        expect(declared, `${entry.name} made ${request.method} ${request.path}`).toContainEqual(request);
      }
    }
  });
});
