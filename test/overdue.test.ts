// overdue_by_customer: the overdue sales invoices summed per customer, in a fixed form (outputSchema). The sums are
// made in whole cents, the age brackets count each invoice by its own due date, an invoice in another currency is
// only counted, and every answer fits the form.
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { xeroGatewayTools, xeroToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import type { QueryValue, UpstreamClient } from '../src/xero/client.js';
import {
  OVERDUE_OUTPUT_SCHEMA,
  OVERDUE_PAGE_SIZE,
  OVERDUE_PAGES,
  overdueByCustomer,
  overdueInvoices,
  timeZoneOf,
  todayIn,
  XERO_TIME_ZONES,
} from '../src/xero/overdue.js';
import { API, connect, g, gateway } from './helpers.js';

const TODAY = '2026-12-14';

/** A date as Xero's JSON writes it (midnight UTC). */
const xd = (date: string) => `/Date(${Date.parse(`${date}T00:00:00Z`)}+0000)/`;

/** An invoice as clean() gives it on: dates already YYYY-MM-DD. */
function invoice(contact: number | null, amountDue: number, dueDate: string | null, extra: Record<string, unknown> = {}) {
  return {
    Type: 'ACCREC',
    Status: 'AUTHORISED',
    InvoiceNumber: 'INV-0001',
    Reference: 'Hemmelig reference',
    Contact: contact === null ? { Name: 'Uden id' } : { ContactID: g(contact), Name: `Kunde ${contact}` },
    CurrencyCode: 'DKK',
    AmountDue: amountDue,
    ...(dueDate === null ? {} : { DueDate: dueDate }),
    ...extra,
  };
}

const options = { today: TODAY, baseCurrency: 'DKK', complete: true, limit: 10 };

function fits(data: unknown): { valid: boolean; errorMessage?: string } {
  return new AjvJsonSchemaValidator().getValidator(OVERDUE_OUTPUT_SCHEMA as never)(data);
}

describe('overdueByCustomer', () => {
  it('sums per customer in whole cents, largest first, with the oldest due date', () => {
    const result = overdueByCustomer(
      [
        invoice(1, 0.1, '2026-12-01'),
        invoice(1, 0.2, '2026-11-01'),
        invoice(2, 3125.555, '2026-12-13'),
        invoice(3, 100, '2026-10-01'),
      ],
      options,
    );
    expect(result.customers).toEqual([
      { customerId: g(2), name: 'Kunde 2', overdueRemainder: 3125.56, invoiceCount: 1, oldestDueDate: '2026-12-13', daysOverdue: 1 },
      { customerId: g(3), name: 'Kunde 3', overdueRemainder: 100, invoiceCount: 1, oldestDueDate: '2026-10-01', daysOverdue: 74 },
      { customerId: g(1), name: 'Kunde 1', overdueRemainder: 0.3, invoiceCount: 2, oldestDueDate: '2026-11-01', daysOverdue: 43 },
    ]);
    expect(result.totals).toEqual({ overdueRemainder: 3225.86, invoiceCount: 4, customerCount: 3 });
    expect(fits(result).valid).toBe(true);
  });

  it('counts each invoice in its own age bracket, at the edges too', () => {
    const due = (days: number) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const result = overdueByCustomer(
      [1, 30, 31, 60, 61, 90, 91, 400].map(days => invoice(1, 10, due(days))),
      options,
    );
    expect(result.byAge).toEqual([
      { fromDays: 1, toDays: 30, overdueRemainder: 20, invoiceCount: 2 },
      { fromDays: 31, toDays: 60, overdueRemainder: 20, invoiceCount: 2 },
      { fromDays: 61, toDays: 90, overdueRemainder: 20, invoiceCount: 2 },
      { fromDays: 91, toDays: null, overdueRemainder: 20, invoiceCount: 2 },
    ]);
    expect(result.ageUnknown).toEqual({ overdueRemainder: 0, invoiceCount: 0 });
    expect(result.customers[0]).toMatchObject({ oldestDueDate: due(400), daysOverdue: 400 });
  });

  it('leaves invoices in another currency out of every sum, and only counts them', () => {
    const result = overdueByCustomer(
      [invoice(1, 500, '2026-12-01'), invoice(2, 900, '2026-12-01', { CurrencyCode: 'EUR', CurrencyRate: 0.134 }), invoice(3, 50, '2026-12-01', { CurrencyCode: undefined })],
      options,
    );
    expect(result.notInBaseCurrency).toBe(2);
    expect(result.totals).toEqual({ overdueRemainder: 500, invoiceCount: 1, customerCount: 1 });
    expect(result.customers.map(row => row.customerId)).toEqual([g(1)]);
  });

  it('gives currency null and counts every invoice as not in the base currency when Xero gives no base currency', () => {
    const result = overdueByCustomer([invoice(1, 500, '2026-12-01')], { ...options, baseCurrency: null });
    expect(result.currency).toBeNull();
    expect(result.notInBaseCurrency).toBe(1);
    expect(result.totals.invoiceCount).toBe(0);
    expect(fits(result).valid).toBe(true);
  });

  it('skips what is not overdue: bills, drafts, paid, due today or later', () => {
    const result = overdueByCustomer(
      [
        invoice(1, 100, '2026-12-01', { Type: 'ACCPAY' }),
        invoice(1, 100, '2026-12-01', { Status: 'DRAFT' }),
        invoice(1, 0, '2026-12-01'),
        invoice(1, -5, '2026-12-01'),
        invoice(1, 0.001, '2026-12-01'),
        invoice(1, 100, TODAY),
        invoice(1, 100, '2026-12-20'),
        invoice(1, 100, '2026-12-01', { AmountDue: 'many' }),
      ],
      options,
    );
    expect(result.totals).toEqual({ overdueRemainder: 0, invoiceCount: 0, customerCount: 0 });
    expect(result.notInBaseCurrency).toBe(0);
  });

  it('counts an invoice without a due date in ageUnknown, and a contact without an id as one customer without a name', () => {
    const result = overdueByCustomer([invoice(null, 70, null), invoice(null, 30, '2026-12-10')], options);
    expect(result.ageUnknown).toEqual({ overdueRemainder: 70, invoiceCount: 1 });
    expect(result.customers).toEqual([
      { customerId: null, name: null, overdueRemainder: 100, invoiceCount: 2, oldestDueDate: '2026-12-10', daysOverdue: 4 },
    ]);
    const unknown = overdueByCustomer([invoice(null, 70, null)], options);
    expect(unknown.customers[0]).toMatchObject({ oldestDueDate: null, daysOverdue: null });
    expect(fits(unknown).valid).toBe(true);
  });

  it('gives an empty answer in the form', () => {
    const result = overdueByCustomer([], { ...options, complete: false });
    expect(result).toEqual({
      currency: 'DKK',
      asOf: TODAY,
      complete: false,
      notInBaseCurrency: 0,
      totals: { overdueRemainder: 0, invoiceCount: 0, customerCount: 0 },
      byAge: [
        { fromDays: 1, toDays: 30, overdueRemainder: 0, invoiceCount: 0 },
        { fromDays: 31, toDays: 60, overdueRemainder: 0, invoiceCount: 0 },
        { fromDays: 61, toDays: 90, overdueRemainder: 0, invoiceCount: 0 },
        { fromDays: 91, toDays: null, overdueRemainder: 0, invoiceCount: 0 },
      ],
      ageUnknown: { overdueRemainder: 0, invoiceCount: 0 },
      customers: [],
    });
    expect(fits(result).valid).toBe(true);
  });

  it('lists at most limit customers, with totals for all', () => {
    const result = overdueByCustomer(
      Array.from({ length: 12 }, (_, i) => invoice(i + 1, (i + 1) * 10, '2026-12-01')),
      { ...options, limit: 3 },
    );
    expect(result.customers.map(row => row.overdueRemainder)).toEqual([120, 110, 100]);
    expect(result.totals).toEqual({ overdueRemainder: 780, invoiceCount: 12, customerCount: 12 });
  });

  it('refuses extra fields in the form', () => {
    const result = overdueByCustomer([invoice(1, 10, '2026-12-01')], options) as unknown as Record<string, unknown>;
    expect(fits({ ...result, extra: 1 }).valid).toBe(false);
    const customers = result.customers as Array<Record<string, unknown>>;
    expect(fits({ ...result, customers: [{ ...customers[0], invoiceNumber: 'INV-1' }] }).valid).toBe(false);
  });
});

describe('overdueInvoices', () => {
  function pagedClient(pages: number, pageCount?: number) {
    const calls: Array<Record<string, QueryValue>> = [];
    const client = {
      tenantId: g(1),
      get: async (_path: string, query: Record<string, QueryValue> = {}) => {
        calls.push(query);
        const page = Number(query.page);
        const rows = page <= pages ? Array.from({ length: page < pages ? OVERDUE_PAGE_SIZE : 3 }, () => ({ InvoiceID: g(page) })) : [];
        return { Invoices: rows, ...(pageCount === undefined ? {} : { pagination: { page, pageSize: OVERDUE_PAGE_SIZE, pageCount, itemCount: 0 } }) };
      },
    } as unknown as UpstreamClient;
    return { client, calls };
  }

  it('asks Xero for approved sales invoices with something left, due before today, a page at a time', async () => {
    const { client, calls } = pagedClient(2);
    const { invoices, complete } = await overdueInvoices(client, TODAY);
    expect(complete).toBe(true);
    expect(invoices).toHaveLength(OVERDUE_PAGE_SIZE + 3);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      where: 'Type=="ACCREC" AND AmountDue>0 AND DueDate<DateTime(2026, 12, 14)',
      Statuses: ['AUTHORISED'],
      summaryOnly: true,
      page: 1,
      pageSize: OVERDUE_PAGE_SIZE,
    });
  });

  it('stops at the page count Xero gives', async () => {
    const { client, calls } = pagedClient(OVERDUE_PAGES + 5, 1);
    expect((await overdueInvoices(client, TODAY)).complete).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('says complete: false when there are more pages than one call reads', async () => {
    const { client, calls } = pagedClient(OVERDUE_PAGES + 1);
    const { invoices, complete } = await overdueInvoices(client, TODAY);
    expect(complete).toBe(false);
    expect(calls).toHaveLength(OVERDUE_PAGES);
    expect(invoices).toHaveLength(OVERDUE_PAGES * OVERDUE_PAGE_SIZE);
  });
});

describe('the organisation time zone', () => {
  it('maps Xero\'s zone names, and falls back to Europe/Copenhagen', () => {
    expect(timeZoneOf('ROMANCESTANDARDTIME')).toBe('Europe/Copenhagen');
    expect(timeZoneOf('NEWZEALANDSTANDARDTIME')).toBe('Pacific/Auckland');
    expect(timeZoneOf('SOMEWHERESTANDARDTIME')).toBe('Europe/Copenhagen');
    expect(timeZoneOf(undefined)).toBe('Europe/Copenhagen');
    expect(timeZoneOf('USMOUNTAINSTANDARDTIME')).toBe('America/Phoenix');
    expect(timeZoneOf('UTC+12')).toBe('Etc/GMT-12');
    expect(timeZoneOf('CENTRALSTANDARDTIME(MEXICO)')).toBe('America/Mexico_City');
    expect(todayIn(timeZoneOf('USMOUNTAINSTANDARDTIME'), new Date('2026-12-14T01:00:00Z'))).toBe('2026-12-13');
    const now = new Date('2026-12-14T12:30:00Z');
    expect(todayIn('Pacific/Auckland', now)).toBe('2026-12-15');
    expect(todayIn('Europe/Copenhagen', now)).toBe('2026-12-14');
  });
});

it('knows every time zone Xero lists, each a valid IANA name', () => {
  expect(Object.keys(XERO_TIME_ZONES)).toHaveLength(141);
  for (const zone of Object.values(XERO_TIME_ZONES)) {
    expect(() => new Intl.DateTimeFormat('en', { timeZone: zone })).not.toThrow();
  }
});

describe('overdue_by_customer on the gateway', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is a read-only tool with the fixed form, and answers in it', async () => {
    const definition = xeroGatewayTools.find(tool => tool.name === 'overdue_by_customer')!;
    expect(definition.riskLevel).toBe('read');
    expect(definition.enabledByDefault).toBe(true);
    expect(definition.outputSchema).toEqual(OVERDUE_OUTPUT_SCHEMA);
    expect(xeroToolCatalog.find(entry => entry.name === 'overdue_by_customer')?.upstream).toEqual([
      { access: 'read', method: 'GET', path: '/api.xro/2.0/Organisation' },
      { access: 'read', method: 'GET', path: '/api.xro/2.0/Invoices' },
    ]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T09:00:00Z'));
    const { gw, fetchImpl } = gateway({
      [`GET ${API}/Organisation`]: { body: { Organisations: [{ Name: 'Testfirma', BaseCurrency: 'DKK', Timezone: 'ROMANCESTANDARDTIME', Addresses: [{ AddressLine1: 'Eksempelvej 1' }] }] } },
      [`GET ${API}/Invoices`]: {
        body: {
          pagination: { page: 1, pageSize: OVERDUE_PAGE_SIZE, pageCount: 1, itemCount: 3 },
          Invoices: [
            { ...invoice(1, 1250.5, null), DueDate: xd('2026-11-30'), Date: xd('2026-11-01') },
            { ...invoice(1, 249.5, null), DueDate: xd('2026-08-01'), Date: xd('2026-07-01') },
            { ...invoice(2, 800, null), CurrencyCode: 'EUR', DueDate: xd('2026-12-01') },
          ],
        },
      },
    });
    const result = await gw.callTool('overdue_by_customer', { limit: 5 });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as GatewayJsonObject;
    const checked = new AjvJsonSchemaValidator().getValidator(definition.outputSchema as never)(data);
    expect(checked.errorMessage).toBeUndefined();
    expect(checked.valid).toBe(true);
    expect(data).toMatchObject({
      currency: 'DKK',
      asOf: '2026-12-14',
      complete: true,
      notInBaseCurrency: 1,
      totals: { overdueRemainder: 1500, invoiceCount: 2, customerCount: 1 },
      customers: [{ customerId: g(1), name: 'Kunde 1', overdueRemainder: 1500, invoiceCount: 2, oldestDueDate: '2026-08-01', daysOverdue: 135 }],
    });
    // The text holds the same data after the summary; nothing of the invoices themselves leaves.
    const text = result.content[0]!.text;
    expect(JSON.parse(text.slice(text.indexOf('\n\n') + 2))).toEqual(data);
    expect(text).not.toContain('INV-0001');
    expect(text).not.toContain('Hemmelig');
    expect(text).not.toContain('Eksempelvej');
    expect(fetchImpl.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('refuses a limit out of range', async () => {
    const { gw } = gateway();
    expect((await gw.callTool('overdue_by_customer', { limit: 51 })).isError).toBe(true);
    expect((await gw.callTool('overdue_by_customer', { limit: 0 })).isError).toBe(true);
  });
});

describe('overdue_by_customer over MCP', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lists the fixed form and answers with structuredContent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-14T09:00:00Z'));
    const { mcpClient } = await connect({
      [`GET ${API}/Organisation`]: { body: { Organisations: [{ BaseCurrency: 'DKK', Timezone: 'ROMANCESTANDARDTIME' }] } },
      [`GET ${API}/Invoices`]: {
        body: {
          pagination: { page: 1, pageSize: OVERDUE_PAGE_SIZE, pageCount: 1, itemCount: 1 },
          Invoices: [{ ...invoice(1, 1250.5, null), DueDate: xd('2026-11-30') }],
        },
      },
    });
    const listed = (await mcpClient.listTools()).tools.find(tool => tool.name === 'xero_overdue_by_customer')!;
    expect(listed.outputSchema?.type).toBe('object');
    expect(Object.keys(listed.outputSchema?.properties ?? {}).sort()).toEqual(Object.keys(OVERDUE_OUTPUT_SCHEMA.properties).sort());
    const result = await mcpClient.callTool({ name: 'xero_overdue_by_customer', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      currency: 'DKK',
      asOf: '2026-12-14',
      totals: { overdueRemainder: 1250.5, invoiceCount: 1, customerCount: 1 },
      customers: [{ customerId: g(1), name: 'Kunde 1', overdueRemainder: 1250.5, oldestDueDate: '2026-11-30', daysOverdue: 14 }],
    });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    expect(JSON.parse(text)).toEqual(result.structuredContent);
  });
});
