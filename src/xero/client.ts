import { randomUUID } from 'node:crypto';
import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import {
  XeroHttpError,
  XeroTokenError,
  describeUrl,
  limitsRemainingFrom,
  MAX_ERROR_BODY_BYTES,
  parseRetryAfterMs,
  requestIdFrom,
  SecretRedactor,
  UpstreamRedirectError,
  xeroErrorReasons,
} from '../errors.js';
import { safeContentType } from '../attachments.js';
import { carriesVendorMessage, vendorMessageFrom } from '../vendor-message.js';
import { USER_AGENT } from '../version.js';
import { isTenantId } from './values.js';

export { XeroTokenError };

/**
 * How the client gets its access token: Xero's OAuth 2.0 authorization code
 * flow for a web app (https://developer.xero.com/documentation/guides/oauth2/auth-flow).
 * A person with access to the organization connects it to the app once (with
 * `offline_access`); the host keeps the refresh token from that and the
 * organization's tenant id from https://api.xero.com/connections. The client
 * exchanges the refresh token, with the app's client id and secret as Basic
 * credentials, at identity.xero.com for an access token of 30 minutes. Xero
 * hands out a new refresh token at every renewal and the old one stops working
 * (after a grace period of 30 minutes), so the client gives the new one to the
 * host at once (`onRefreshToken`).
 */
export interface XeroClientOptions {
  /**
   * The organization (tenant) in Xero: its tenant id, a GUID, as
   * https://api.xero.com/connections lists it. Sent as `xero-tenant-id` on
   * every API request; no tool can choose another. When omitted, read from
   * XERO_TENANT_ID in `credentialEnv`.
   */
  tenantId?: string;
  /** The app's client id. When omitted, read from XERO_CLIENT_ID. */
  clientId?: string;
  /** The app's client secret. A secret. When omitted, read from XERO_CLIENT_SECRET. */
  clientSecret?: string;
  /** The refresh token the connection gave. A secret. When omitted, read from XERO_REFRESH_TOKEN. */
  refreshToken?: string;
  /**
   * Called when the token endpoint answers with a refresh token that differs
   * from the one in use (Xero rotates it at every renewal). The client uses
   * the new one from then on; a host that stores tokens must save it here, or
   * the connection is lost when the old one expires.
   */
  onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  /** API base URL (default https://api.xero.com; env XERO_BASE_URL). */
  baseUrl?: string;
  /** Token endpoint (default https://identity.xero.com/connect/token; env XERO_TOKEN_URL). */
  tokenUrl?: string;
  /**
   * Where omitted credentials are read from. Defaults to process.env for the
   * standalone server. The gateway passes `{}`, so an embedded instance only
   * ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 30 s, env XERO_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Maximum number of concurrent upstream requests from this client (default 4, env XERO_MAX_CONCURRENCY; Xero allows 5). */
  maxConcurrency?: number;
  /** Most API requests this client sends in any 60 seconds (default 55, env XERO_MAX_CALLS_PER_MINUTE; Xero allows 60). */
  maxCallsPerMinute?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env XERO_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for GETs on 429/502/503/504 and transient network errors, and for writes on 429 (default 3). */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 500 ms). */
  retryBaseDelayMs?: number;
  /**
   * Total time one call may spend waiting between retries (default 10 s). A
   * Retry-After that does not fit in the remaining budget is not waited for;
   * the response is returned to the caller instead.
   */
  retryBudgetMs?: number;
  /** Allow hosts other than Xero's (env XERO_ALLOW_CUSTOM_BASE_URL=true). Loopback http is always allowed for mocks. */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests: the clock used for the access token's lifetime and the rate limit. */
  now?: () => number;
  /** Injectable for tests: the Idempotency-Key of a write (default a random UUID per write). */
  newIdempotencyKey?: () => string;
}

export type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];

type HttpMethod = 'GET' | 'POST' | 'PUT';

/** The header that carries the access token ("Authorization: Bearer ..."); error text redaction follows it. */
export const API_KEY_HEADER = 'Authorization';
/** The header that names the organization on every API request. */
export const TENANT_HEADER = 'xero-tenant-id';

/** The API host and the token host from Xero's documentation (exact host match, no subdomains). */
export const API_HOST = 'api.xero.com';
export const TOKEN_HOST = 'identity.xero.com';

export const DEFAULT_BASE_URL = `https://${API_HOST}`;
export const DEFAULT_TOKEN_URL = `https://${TOKEN_HOST}/connect/token`;

/** The Accounting API, relative to the base URL. */
export const ACCOUNTING = '/api.xro/2.0';
/** The list of organizations the connection covers, relative to the base URL. Sent without a tenant id. */
export const CONNECTIONS_PATH = '/connections';

const GUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

/** One allowed write: the method and the path after /api.xro/2.0, `{guid}` a GUID segment. */
const write = (method: 'POST' | 'PUT', rest: string) => ({
  method,
  path: new RegExp(`^/api\\.xro/2\\.0${rest.replaceAll('{guid}', GUID)}$`),
});

/**
 * The only writes the client sends: method and path (relative to the base
 * URL). Anything else is refused before it is sent, whatever a tool or a
 * policy says. Never sent: the chart of accounts (/Accounts), tax rates,
 * tracking categories, bank transfers, batch payments, users, the
 * organization's settings, a DELETE of any kind, and any path that names a
 * record by something other than a GUID.
 */
export const ALLOWED_WRITES: ReadonlyArray<{ method: 'POST' | 'PUT'; path: RegExp }> = [
  write('PUT', '/Contacts'),
  write('POST', '/Contacts/{guid}'),
  write('PUT', '/Invoices'),
  write('POST', '/Invoices/{guid}'),
  write('POST', '/Invoices/{guid}/Email'),
  write('PUT', '/CreditNotes'),
  write('POST', '/CreditNotes/{guid}'),
  write('PUT', '/CreditNotes/{guid}/Allocations'),
  write('PUT', '/Payments'),
  write('PUT', '/Quotes'),
  write('POST', '/Quotes/{guid}'),
  write('PUT', '/PurchaseOrders'),
  write('POST', '/PurchaseOrders/{guid}'),
  write('PUT', '/ManualJournals'),
  write('POST', '/ManualJournals/{guid}'),
  write('PUT', '/Items'),
  write('POST', '/Items/{guid}'),
  write('PUT', '/(?:Invoices|CreditNotes|BankTransactions|Contacts|ManualJournals|Quotes|PurchaseOrders)/{guid}/Attachments/[^/]{1,300}'),
];

/**
 * Keys that never go into a write body, at any depth: bank details (on a
 * contact, `BankAccountDetails` and `BatchPayments`; on an account,
 * `BankAccountNumber`). The tool schemas never build them; this is the last
 * check before anything is sent.
 */
export const FORBIDDEN_WRITE_KEYS: ReadonlySet<string> = new Set([
  'BankAccountDetails',
  'BankAccountNumber',
  'BankAccountName',
  'BatchPayments',
  'BankAccountType',
]);

/** A status no write sends: voiding a document that was approved, sent or posted is not done here. */
export const FORBIDDEN_WRITE_STATUSES: ReadonlySet<string> = new Set(['VOIDED']);

/** Why a write body was refused, or undefined. Looks at every key and every `Status` at any depth. */
export function writeBodyRefusal(body: unknown, depth = 0): string | undefined {
  if (depth > 20 || body === null || typeof body !== 'object') return undefined;
  if (Array.isArray(body)) {
    for (const entry of body) {
      const refusal = writeBodyRefusal(entry, depth + 1);
      if (refusal) return refusal;
    }
    return undefined;
  }
  for (const [key, value] of Object.entries(body)) {
    if (FORBIDDEN_WRITE_KEYS.has(key)) return 'Refused: this server never sends bank details to Xero.';
    if (key === 'Status' && typeof value === 'string' && FORBIDDEN_WRITE_STATUSES.has(value.toUpperCase())) {
      return 'Refused: this server never voids a document in Xero.';
    }
    const refusal = writeBodyRefusal(value, depth + 1);
    if (refusal) return refusal;
  }
  return undefined;
}

/** An access token is renewed this long before it expires. */
const TOKEN_EARLY_RENEWAL_MS = 60_000;
/** The error when the host could not keep the refresh token Xero rotated to. Nothing was sent to the API. */
export const REFRESH_NOT_KEPT =
  'Refused: the new refresh token from Xero could not be kept by the host, so nothing was sent to Xero. Retry the call.';

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;
/** The largest file a write sends (Xero takes attachments up to 25 MB, https://developer.xero.com/documentation/api/accounting/attachments). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
/**
 * A write is sent again only on 429: Xero did not take the request, and the
 * retry carries the same Idempotency-Key, so Xero would not do it twice even
 * if it had. A write that timed out, failed on the network or got a 5xx is
 * never sent again.
 */
const WRITE_RETRYABLE_STATUS = new Set([429]);
/** Largest delay accepted by Node timers. */
const MAX_TIMER_MS = 2_147_483_647;
/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Error codes (on `error.cause`) of connection-level failures worth retrying. */
const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers. Read-only tools get a view whose
 * non-GET methods throw (see readOnlyClient), so the write gate does not
 * depend on tool annotations alone.
 */
export interface UpstreamClient {
  /** The organization every API request names (a GUID; empty when none was given, and then nothing is sent). */
  readonly tenantId: string;
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
  post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T>;
  put<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T>;
  /** PUT a file as the raw body (an attachment). */
  putBytes<T>(path: string, bytes: Uint8Array, contentType: string, query?: Record<string, QueryValue>): Promise<T>;
  /** GET a file (an attachment's content) as a stream; see XeroClient.openStream. */
  openStream(path: string, accept?: string): Promise<UpstreamStream>;
}

/** A file from the API: the body as it arrives, its type and, when the API said, its size. */
export interface UpstreamStream {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  sizeBytes?: number;
}

/** The stream stops with this text when the bytes hold a whole secret of the instance (in any of its forms). */
export const STREAM_KEY_REFUSED = 'The file was stopped: its content matches a key of this connection.';
/** The stream stops with this text when Xero stops sending or the connection fails. */
export const STREAM_FAILED = 'The file could not be read to the end from Xero.';

/**
 * A view of the client that only allows GET. A read-only tool that needs a
 * POST (e.g. a search endpoint that takes a body) should get an explicit,
 * named method here rather than the full client.
 */
export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  const refuse = (method: string) => async () => {
    throw new Error(`Read-only tool ${toolName} attempted an upstream ${method}; refused.`);
  };
  return {
    tenantId: client.tenantId,
    get: (path, query) => client.get(path, query),
    post: refuse('POST'),
    put: refuse('PUT'),
    putBytes: refuse('PUT'),
    openStream: (path, accept) => client.openStream(path, accept),
  };
}

/** The Basic credentials of the app: base64 of `clientId:clientSecret`. */
export function basicCredentials(clientId: string, clientSecret: string): string {
  return Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
}

/** The body of one request: JSON, or a file's bytes with its type. */
type RequestBody = { json: unknown } | { bytes: Uint8Array; contentType: string };

/**
 * Client for the Xero Accounting API. The access token comes from a refresh
 * token (see XeroClientOptions) and is sent as a Bearer token, with the
 * organization's tenant id in `xero-tenant-id`. The access token is kept in
 * memory, renewed a minute before it expires, and renewed once when the API
 * answers 401 to a read; a write that gets 401 is not sent again.
 *
 * Redirects are never followed, so no token can be forwarded to another
 * origin. GETs are retried with backoff on throttling, gateway errors and
 * transient network failures; a write carries an Idempotency-Key and is sent
 * again only on 429 (see WRITE_RETRYABLE_STATUS). At most 4 requests run at
 * once and at most 55 are sent in any minute (Xero's limits are 5 and 60 per
 * organization). Missing credentials only fail when a request is made, so the
 * tool list can be read without credentials.
 *
 * Each client owns a SecretRedactor holding its client secret, its refresh
 * token, the Basic credentials made from them and the access token in use;
 * errors raised by the client, and the audit and tool results of calls made
 * through it, are redacted with it.
 */
export class XeroClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  readonly tenantId: string;
  private readonly clientId?: string;
  private readonly clientSecret?: string;
  private refreshToken?: string;
  private readonly onRefreshToken?: (refreshToken: string) => void | Promise<void>;
  readonly baseUrl: string;
  private readonly tokenUrl: string;
  private access?: { token: string; expiresAt: number };
  private readonly retired: string[] = [];
  private pendingToken?: Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly maxCallsPerMinute: number;
  private readonly sent: number[] = [];
  private readonly semaphore: Semaphore;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly newIdempotencyKey: () => string;

  constructor(options: XeroClientOptions = {}) {
    const credentialEnv = options.credentialEnv ?? process.env;
    const tenantId = (options.tenantId ?? readEnvString('XERO_TENANT_ID', credentialEnv) ?? '').trim();
    // The tenant id goes into every API request: a GUID, or nothing is sent (see request()).
    this.tenantId = isTenantId(tenantId) ? tenantId.toLowerCase() : '';
    this.clientId = options.clientId ?? readEnvString('XERO_CLIENT_ID', credentialEnv);
    this.clientSecret = options.clientSecret ?? readEnvString('XERO_CLIENT_SECRET', credentialEnv);
    this.refreshToken = options.refreshToken ?? readEnvString('XERO_REFRESH_TOKEN', credentialEnv);
    this.onRefreshToken = options.onRefreshToken;
    this.redactor = new SecretRedactor().addHeader(API_KEY_HEADER).addSecret(this.clientSecret).addSecret(this.refreshToken);
    // The Basic credentials begin with what the client id gives, so they are only ever matched whole (addDerived).
    if (this.clientId && this.clientSecret) this.redactor.addDerived(basicCredentials(this.clientId, this.clientSecret));
    const allowCustom = options.allowCustomBaseUrl ?? readEnvBoolean('XERO_ALLOW_CUSTOM_BASE_URL', false);
    this.baseUrl = trimTrailingSlash(options.baseUrl ?? readEnvString('XERO_BASE_URL', credentialEnv) ?? DEFAULT_BASE_URL);
    assertSafeUrl(this.baseUrl, API_HOST, 'XERO_BASE_URL', allowCustom);
    this.tokenUrl = options.tokenUrl ?? readEnvString('XERO_TOKEN_URL', credentialEnv) ?? DEFAULT_TOKEN_URL;
    assertSafeUrl(this.tokenUrl, TOKEN_HOST, 'XERO_TOKEN_URL', allowCustom);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'XERO_TIMEOUT_MS', 30_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'XERO_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.semaphore = new Semaphore(intOption('maxConcurrency', options.maxConcurrency, 'XERO_MAX_CONCURRENCY', 4, 1, 5));
    this.maxCallsPerMinute = intOption('maxCallsPerMinute', options.maxCallsPerMinute, 'XERO_MAX_CALLS_PER_MINUTE', 55, 1, 60);
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 500, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 10_000, 0, 600_000);
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.newIdempotencyKey = options.newIdempotencyKey ?? randomUUID;
  }

  async get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('GET', this.buildUrl(path, query));
  }

  async post<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('POST', this.buildUrl(path, query), { json: body ?? {} });
  }

  async put<T>(path: string, body?: unknown, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>('PUT', this.buildUrl(path, query), { json: body ?? {} });
  }

  async putBytes<T>(path: string, bytes: Uint8Array, contentType: string, query?: Record<string, QueryValue>): Promise<T> {
    if (bytes.byteLength > MAX_UPLOAD_BYTES) throw new Error(`Refused: a file sent to Xero may be at most ${MAX_UPLOAD_BYTES} bytes.`);
    return this.request<T>('PUT', this.buildUrl(path, query), { bytes, contentType });
  }

  /**
   * GET a file as a stream: an attachment's content, with `accept` as the Accept header (Xero answers with the file
   * when it names the file's type). The access token is renewed once on a 401, as for any read; redirects are never
   * followed; the call counts against the calls a minute. Nothing is read ahead or kept: the body is passed on as it
   * arrives and stops with STREAM_KEY_REFUSED when the bytes hold a whole secret of the instance (any of its forms),
   * or STREAM_FAILED when Xero stops sending. A file that only shares some bytes with a secret is passed on as it came.
   */
  async openStream(path: string, accept = '*/*'): Promise<UpstreamStream> {
    if (!this.tenantId) throw new Error('Missing or invalid XERO_TENANT_ID. Set it in the MCP server environment.');
    const url = this.buildUrl(path);
    // The file's type as `type/subtype` only, or any type.
    const acceptHeader = accept === '*/*' ? '*/*' : safeContentType(accept);
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.accessToken();
      await this.takeRateSlot();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const release = await this.semaphore.acquire();
      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method: 'GET',
          headers: {
            Accept: acceptHeader,
            'User-Agent': USER_AGENT,
            [API_KEY_HEADER]: `Bearer ${token}`,
            [TENANT_HEADER]: this.tenantId,
          },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (error) {
        throw this.transportError('GET', url, error);
      } finally {
        clearTimeout(timer);
        release();
      }
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, 'GET', url)), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }
      if (response.status === 401 && attempt === 1) {
        await discardBody(response);
        this.dropAccessToken(token);
        continue;
      }
      if (!response.ok) {
        // The body of a refused file request is never read.
        await discardBody(response);
        throw new XeroHttpError({
          status: response.status,
          url: describeUrl(url),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
          rateLimitProblem: response.headers.get('x-rate-limit-problem'),
          limitsRemaining: limitsRemainingFrom(response.headers),
        });
      }
      const declaredText = response.headers.get('content-length');
      const declared = declaredText === null ? Number.NaN : Number(declaredText);
      // Xero's type as `type/subtype` only: no parameters or other text goes on to a person's browser.
      const contentType = safeContentType(response.headers.get('content-type'));
      return {
        body: guardedBody(response, controller, this.timeoutMs, this.redactor),
        contentType: this.redactor.matches(contentType) ? 'application/octet-stream' : contentType,
        ...(Number.isSafeInteger(declared) && declared >= 0 ? { sizeBytes: declared } : {}),
      };
    }
  }

  /** A query value that is a list is sent as one comma-separated value, as Xero takes lists (Statuses, IDs, ContactIDs). */
  buildUrl(path: string, query?: Record<string, QueryValue>): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, Array.isArray(value) ? value.join(',') : String(value));
    }
    return url.toString();
  }

  /** The access token in use, renewed when it is about to expire. One renewal at a time per client. */
  private async accessToken(): Promise<string> {
    if (this.access && this.access.expiresAt - TOKEN_EARLY_RENEWAL_MS > this.now()) return this.access.token;
    this.pendingToken ??= this.renewAccessToken().finally(() => {
      this.pendingToken = undefined;
    });
    return this.pendingToken;
  }

  /** Forget the access token (after a 401), so the next request renews it. */
  private dropAccessToken(token: string): void {
    if (this.access?.token === token) {
      this.access = undefined;
    }
  }

  /** The token request: a refresh-token grant, form-encoded, with the app's Basic credentials. */
  private tokenRequest(): RequestInit {
    if (!this.clientId) throw new Error('Missing XERO_CLIENT_ID. Set it in the MCP server environment.');
    if (!this.clientSecret) throw new Error('Missing XERO_CLIENT_SECRET. Set it in the MCP server environment.');
    if (!this.refreshToken) throw new Error('Missing XERO_REFRESH_TOKEN. Set it in the MCP server environment.');
    return {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicCredentials(this.clientId, this.clientSecret)}`,
      },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: this.refreshToken }).toString(),
    };
  }

  /**
   * POST to the token endpoint. The answer must hold an access_token;
   * expires_in (seconds) sets its lifetime (30 minutes when absent, as
   * documented). A new refresh_token replaces the one in use.
   */
  private async renewAccessToken(): Promise<string> {
    const init = this.tokenRequest();
    const answer = await this.execute('POST', this.tokenUrl, init, false, async response => {
      if (isRedirect(response.status)) {
        await discardBody(response);
        throw new UpstreamRedirectError(redirectRefusedMessage(response, 'POST', this.tokenUrl), {
          status: response.status,
          requestId: requestIdFrom(response.headers),
        });
      }
      if (!response.ok) {
        // The body is the token service's text: never read into an error.
        await discardBody(response);
        if (response.status === 400 || response.status === 401) {
          throw new XeroTokenError(response.status, requestIdFrom(response.headers));
        }
        throw new XeroHttpError({
          status: response.status,
          url: describeUrl(this.tokenUrl),
          retryAfter: response.headers.get('retry-after') ?? undefined,
          requestId: requestIdFrom(response.headers),
        });
      }
      return readResponseBody(response, this.maxResponseBytes);
    });
    const value = answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
    const token = value.access_token;
    if (typeof token !== 'string' || !/^[\x21-\x7e]{16,16384}$/.test(token)) {
      throw new Error('Xero answered the token request without an access token. Nothing in the answer was used.');
    }
    if (value.token_type !== undefined && (typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer')) {
      throw new Error('Xero answered the token request with another token type than Bearer. Nothing in the answer was used.');
    }
    const expiresIn =
      typeof value.expires_in === 'number' && Number.isInteger(value.expires_in) && value.expires_in > 0 && value.expires_in <= 86_400
        ? value.expires_in
        : 1_800;
    // Earlier access tokens stay redacted for two renewals: one renewed early, or dropped after a 401, may still be
    // valid, and errors in flight may hold it. Older ones have expired and are let go.
    this.redactor.addSecret(token);
    const rotated = value.refresh_token;
    if (typeof rotated === 'string' && /^[\x21-\x7e]{16,8192}$/.test(rotated) && rotated !== this.refreshToken) {
      // Xero rotates refresh tokens: the new one is used from now on, and both stay redacted.
      this.redactor.addSecret(rotated);
      this.refreshToken = rotated;
      // The host keeps the new token before anything else is sent: a change Xero carried out while the host lost the
      // token it now depends on would leave the connection unusable after the call. A host that cannot keep it gets an
      // error, nothing is sent, and the access token is not taken into use, so the next call renews and offers the new
      // token again.
      if (this.onRefreshToken) {
        try {
          await this.onRefreshToken(rotated);
        } catch {
          throw new Error(REFRESH_NOT_KEPT);
        }
      }
    }
    // Only a token taken into use retires the one before it, so a renewal whose token the host could not keep never
    // pushes the token still in use out of the redaction.
    const previous = this.access?.token;
    if (previous && previous !== token) {
      this.retired.push(previous);
      while (this.retired.length > 2) this.redactor.removeSecret(this.retired.shift() as string);
    }
    this.access = { token, expiresAt: this.now() + expiresIn * 1000 };
    return token;
  }

  /**
   * Keep to Xero's limit of calls a minute: wait for a free place in the last
   * 60 seconds if that fits in the retry budget, else refuse with our own text.
   */
  private async takeRateSlot(): Promise<void> {
    for (;;) {
      const now = this.now();
      while (this.sent.length > 0 && (this.sent[0] as number) <= now - 60_000) this.sent.shift();
      if (this.sent.length < this.maxCallsPerMinute) {
        this.sent.push(now);
        return;
      }
      const wait = (this.sent[0] as number) + 60_000 - now;
      if (wait > this.retryBudgetMs) {
        throw new Error(
          `Xero allows 60 calls a minute per organization, and this connection has used ${this.maxCallsPerMinute} in the last minute. Wait a minute and retry.`,
        );
      }
      await this.sleep(wait);
    }
  }

  private async request<T>(method: HttpMethod, url: string, body?: RequestBody): Promise<T> {
    const pathname = new URL(url).pathname.slice(new URL(`${this.baseUrl}/`).pathname.length - 1);
    if (method !== 'GET') {
      // The fixed list of writes: anything else is refused before any token is put in a header.
      if (!ALLOWED_WRITES.some(entry => entry.method === method && entry.path.test(pathname))) {
        throw new Error(`Refused: ${method} to that Xero path is not among the writes this server sends.`);
      }
      const refusal = body && 'json' in body ? writeBodyRefusal(body.json) : undefined;
      if (refusal) throw new Error(refusal);
    }
    const isConnections = pathname === CONNECTIONS_PATH;
    if (!isConnections && !this.tenantId) throw new Error('Missing or invalid XERO_TENANT_ID. Set it in the MCP server environment.');
    // One key per logical write, kept across a retry on 429 and a renewed token, so Xero never does it twice.
    const idempotencyKey = method === 'GET' ? undefined : this.newIdempotencyKey();
    // A 401 on a read: the access token was not accepted, so renew it once and send again. A write is never sent
    // again after a 401, also not with its Idempotency-Key: the token is dropped, so the next call renews it, and the
    // error says nothing was confirmed.
    for (let attempt = 1; ; attempt += 1) {
      const token = await this.accessToken();
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': USER_AGENT,
        [API_KEY_HEADER]: `Bearer ${token}`,
      };
      // The organization is the instance's own on every API request; no input can name another.
      if (!isConnections) headers[TENANT_HEADER] = this.tenantId;
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
      const init: RequestInit = { method, headers };
      if (body && 'json' in body) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body.json);
      } else if (body) {
        headers['Content-Type'] = body.contentType;
        init.body = body.bytes as unknown as RequestInit['body'];
      }
      const result = await this.execute(method, url, init, true, async response => {
        if (isRedirect(response.status)) {
          await discardBody(response);
          throw new UpstreamRedirectError(this.redactor.redact(redirectRefusedMessage(response, method, url)), {
            status: response.status,
            requestId: requestIdFrom(response.headers),
          });
        }
        if (response.status === 401 && attempt === 1 && method === 'GET') {
          await discardBody(response);
          return { unauthorised: true as const };
        }
        if (response.status === 401 && method !== 'GET') this.dropAccessToken(token);
        if (!response.ok) {
          // Only Xero's documented reasons are read from the body, as data beside our own message: cleaned, redacted
          // and cut short (xeroErrorReasons). Nothing of the body goes into the message or an audit record.
          const xeroMessages = await readErrorReasons(response, this.redactor);
          // A refusal that proves nothing was done (400, 422) also gives the same reasons as the vendor's message, for
          // the caller alone: cleaned again of the key (whole), addresses and ids (src/vendor-message.ts). The body is
          // read once.
          const vendorMessage = carriesVendorMessage(response.status)
            ? vendorMessageFrom(xeroMessages, text => this.redactor.redact(text))
            : undefined;
          throw new XeroHttpError({
            status: response.status,
            url: describeUrl(url),
            retryAfter: response.headers.get('retry-after') ?? undefined,
            requestId: requestIdFrom(response.headers),
            rateLimitProblem: response.headers.get('x-rate-limit-problem'),
            xeroMessages,
            limitsRemaining: limitsRemainingFrom(response.headers),
            ...(vendorMessage === undefined ? {} : { vendorMessage }),
          });
        }
        return { body: (await readResponseBody(response, this.maxResponseBytes)) as T };
      });
      if ('unauthorised' in result) {
        this.dropAccessToken(token);
        continue;
      }
      return result.body;
    }
  }

  /**
   * Run one logical request: limit concurrency and calls a minute, apply the
   * timeout, and retry GETs on retryable statuses and transient network
   * errors, and writes on 429 only, within the retry budget. `handle` runs
   * while the concurrency slot is held, so body reads count against it.
   */
  private async execute<R>(
    method: HttpMethod,
    url: string,
    init: RequestInit,
    countsAgainstLimit: boolean,
    handle: (response: Response) => Promise<R>,
  ): Promise<R> {
    const isRead = method === 'GET';
    const retryable = isRead ? RETRYABLE_STATUS : WRITE_RETRYABLE_STATUS;
    // The token request is a POST that does nothing in the organization: retried like a read on 429 and 5xx.
    const tokenRequest = !countsAgainstLimit;
    const maxAttempts = this.maxAttempts;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      if (countsAgainstLimit) await this.takeRateSlot();
      const release = await this.semaphore.acquire();
      try {
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response | undefined;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          // A write that may have reached Xero is never sent again.
          delayMs = canRetry && (isRead || tokenRequest) && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) {
            throw this.transportError(method, url, error);
          }
        }

        if (response) {
          if (canRetry && (tokenRequest ? RETRYABLE_STATUS : retryable).has(response.status) && !dayLimit(response)) {
            delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          }
          if (delayMs === undefined) {
            try {
              return await handle(response);
            } catch (error) {
              // Failures while reading the body surface as raw fetch errors.
              if (isTimeoutError(error)) {
                throw this.transportError(method, url, error);
              }
              if (!isTransientNetworkError(error)) {
                throw error;
              }
              delayMs = canRetry && (isRead || tokenRequest) ? this.retryDelay(attempt, undefined, slept) : undefined;
              if (delayMs === undefined) {
                throw this.transportError(method, url, error);
              }
            }
          }
          await discardBody(response);
        }
      } finally {
        release();
      }
      // Wait outside the concurrency slot.
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  /**
   * Delay before the next attempt: exponential backoff with jitter, or the
   * server's Retry-After if longer. Undefined when the wait would exceed the
   * remaining retry budget (the caller then gives up).
   */
  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  // Our own words with the method only: the address is configuration and is not quoted.
  private transportError(method: HttpMethod, _url: string, error: unknown): Error {
    if (isTimeoutError(error)) {
      return new Error(this.redactor.redact(`Xero API request timed out after ${this.timeoutMs} ms (${method}).`));
    }
    // Only a system error code (ECONNREFUSED, ENOTFOUND, ...) from the cause, never its message.
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    return new Error(this.redactor.redact(`Network error calling the Xero API (${method})${shown}.`), { cause: error });
  }
}

/** A 429 for the day's limit: waiting seconds does not help, so it is not retried. */
function dayLimit(response: Response): boolean {
  return response.status === 429 && (response.headers.get('x-rate-limit-problem') ?? '').trim().toLowerCase() === 'day';
}

/** Option value if given (validated), else the environment variable (if any), else the default. */
function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      // The value is not quoted: an option may hold a secret put there by mistake.
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>(resolve => this.waiters.push(resolve));
    } else {
      this.active += 1;
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next(); // hand the slot over directly
      } else {
        this.active -= 1;
      }
    };
  }
}

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

/** The redirect's Location is the vendor's text and is never quoted; only the status and our own request. */
function redirectRefusedMessage(response: Response, method: HttpMethod, _url: string): string {
  return (
    `Xero API responded with a redirect (HTTP ${response.status}) for ${method}; ` +
    'redirects are not followed. Check XERO_BASE_URL and XERO_TOKEN_URL.'
  );
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** fetch reports connection failures as TypeError with a coded cause; only those are retried. */
function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) {
    return [];
  }
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') {
    codes.push(code);
  }
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      codes.push(...causeCodes(entry, depth + 1));
    }
  }
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

/** Read at most `limit` bytes of the body; cancels the rest and reports whether it was longer. */
async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) {
    return { bytes: new Uint8Array(0), exceeded: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

/**
 * Xero's reasons from the body of a refused request (at most MAX_ERROR_BODY_BYTES, JSON only), or none when the body
 * cannot be read or is not JSON. A failure while reading never replaces the HTTP error.
 */
async function readErrorReasons(response: Response, redactor: SecretRedactor): Promise<string[]> {
  try {
    const { bytes, exceeded } = await readUpTo(response, MAX_ERROR_BODY_BYTES);
    if (exceeded) return [];
    return xeroErrorReasons(JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes)) as unknown, redactor);
  } catch {
    await discardBody(response);
    return [];
  }
}

/**
 * The body of a file as a stream that checks every chunk, with the end of the one before it, for a whole secret of the
 * instance (as Latin-1 text, so any byte sequence is text), and stops when Xero sends nothing for `timeoutMs`.
 * Cancelling it cancels the request.
 */
function guardedBody(
  response: Response,
  controller: AbortController,
  timeoutMs: number,
  redactor: SecretRedactor,
): ReadableStream<Uint8Array> {
  const reader = response.body?.getReader();
  let tail = '';
  const stop = (out: { error(reason?: unknown): void }, text: string) => {
    controller.abort();
    reader?.cancel().catch(() => undefined);
    out.error(new Error(text));
  };
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      if (!reader) {
        out.close();
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(STREAM_FAILED)), timeoutMs);
          }),
        ]);
        if (next.done) {
          out.close();
          return;
        }
        const chunk = next.value;
        const text = tail + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1');
        if (redactor.matches(text)) {
          stop(out, STREAM_KEY_REFUSED);
          return;
        }
        // Read again for every chunk: an access token renewed while the file streams is longer or shorter.
        const lookBack = redactor.longestSecretLength();
        tail = lookBack > 0 ? text.slice(-lookBack) : '';
        out.enqueue(chunk);
      } catch {
        stop(out, STREAM_FAILED);
      } finally {
        clearTimeout(timer);
      }
    },
    cancel() {
      controller.abort();
      return reader?.cancel().catch(() => undefined);
    },
  });
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** Successful bodies are read up to maxBytes; a larger response is an error, not a truncated result. */
async function readResponseBody(response: Response, maxBytes: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Xero API response of ${declared} bytes exceeds the ${maxBytes} byte limit (XERO_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    // A timeout or a dropped connection goes on to execute(), which reports it as a transport error. Anything else
    // thrown while reading the body is replaced by a fixed text: its message is not ours.
    if (isTimeoutError(error) || isTransientNetworkError(error)) {
      throw error;
    }
    throw new Error('The Xero API response could not be read.');
  }
  const { bytes, exceeded } = read;
  if (exceeded) {
    throw new Error(`Xero API response exceeds the ${maxBytes} byte limit (XERO_MAX_RESPONSE_BYTES).`);
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) {
    return null;
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    return text;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * A URL a token may be sent to: https on exactly `host` (Xero's documented
 * host for it), no credentials, query or fragment. Loopback http is allowed
 * for local mocks; another host only with allowCustomHost. The value is
 * never quoted: it is configuration.
 */
function assertSafeUrl(value: string, host: string, name: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL.`);
  }
  if (parsed.username || parsed.password || value.includes('?') || value.includes('#')) {
    throw new ConfigError(`${name} must not contain credentials, a query string or a fragment.`);
  }
  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) return;
  if (parsed.protocol !== 'https:') {
    throw new ConfigError(`Refusing to send a token over a scheme other than https://. ${name} must use https://.`);
  }
  if (parsed.hostname.toLowerCase() === host || allowCustomHost) return;
  throw new ConfigError(`Refusing to send a token to that host: ${name} must be on ${host}. Set XERO_ALLOW_CUSTOM_BASE_URL=true to allow another host.`);
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
