// What goes back to the caller is matched against whole secrets only (docs/security.md, "Threat model"). Xero's data is passed
// on as it came: a text that only shares some characters with a secret is ordinary data, so nothing in it is replaced
// and nothing is withheld, and the answer is the same whatever the secrets of the instance. The whole secret, in each
// of its forms, is still removed, and audit records still have every piece of it redacted. The secrets of an instance:
// the refresh token (and the one Xero rotates to), the client secret, the access token after a renewal, the host's
// pseudonym key, and the Basic credentials made from the client id and secret (matched whole only).
import { describe, expect, it } from 'vitest';
import { FRAGMENT_LENGTH, redactDeep, SecretRedactor } from '../src/errors.js';
import { basicCredentials } from '../src/xero/client.js';
import {
  accessTokenFor,
  API,
  BASE,
  CLIENT_ID,
  CLIENT_SECRET,
  connect,
  g,
  rotatedFor,
  testGateway,
  texts,
} from './helpers.js';

/** Vendor-like refresh tokens that our own texts share nothing with. The third has a quote, a backslash and a slash. */
const KEY = 'Zq7pX2vK9mWb4TnR8yLc3HdJ6fGs1QeU'; // gitleaks:allow
const OTHER_KEY = 'Hd3Lc8yRn4TbWm9Kv2Xp7qZUeQ1sGf6J'; // gitleaks:allow
const ODD_KEY = 'Zq7"pX2\\vK9/mWb4+TnR8=yLc3';
const PSEUDONYM_KEY = 'Pk4mR9vXw2Lq7ZtN3bHc8YsJ5gFd1KeA'; // gitleaks:allow
const OTHER_PSEUDONYM_KEY = 'Wn5bT8cQx3Mv9RyL2kHd7JsF4gZp6EaU'; // gitleaks:allow
const MARKER = '‹redacted›';
const ITEM_ID = g(31);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A gateway whose item answers with the given fields beside its id. */
function gatewayFor(refreshToken: string, fields: Record<string, unknown>, options: { records?: unknown[]; pseudonymKey?: string } = {}) {
  return testGateway({
    accessToken: refreshToken,
    baseUrl: BASE,
    maxAttempts: 1,
    fetchImpl: async () => json({ Items: [{ ItemID: ITEM_ID, ...fields }] }),
    policy: {
      enableWrites: true,
      ...(options.records ? { audit: (record: unknown) => void options.records!.push(record) } : {}),
      ...(options.pseudonymKey ? { pseudonymKey: options.pseudonymKey } : {}),
    },
  });
}

/** Every piece of FRAGMENT_LENGTH characters of a value. */
function pieces(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
  return out;
}

/** Fields that hold pieces of a secret, as values, as field names and in a list, but never the whole of it. */
function piecesOf(secret: string): Record<string, unknown> {
  return {
    Name: `${secret.slice(0, 6)} ${secret.slice(5, 17)} ${secret.slice(0, -1)}`,
    [secret.slice(3, 9)]: secret.slice(10, 16),
    Lines: pieces(secret),
  };
}

/** Each secret of an instance with refresh token KEY and pseudonym key PSEUDONYM_KEY. */
const SECRETS: Record<string, string> = {
  'refresh token': KEY,
  'rotated refresh token': rotatedFor(KEY),
  'client secret': CLIENT_SECRET,
  'access token': accessTokenFor(KEY),
  'pseudonym key': PSEUDONYM_KEY,
};

describe('an answer that holds a piece of a secret', () => {
  for (const [name, secret] of Object.entries(SECRETS)) {
    it(`is passed on unchanged, as data and as text: ${name}`, async () => {
      const fields = piecesOf(secret);
      const result = await gatewayFor(KEY, fields, { pseudonymKey: PSEUDONYM_KEY }).callTool('get_item', { itemId: ITEM_ID });
      expect(result.isError, result.content[0]?.text).toBeUndefined();
      expect(result.structuredContent).toEqual({ item: { ItemID: ITEM_ID, ...fields } });
      expect(result.content[0]?.text.endsWith(JSON.stringify(result.structuredContent))).toBe(true);
      expect(JSON.stringify(result)).not.toContain(MARKER);
    });
  }

  it('is passed on unchanged for a piece of the Basic credentials: their beginning, middle and end', async () => {
    const basic = basicCredentials(CLIENT_ID, CLIENT_SECRET);
    const fields = { Name: basic.slice(0, 12), Code: basic.slice(8, 30), Description: basic.slice(-12) };
    const result = await gatewayFor(KEY, fields).callTool('get_item', { itemId: ITEM_ID });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ item: { ItemID: ITEM_ID, ...fields } });
  });

  it('is the same answer whatever the secrets of the instance', async () => {
    // Many short values that share five characters with the refresh token; one of them shares six.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const values = [...alphabet].map(next => `${KEY.slice(0, 5)}${next}`);
    expect(values.filter(value => KEY.includes(value))).toHaveLength(1);
    const fields = { Name: values.join(' '), Lines: values, Code: PSEUDONYM_KEY.slice(0, 12) };
    const result = await gatewayFor(KEY, fields, { pseudonymKey: PSEUDONYM_KEY }).callTool('get_item', { itemId: ITEM_ID });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ item: { ItemID: ITEM_ID, ...fields } });
    expect(result).toEqual(
      await gatewayFor(OTHER_KEY, fields, { pseudonymKey: OTHER_PSEUDONYM_KEY }).callTool('get_item', { itemId: ITEM_ID }),
    );
  });

  it('is not changed in an error text either: an unknown tool and an unknown field are named as they came', async () => {
    const piece = KEY.slice(4, 12);
    for (const call of [
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool(`get_item_${piece}`, {}),
      (gw: ReturnType<typeof gatewayFor>) => gw.callTool('get_item', { itemId: ITEM_ID, [piece]: 1 }),
    ]) {
      const result = await call(gatewayFor(KEY, {}));
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result).toEqual(await call(gatewayFor(OTHER_KEY, {})));
    }
  });

  it('is passed on unchanged on the MCP path too', async () => {
    // The server's client has the refresh token test-api-key-0001.
    const { mcpClient } = await connect({
      [`GET ${API}/Items/${ITEM_ID}`]: { body: { Items: [{ ItemID: ITEM_ID, Name: 'test-api-key', Code: 'api-key-0001' }] } },
    });
    const result = await mcpClient.callTool({ name: 'xero_get_item', arguments: { itemId: ITEM_ID } });
    expect(result.isError).toBeFalsy();
    const text = texts(result).join(' ');
    expect(text).toContain('"Name":"test-api-key"');
    expect(text).toContain('"Code":"api-key-0001"');
    expect(text).not.toContain(MARKER);
  });
});

describe('the whole secret', () => {
  it('is still removed in each of its forms, from values, keys and texts', async () => {
    for (const key of [KEY, ODD_KEY]) {
      for (const secret of [key, rotatedFor(key), CLIENT_SECRET, accessTokenFor(key), PSEUDONYM_KEY, basicCredentials(CLIENT_ID, CLIENT_SECRET)]) {
        const encoded = encodeURIComponent(secret);
        const escaped = JSON.stringify(secret).slice(1, -1);
        const fields = {
          Name: `before ${secret} after`,
          Code: `https://shop.example/?k=${encoded}`,
          Description: JSON.stringify({ k: secret }),
          [secret]: 1,
          Lines: [{ value: secret }],
        };
        const result = await gatewayFor(key, fields, { pseudonymKey: PSEUDONYM_KEY }).callTool('get_item', { itemId: ITEM_ID });
        expect(result.isError, secret).toBeUndefined();
        expect(result.structuredContent, secret).toEqual({
          item: {
            ItemID: ITEM_ID,
            Name: `before ${MARKER} after`,
            Code: `https://shop.example/?k=${MARKER}`,
            Description: `{"k":"${MARKER}"}`,
            [MARKER]: 1,
            Lines: [{ value: MARKER }],
          },
        });
        const serialised = JSON.stringify(result);
        for (const form of [secret, encoded, escaped]) expect(serialised, secret).not.toContain(form);
      }
    }
  });

  it('is still removed from an error text', async () => {
    const result = await gatewayFor(KEY, {}).callTool('get_item', { itemId: ITEM_ID, [KEY]: 1 });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain(MARKER);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });
});

// A refresh token that holds what looks like the start of an id: an id in the input can share a piece with it, or
// hold it whole.
const ID_KEY = 'c3d4e5f6-a7b8-4c9d'; // gitleaks:allow
const ID_SHARING_A_PIECE = 'c3d4e5f6-0000-4000-8000-000000000041';

describe('the values for the host log (resolveChange)', () => {
  it('keep a value that only shares a piece with a secret', () => {
    const change = gatewayFor(ID_KEY, {}).resolveChange('update_contact', { contactId: ID_SHARING_A_PIECE, name: 'Ny Navn' });
    expect(change.ok && change.change.values).toEqual({ contactId: ID_SHARING_A_PIECE, fields: 'name' });
  });

  it('leave out a value that holds a whole secret', () => {
    const contactId = `${ID_KEY}-8e0f-123456789abc`;
    const change = gatewayFor(ID_KEY, {}).resolveChange('update_contact', { contactId, name: 'Ny Navn' });
    expect(change.ok && change.change.values).toEqual({ fields: 'name' });
  });
});

describe('audit records', () => {
  it('still have every piece of the secret redacted: they never go back to the caller', async () => {
    const records: unknown[] = [];
    const gw = gatewayFor(ID_KEY, { ItemID: ID_SHARING_A_PIECE }, { records });
    const result = await gw.callTool('get_item', { itemId: ID_SHARING_A_PIECE });
    // The answer names the id as it came; the record has the piece redacted.
    expect(result.isError, result.content[0]?.text).toBeUndefined();
    expect(result.structuredContent).toEqual({ item: { ItemID: ID_SHARING_A_PIECE } });
    expect(records.length).toBeGreaterThanOrEqual(2);
    const written = JSON.stringify(records);
    expect(written).toContain(MARKER);
    expect(pieces(ID_KEY).filter(part => written.includes(part))).toEqual([]);
  });
});

describe('SecretRedactor', () => {
  it('matches and redacts whole secrets only; forRecords also takes every piece', () => {
    const redactor = new SecretRedactor().addSecret(KEY);
    const piece = KEY.slice(0, 12);
    expect(redactor.matches(piece)).toBe(false);
    expect(redactor.redact(`a ${piece} b`)).toBe(`a ${piece} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor)).toEqual({ [piece]: [piece] });
    expect(redactor.matches(`a ${KEY} b`)).toBe(true);
    expect(redactor.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);

    expect(redactor.forRecords.matches(piece)).toBe(true);
    expect(redactor.forRecords.redact(`a ${piece} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.forRecords.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactDeep({ [piece]: [piece] }, redactor.forRecords)).toEqual({ [MARKER]: [MARKER] });
  });

  it('replaces the longer of two secrets first, so one that contains another is removed whole', () => {
    const redactor = new SecretRedactor().addSecret(KEY.slice(0, 16)).addSecret(KEY);
    expect(redactor.redact(`a ${KEY} b`)).toBe(`a ${MARKER} b`);
    expect(redactor.redact(`a ${KEY.slice(0, 16)} b`)).toBe(`a ${MARKER} b`);
  });

  it('matches a derived value whole and never by piece, in records either', () => {
    // The Basic credentials: base64 of the public client id and the secret, so their beginning is known to anyone
    // who knows the id.
    const derived = basicCredentials(CLIENT_ID, KEY);
    const redactor = new SecretRedactor().addSecret(KEY).addDerived(derived);
    expect(redactor.matches(derived)).toBe(true);
    expect(redactor.redact(`Basic ${derived}`)).toBe(`Basic ${MARKER}`);
    for (const view of [redactor, redactor.forRecords]) {
      for (const part of [derived.slice(0, 12), derived.slice(8, 30), derived.slice(-12)]) {
        expect(view.matches(part), part).toBe(false);
        expect(view.redact(`a ${part} b`), part).toBe(`a ${part} b`);
      }
    }
    // The secret itself is still taken by piece in records.
    expect(redactor.forRecords.matches(KEY.slice(0, 8))).toBe(true);
  });

  it('keeps a derived value derived, and the other secrets, when an access token is let go', () => {
    const token = accessTokenFor(KEY);
    const derived = basicCredentials(CLIENT_ID, KEY);
    const redactor = new SecretRedactor().addSecret(KEY).addDerived(derived).addSecret(token);
    redactor.removeSecret(token);
    expect(redactor.matches(token)).toBe(false);
    expect(redactor.forRecords.matches(token.slice(0, 8))).toBe(false);
    expect(redactor.matches(derived)).toBe(true);
    expect(redactor.forRecords.matches(derived.slice(0, 12))).toBe(false);
    expect(redactor.matches(KEY)).toBe(true);
    expect(redactor.forRecords.matches(KEY.slice(0, 8))).toBe(true);
  });
});
