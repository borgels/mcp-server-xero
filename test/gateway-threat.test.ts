// The rest of the threat model (docs/security.md, "Threat model"), through callTool: a key that is a number and pieces of it in
// numbers, an error while reading a successful body, failures reported inside a successful body, and a result too
// deep to serialise naively. Every result must still be valid JSON.
import { describe, expect, it, vi } from 'vitest';
import { createXeroGateway } from '../src/gateway.js';
import { BASE, CONTACT_CREATED, testGateway, API, TENANT, g } from './helpers.js';

const KEY = `tnnt"a\\kEy-${'Q7'.repeat(10)}-ZZtop-0123456789`;
const DEEP = 20_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const failingBody = (message: string) =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"partial":'));
        controller.error(new Error(message));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

function stub(key: string): typeof fetch {
  return async input => {
    const path = (String(input).split('?')[0] ?? '').slice(BASE.length);
    switch (path) {
      case `/api.xro/2.0/Items/${g(13)}`:
        return json({ Items: [{ ItemID: g(13), Quantity: Number(key), AccountNumber: Number(key.slice(1, 7)), Unit: 'parts'  }] });
      case `/api.xro/2.0/Items/${g(14)}`:
        // The vendor's text and a piece of the key shorter than six characters.
        return failingBody(`Vendor diagnostic ${key.slice(0, 5)}`);
      case `/api.xro/2.0/Items/${g(9)}`:
        return json({
          Items: [
            {
              ItemID: g(9),
              Name: 'ok',
              ValidationErrors: [{ Message: `Vendor diagnostic ${key}` }],
              Warnings: [{ Message: 'Vendor detail' }, { Message: 'Vendor text' }],
            },
          ],
        });
      case `/api.xro/2.0/Items/${g(10)}`:
        return new Response(`{"Items":[{"ItemID":"${g(10)}","extra":${'['.repeat(DEEP)}1${']'.repeat(DEEP)}}]}`, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      default:
        return json({ message: 'no stub' }, 404);
    }
  };
}

describe('the threat model, through callTool', () => {
  it('redacts a numeric key in numbers (a piece of it only in records), and the result stays valid JSON', async () => {
    const key = '1234567890123456';
    const records: unknown[] = [];
    const gw = testGateway({ accessToken: key, baseUrl: BASE, fetchImpl: stub(key), maxAttempts: 1, policy: { audit: r => void records.push(r) } });
    const result = await gw.callTool('get_item', { itemId: g(13) });
    expect(result.isError).toBeUndefined();
    // The number that is only a piece of the key is passed on as it came.
    expect(result.structuredContent).toEqual({ item: { ItemID: g(13), Quantity: '‹redacted›', AccountNumber: 234567, Unit: 'parts' } });
    const serialised = JSON.stringify(result);
    expect(JSON.parse(serialised)).toEqual(result);
    expect(serialised).not.toContain(key);
    expect(JSON.stringify(records)).not.toMatch(/234567|12345678/);
  });

  it('turns an error while reading a successful body into a fixed text, for the host and the audit', async () => {
    const records: unknown[] = [];
    const gw = testGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl: stub(KEY), maxAttempts: 1, policy: { audit: r => void records.push(r) } });
    const result = await gw.callTool('get_item', { itemId: g(14) });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe('The Xero API response could not be read.');
    for (const value of [result, records]) {
      expect(JSON.stringify(value)).not.toContain('Vendor');
      expect(JSON.stringify(value)).not.toContain(JSON.stringify(KEY.slice(0, 5)).slice(1, -1));
    }
  });

  it('reduces failures reported inside a successful body to status-only text', async () => {
    const gw = testGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl: stub(KEY), maxAttempts: 1 });
    const result = await gw.callTool('get_item', { itemId: g(9) });
    // Xero's message lists are reduced to their number: the messages are the vendor's text.
    expect(result.structuredContent).toEqual({ item: { ItemID: g(9), Name: 'ok', ValidationErrorsCount: 1, WarningsCount: 2 } });
    expect(JSON.stringify(result)).not.toContain('Vendor');
  });

  it('answers a very deep result without exhausting the stack', async () => {
    const gw = testGateway({ accessToken: KEY, baseUrl: BASE, fetchImpl: stub(KEY), maxAttempts: 1, maxResponseBytes: 1_000_000 });
    const result = await gw.callTool('get_item', { itemId: g(10) });
    expect(result.isError).toBeUndefined();
    // The deep field is cut off where the cleaning stops (depth 30) and serialises as valid JSON.
    expect((result.structuredContent as { item: { ItemID: string } }).item.ItemID).toBe(g(10));
    expect(JSON.stringify(result).length).toBeLessThan(10_000);
  });
});

describe('round 5 of the threat model, through callTool', () => {
  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
    return out;
  }

  it('refuses a key that overlaps the redaction marker, and redacts one that looks like the old marker', async () => {
    for (const accessToken of ['‹redacted›-0123456789', 'my-redacted-value', 'xx-dacted›-yy']) {
      expect(() => testGateway({ accessToken, baseUrl: BASE }), accessToken).toThrow(/key was refused/);
    }
    const LOOKALIKE = '[REDACTED]-0123456789';
    const records: unknown[] = [];
    const gw = testGateway({
      accessToken: LOOKALIKE,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () => json({ echo: LOOKALIKE, [LOOKALIKE]: 1 }),
      policy: { audit: r => void records.push(r) },
    });
    const result = await gw.callTool('get_item', { itemId: LOOKALIKE }, { caller: LOOKALIKE });
    const text = JSON.stringify([result, records]);
    for (const piece of pieces(LOOKALIKE)) expect(text, piece).not.toContain(piece);
  });

  it('keeps only the number of messages in a successful answer, on reads and on create_contact', async () => {
    const messages = {
      ValidationErrors: [{ Message: 'Vendor diagnostic' }],
      Warnings: [{ Message: 'Vendor message', Detail: { more: 'Vendor' } }],
    };
    const gw = testGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async (_input: unknown, init?: RequestInit) =>
        init?.method === 'PUT'
          ? json({ Contacts: [{ ContactID: g(2), Name: 'n', ...messages }] })
          : json({ Items: [{ ItemID: g(11), Name: 'ok', ...messages }] }),
      policy: { enableWrites: true },
    });
    for (const result of [await gw.callTool('get_item', { itemId: g(11) }), await gw.callTool('create_contact', { name: 'n' })]) {
      expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
      expect(JSON.stringify(result)).not.toMatch(/Vendor|"ValidationErrors"|"Warnings"/);
    }
  });

  it('gives our own text when the body of a failed response cannot be read', async () => {
    const records: unknown[] = [];
    const gw = testGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error(`Vendor diagnostic ${KEY.slice(0, 5)}`));
            },
          }),
          { status: 500, headers: { 'content-type': 'application/json' } },
        ),
      policy: { audit: r => void records.push(r) },
    });
    const result = await gw.callTool('get_item', { itemId: g(11) });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^Xero API request failed with HTTP 500/);
    expect(JSON.stringify([result, records])).not.toContain('Vendor');
  });

  it('redacts an audit sink failure before it reaches stderr', async () => {
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      written.push(String(chunk));
      return true;
    });
    try {
      const gw = testGateway({
        accessToken: KEY,
        baseUrl: BASE,
        maxAttempts: 1,
        fetchImpl: async () => json({ Items: [{ ItemID: g(11), name: 'ok'  }] }),
        policy: {
          audit: () => {
            throw new Error(`sink failed for ${KEY}`);
          },
        },
      });
      const result = await gw.callTool('get_item', { itemId: g(11) });
      expect(result.isError).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    const text = written.join('');
    expect(text).toContain('audit log write failed');
    for (const piece of pieces(KEY)) expect(text, piece).not.toContain(piece);
  });
});

describe('round 6 of the threat model', () => {
  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + 6 <= value.length; i += 1) out.push(value.slice(i, i + 6));
    return out;
  }

  it('refuses keys that collide with our own texts, without repeating them', () => {
    for (const accessToken of ['[nested too deep]-0123456789', 'xero-mcp-0123456789', 'XERO_BASE_URL-0123456789']) {
      let message = '';
      try {
        testGateway({ accessToken, baseUrl: BASE });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, accessToken).toMatch(/key was refused/);
      for (const piece of pieces(accessToken)) expect(message, piece).not.toContain(piece);
    }
  });

  it('sends a construction error through the redactor, configuration values included', () => {
    const HOSTLIKE = 'qz7hn4vb8lw2jx6pz9';
    let message = '';
    try {
      testGateway({ accessToken: HOSTLIKE, baseUrl: `https://${HOSTLIKE}.vendor.invalid/x?y=${HOSTLIKE}`, policy: {} });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toBe('');
    for (const piece of pieces(HOSTLIKE)) expect(message, piece).not.toContain(piece);
  });

  it('reduces failures without an error field, by status or in a failure context', async () => {
    const gw = testGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () =>
        json({
          Items: [
            {
              ItemID: g(11),
              Name: 'ok',
              Errors: [{ Message: 'Vendor diagnostic' }],
              SalesDetails: { Warnings: [{ Message: 'Vendor diagnostic' }] },
            },
          ],
        }),
    });
    const result = await gw.callTool('get_item', { itemId: g(11) });
    expect(result.structuredContent).toEqual({ item: { ItemID: g(11), Name: 'ok', ErrorsCount: 1, SalesDetails: { WarningsCount: 1 } } });
    expect(JSON.stringify(result)).not.toContain('Vendor');
  });

  it('names a network error code only from the fixed list', async () => {
    const gw = testGateway({
      accessToken: KEY,
      baseUrl: BASE,
      maxAttempts: 1,
      fetchImpl: async () => {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'VENDOR_DIAGNOSTIC' }) });
      },
    });
    const result = await gw.callTool('get_item', { itemId: g(11) });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain('VENDOR_DIAGNOSTIC');
  });
});
