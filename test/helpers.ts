import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { XeroClient } from '../src/xero/client.js';
import { createXeroGateway, type XeroGatewayOptions } from '../src/gateway.js';
import { createServer } from '../src/server.js';

export const BASE = 'https://api.xero.com';
/** The Accounting API in tests. */
export const API = `${BASE}/api.xro/2.0`;
export const TOKEN_URL = 'https://identity.xero.com/connect/token';
/** The app's client id in tests (not a secret). */
export const CLIENT_ID = 'TESTCLIENTID0001';
/** The app's client secret in tests. */
export const CLIENT_SECRET = 'cs-Wq9vLr3xTz7mNp2kHd5sYb8f'; // gitleaks:allow (a test value, not a key)
/** The organization (tenant) in tests. */
export const TENANT = '0000aaaa-0000-4000-8000-00000000abcd';

/** A GUID made from a number, for test records: g(12) is 00000000-0000-4000-8000-000000000012. */
export function g(n: number | string): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0').slice(-12)}`;
}
/**
 * The access token the stand-in token endpoint hands out for a refresh
 * token: its own per refresh token, so two instances in one test never
 * share one and a mix-up between tenants shows.
 */
export function accessTokenFor(refreshToken: string): string {
  return `at-${createHash('sha256').update(refreshToken).digest('hex').slice(0, 24)}`;
}

/** The refresh token the stand-in token endpoint rotates to. */
export function rotatedFor(refreshToken: string): string {
  return `rt-${createHash('sha256').update(`next:${refreshToken}`).digest('hex').slice(0, 24)}`;
}

/**
 * A fetch that answers the token endpoint itself (a refresh-token grant gets
 * accessTokenFor(refresh token) for 30 minutes and a rotated refresh token, as
 * Xero does) and passes every other request to `inner`, so a test's own stub
 * sees only API requests.
 */
export function withToken(inner: unknown = async () => { throw new TypeError('fetch failed'); }): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === TOKEN_URL) {
      const refresh = new URLSearchParams(String(init?.body ?? '')).get('refresh_token') ?? '';
      return new Response(
        JSON.stringify({ access_token: accessTokenFor(refresh), expires_in: 1800, token_type: 'Bearer', refresh_token: rotatedFor(refresh) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return (inner as typeof fetch)(input, init);
  }) as typeof fetch;
}

/**
 * Options in the shape the shared tests were written in (`accessToken`,
 * `baseUrl`, `fetchImpl`) as Xero options: the key becomes the refresh
 * token, the fetch answers the token endpoint. Options without
 * `accessToken` are passed on as they are.
 */
type TestOptions = Omit<Partial<XeroGatewayOptions>, 'fetchImpl'> & {
  accessToken?: string;
  baseUrl?: string;
  allowCustomBaseUrl?: boolean;
  fetchImpl?: unknown;
  credentialEnv?: Record<string, string | undefined>;
};

function xeroOptions(options: TestOptions): Record<string, unknown> {
  if (!('accessToken' in options)) return options;
  const { accessToken, baseUrl, fetchImpl, ...rest } = options;
  // The documented address is the default; another one is passed on, so a test of a refused address still runs.
  return {
    tenantId: TENANT,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    refreshToken: accessToken,
    fetchImpl: withToken(fetchImpl),
    ...(baseUrl === BASE ? {} : { baseUrl }),
    ...rest,
  };
}

export function testGateway(options: TestOptions) {
  return createXeroGateway(xeroOptions(options) as never);
}

export function testClient(options: TestOptions) {
  return new XeroClient(xeroOptions(options) as never);
}

export type Stub = { status?: number; body?: unknown; raw?: string; headers?: Record<string, string> };

/** A fetch stub keyed by "METHOD URL" (URL without query string). Unknown routes answer 404. */
export function stubFetch(routes: Record<string, Stub>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).split('?')[0] ?? '';
    const stub = routes[`${init?.method ?? 'GET'} ${url}`];
    if (!stub) {
      return new Response(JSON.stringify({ message: `no stub for ${url}` }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (stub.raw !== undefined) {
      return new Response(stub.raw, { status: stub.status ?? 200, headers: { 'content-type': 'text/plain', ...stub.headers } });
    }
    return new Response(stub.status === 204 ? null : JSON.stringify(stub.body), {
      status: stub.status ?? 200,
      headers: { 'content-type': 'application/json', ...stub.headers },
    });
  });
}

export function makeClient(fetchImpl: unknown) {
  return testClient({ accessToken: 'test-api-key-0001', fetchImpl });
}

export async function connect(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const server = createServer({ client: makeClient(fetchImpl) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, fetchImpl };
}

export function gateway(routes: Record<string, Stub> = {}) {
  const fetchImpl = stubFetch(routes);
  const gw = testGateway({ accessToken: 'tttt-gggg-wwww-vvvv-1', fetchImpl });
  return { gw, fetchImpl };
}

export function texts(result: unknown): string[] {
  return (((result as { content?: unknown }).content ?? []) as Array<{ text: string }>).map(c => c.text);
}

export function auditLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}

/** What PUT /Contacts answers for the contact the shared tests create. */
export const CONTACT_CREATED = { Contacts: [{ ContactID: g(2), Name: 'Testkunde' }] };

/** An item as Xero answers it, and as the tools give it on. */
export const ITEM = { ItemID: g(12), Code: 'V-1', Name: 'First item', UpdatedDateUTC: '/Date(1767225600000+0000)/' };
export const ITEM_OUT = { ItemID: g(12), Code: 'V-1', Name: 'First item', UpdatedDateUTC: '2026-01-01' };
