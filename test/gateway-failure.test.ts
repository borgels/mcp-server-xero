// Failure metadata on gateway error results: the upstream API's HTTP status and its request id (a UUID or hex id
// only), for a host that counts failures without reading their text. Never the body or the vendor's code; the vendor's
// message only for HTTP 400 and 422, cleaned (src/vendor-message.ts).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { failureMetadata, XeroHttpError, XeroTokenError, REQUEST_ID_HEADERS, requestIdFrom, UpstreamRedirectError, vendorRequestId } from '../src/errors.js';
import { createXeroGateway } from '../src/gateway.js';
import { BASE, CLIENT_ID, CLIENT_SECRET, API, TENANT, testGateway, TOKEN_URL } from './helpers.js';

const KEY = 'tttt-gggg-wwww-vvvv-1';
const UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b';
const TOOL = 'get_contact';
const INPUT = { contactId: '00000000-0000-4000-8000-000000000021' };
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('XERO_')) delete process.env[name];
  }
});

afterEach(() => {
  process.env = { ...originalEnv };
});

function gatewayWith(fetchImpl: typeof fetch, key = KEY) {
  return testGateway({ accessToken: key, baseUrl: BASE, fetchImpl, retryBudgetMs: 0 });
}

function gatewayAnswering(status: number, headers: Record<string, string>, body: unknown = { message: 'Customer Jane Doe not found', code: 'E_NOPE' }) {
  return gatewayWith((async () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })) as typeof fetch);
}

describe('vendorRequestId', () => {
  it('keeps a UUID and a hex id', () => {
    expect(vendorRequestId(UUID)).toBe(UUID);
    expect(vendorRequestId(` ${UUID} `)).toBe(UUID);
    expect(vendorRequestId('a1b2c3d4e5f60718')).toBe('a1b2c3d4e5f60718');
    expect(vendorRequestId('ABCDEF12-3456')).toBe('ABCDEF12-3456');
    expect(vendorRequestId('f'.repeat(64))).toBe('f'.repeat(64));
  });

  it('drops anything that could be text, and the shape of a personal number', () => {
    for (const value of [
      undefined,
      null,
      '',
      'abc123',
      'Jane Doe',
      'jane@example.com',
      'req_8f3a9c2d1e',
      'deadbeef deadbeef',
      '0101901234',
      'ab-010190-1234-cd',
      'f'.repeat(65),
      '-abcdef12',
      'abcdef12-',
      'a-------',
      'abc--def',
      'abcd--ef12',
      'abcdef12-ab',
      'abcdef1',
      'abcdef12-'.repeat(8),
    ]) {
      expect(vendorRequestId(value)).toBeUndefined();
    }
  });

  it('reads the first header that has an id in the right form', () => {
    expect(requestIdFrom(new Headers({ 'x-request-id': 'not an id', 'request-id': UUID }))).toBe(UUID);
    expect(requestIdFrom(new Headers({ 'x-correlation-id': 'deadbeefcafe' }))).toBe('deadbeefcafe');
    expect(requestIdFrom(new Headers({ 'x-vendor-id': UUID }))).toBeUndefined();
    expect(requestIdFrom(new Headers({ 'x-vendor-id': UUID }), ['x-vendor-id'])).toBe(UUID);
    expect(requestIdFrom(new Headers({ [REQUEST_ID_HEADERS[0]!]: UUID }))).toBe(UUID);
  });

  it('gives metadata for an HTTP error only', () => {
    expect(failureMetadata(new XeroHttpError({ status: 404, url: `${BASE}/items/1`, requestId: UUID }))).toEqual({
      httpStatus: 404,
      requestId: UUID,
    });
    expect(failureMetadata(new XeroHttpError({ status: 500, url: `${BASE}/items/1`, requestId: 'Jane Doe' }))).toEqual({
      httpStatus: 500,
    });
    expect(failureMetadata(new UpstreamRedirectError('Refused.', { status: 302, requestId: UUID }))).toEqual({
      httpStatus: 302,
      requestId: UUID,
    });
    expect(failureMetadata(new XeroTokenError(401, UUID))).toEqual({ httpStatus: 401, requestId: UUID });
    expect(failureMetadata(new XeroHttpError({ status: 422, url: `${BASE}/items/1`, vendorMessage: 'Name is required' }))).toEqual({
      httpStatus: 422,
      vendorMessage: 'Name is required',
    });
    // The vendor's message only for 400 and 422.
    expect(failureMetadata(new XeroHttpError({ status: 404, url: `${BASE}/items/1`, vendorMessage: 'Name is required' }))).toEqual({
      httpStatus: 404,
    });
    expect(failureMetadata(new Error('boom'))).toBeUndefined();
    expect(failureMetadata('boom')).toBeUndefined();
  });
});

describe('gateway error results', () => {
  it('carry the HTTP status and the request id, never the body', async () => {
    const result = await gatewayAnswering(404, { [REQUEST_ID_HEADERS[0]!]: UUID }).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 404, requestId: UUID });
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain('Jane Doe');
    expect(serialised).not.toContain('E_NOPE');
  });

  it('carry the status and the request id of a refused redirect, never its Location', async () => {
    const result = await gatewayAnswering(302, {
      [REQUEST_ID_HEADERS[0]!]: UUID,
      location: 'https://elsewhere.example/Jane-Doe',
    }).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 302, requestId: UUID });
    expect(JSON.stringify(result)).not.toContain('Jane-Doe');
  });

  it('carry the status alone when the request id is not in the form of one', async () => {
    // The body has none of Xero's documented reason fields (Message, detail, ValidationErrors), so no vendor message.
    const result = await gatewayAnswering(422, { 'x-request-id': 'Jane Doe <jane@example.com>' }).callTool(TOOL, INPUT);
    expect(result.failure).toEqual({ httpStatus: 422 });
    expect(JSON.stringify(result)).not.toContain('jane@example.com');
  });

  it('carry the status and request id of a refused token request (the token endpoint is Xero too)', async () => {
    const tokenAnswer = (status: number) =>
      (async (input: string | URL | Request) =>
        String(input) === TOKEN_URL
          ? new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Jane Doe' }), {
              status,
              headers: { 'content-type': 'application/json', 'x-request-id': UUID },
            })
          : new Response('{}', { status: 200 })) as typeof fetch;
    for (const status of [400, 401, 503]) {
      const gw = createXeroGateway({
        tenantId: TENANT,
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        refreshToken: KEY,
        fetchImpl: tokenAnswer(status),
        retryBudgetMs: 0,
      });
      const result = await gw.callTool(TOOL, INPUT);
      expect(result.isError).toBe(true);
      expect(result.failure).toEqual({ httpStatus: status, requestId: UUID });
      expect(JSON.stringify(result)).not.toContain('Jane Doe');
      expect(JSON.stringify(result)).not.toContain('invalid_grant');
    }
  });

  it('drop a request id that holds the key', async () => {
    // The key itself, in the form of an id: redaction changes it, and the changed value is no id.
    const key = 'deadbeef00112233aabbccdd';
    const fetchImpl = (async () => new Response('{}', { status: 500, headers: { 'x-request-id': key } })) as typeof fetch;
    const result = await gatewayWith(fetchImpl, key).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 500 });
    expect(JSON.stringify(result)).not.toContain(key);
  });

  it('keep a request id that only shares a piece with the key', async () => {
    const fetchImpl = (async () =>
      new Response('{}', { status: 500, headers: { 'x-request-id': 'deadbeef00112233' } })) as typeof fetch;
    const result = await gatewayWith(fetchImpl, 'deadbeef00112233aabbccdd').callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 500, requestId: 'deadbeef00112233' });
  });

  it('have no metadata when the cause is not the upstream API', async () => {
    const gw = gatewayAnswering(200, {});
    expect((await gw.callTool(TOOL, {})).failure).toBeUndefined();
    expect((await gw.callTool('no_such_tool', {})).failure).toBeUndefined();
    const offline = gatewayWith((async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    const result = await offline.callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toBeUndefined();
  });

  it('are absent on a successful result', async () => {
    const result = await gatewayAnswering(200, { 'x-request-id': UUID }, { Contacts: [{ ContactID: '00000000-0000-4000-8000-000000000021', Name: 'A' }] }).callTool(TOOL, INPUT);
    expect(result.isError).toBeUndefined();
    expect(result.failure).toBeUndefined();
  });
});

/** Xero's error body for a refused PUT or POST (Type ValidationException, one element per object), made-up content. */
const VALIDATION_BODY = {
  ErrorNumber: 10,
  Type: 'ValidationException',
  Message: 'A validation exception occurred',
  Elements: [
    {
      InvoiceID: '00000000-0000-4000-8000-000000000007',
      Contact: { Name: 'Voorbeeld Klant' },
      ValidationErrors: [
        { Message: "Account code '999' is not a valid code for this document." },
        { Message: 'Invoice not of valid status for modification' },
      ],
      LineItems: [
        {
          Description: 'Advies',
          ValidationErrors: [{ Message: "The TaxType code 'XYZ' does not exist or cannot be used for this type of transaction." }],
        },
      ],
    },
  ],
};

describe('the vendor message on a refusal', () => {
  it("carries Xero's validation messages of every element and its lines (400)", async () => {
    const result = await gatewayAnswering(400, { [REQUEST_ID_HEADERS[0]!]: UUID }, VALIDATION_BODY).callTool(TOOL, INPUT);
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({
      httpStatus: 400,
      requestId: UUID,
      vendorMessage:
        "A validation exception occurred. Account code '999' is not a valid code for this document. " +
        'Invoice not of valid status for modification. ' +
        "The TaxType code 'XYZ' does not exist or cannot be used for this type of transaction.",
    });
    // Nothing else of the body: not the contact's name, not the line text, not the exception type.
    expect(JSON.stringify(result.failure)).not.toMatch(/Voorbeeld|Advies|ValidationException/);
  });

  it("carries a problem's detail on a 422", async () => {
    const body = { title: 'Validation error', status: 422, detail: 'The end date must be after the start date.' };
    const result = await gatewayAnswering(422, {}, body).callTool(TOOL, INPUT);
    expect(result.failure).toEqual({ httpStatus: 422, vendorMessage: 'The end date must be after the start date.' });
  });

  it('cleans the key, addresses, e-mail addresses and ids out of it', async () => {
    const body = {
      Message: `Rejected ${KEY} from https://api.example.test/x/1 for jane@example.com, id ${UUID}, cpr 010190-1234, see 10.0.0.12`,
    };
    const result = await gatewayAnswering(400, {}, body).callTool(TOOL, INPUT);
    const message = result.failure?.vendorMessage ?? '';
    expect(message).toMatch(/^Rejected ‹redacted› from ‹redacted› for ‹redacted›, id ‹redacted›, cpr ‹redacted›, see ‹redacted›$/);
    for (const leak of ['api.example.test', 'jane@', UUID, '010190', '10.0.0.12']) expect(message).not.toContain(leak);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it('redacts the key whole only, so it never shows which pieces are part of it', async () => {
    const piece = KEY.slice(0, 9);
    const result = await gatewayAnswering(400, {}, { Message: `name ${piece} is taken` }).callTool(TOOL, INPUT);
    expect(result.failure?.vendorMessage).toBe(`name ${piece} is taken`);
  });

  it('is not part of the error when it is serialised or printed', () => {
    const error = new XeroHttpError({ status: 422, url: `${BASE}/items`, vendorMessage: 'name is required' });
    expect(error.vendorMessage).toBe('name is required');
    expect(JSON.stringify(error)).not.toContain('name is required');
    expect(Object.keys(error)).not.toContain('vendorMessage');
    expect(new XeroHttpError({ status: 409, url: `${BASE}/items`, vendorMessage: 'x' }).vendorMessage).toBeUndefined();
  });

  it('is cut to 300 characters', async () => {
    const result = await gatewayAnswering(400, {}, { Message: 'word '.repeat(200) }).callTool(TOOL, INPUT);
    const message = result.failure?.vendorMessage ?? '';
    expect([...message].length).toBeLessThanOrEqual(300);
    expect(message.endsWith('…')).toBe(true);
  });

  it("is never given for any other status, nor without a reason of Xero's", async () => {
    for (const status of [403, 404, 409, 429, 500, 503]) {
      const result = await gatewayAnswering(status, {}, { Message: 'Field amount is wrong' }).callTool(TOOL, INPUT);
      expect(result.isError).toBe(true);
      expect(result.failure).toEqual({ httpStatus: status });
    }
    const html = await gatewayWith((async () =>
      new Response('<html><body>Bad request</body></html>', { status: 400, headers: { 'content-type': 'text/html' } })) as typeof fetch).callTool(
      TOOL,
      INPUT,
    );
    expect(html.failure).toEqual({ httpStatus: 400 });
  });

  it('is never in the error text of its own, nor in an audit record', async () => {
    const records: unknown[] = [];
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ Message: 'Name must not contain Jane Doe' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const gw = testGateway({
      accessToken: KEY,
      baseUrl: BASE,
      fetchImpl,
      retryBudgetMs: 0,
      policy: { enableWrites: true, audit: (record: unknown) => void records.push(record) },
    });
    const result = await gw.callTool(TOOL, INPUT);
    expect(result.failure?.vendorMessage).toBe('Name must not contain Jane Doe');
    expect(result.content[0]?.text).not.toContain('vendorMessage');
    expect(records.length).toBeGreaterThan(0);
    expect(JSON.stringify(records)).not.toContain('Jane Doe');
  });
});
