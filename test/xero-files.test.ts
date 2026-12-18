// Files in and out of Xero (src/attachments.ts, shared): xero_attach_file checks a file with decodeFileInput,
// xero_get_attachment answers with the host's link (never the bytes), and the gateway's openFile streams the file.
import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { FILE_LINKS_UNAVAILABLE, MAX_INLINE_IMAGE_BYTES, FILE_LINK_TOOLS, xeroGatewayTools, xeroToolCatalog } from '../src/gateway.js';
import { STREAM_KEY_REFUSED } from '../src/xero/client.js';
import { ATTACHMENT_MAX_BASE64, ATTACHMENT_MAX_BYTES } from '../src/xero/changes.js';
import { API, g, testGateway, texts, TENANT } from './helpers.js';

const KEY = 'fz7-Kq2Lp9-Wm4Xc8Rn'; // gitleaks:allow (a test value, not a key)
const RECORD = `${API}/Invoices/${g(3)}/Attachments`;
const PDF = Buffer.from('%PDF-1.4\n%made up\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const LINK = { url: 'https://host.test/f/abc', expiresAt: '2026-12-18T12:15:00Z' };

interface Listed {
  id: string;
  name: string;
  mime?: string;
  bytes: Uint8Array;
  headers?: Record<string, string>;
  status?: number;
}

/** A fake Xero with one invoice's attachments: the list as JSON, each file as its bytes. Other requests answer 404. */
function fakeXero(files: Listed[] = [], put?: (url: string, init: RequestInit) => Response) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input).split('?')[0] ?? '';
    const method = init?.method ?? 'GET';
    if (method === 'PUT' && put) return put(url, init ?? {});
    if (method === 'GET' && url === RECORD) {
      return Response.json({
        Attachments: files.map(file => ({
          AttachmentID: file.id,
          FileName: file.name,
          ...(file.mime ? { MimeType: file.mime } : {}),
          ContentLength: file.bytes.byteLength,
          Url: `${RECORD}/${file.id}`,
        })),
      });
    }
    const file = files.find(entry => method === 'GET' && url === `${RECORD}/${entry.id}`);
    if (file) {
      return new Response(file.bytes, {
        status: file.status ?? 200,
        headers: { 'content-type': file.mime ?? 'application/octet-stream', ...file.headers },
      });
    }
    return Response.json({ Message: 'not found' }, { status: 404 });
  });
}

function setup(files: Listed[] = [], options: { links?: boolean; put?: (url: string, init: RequestInit) => Response } = {}) {
  const fetchImpl = fakeXero(files, options.put);
  const fileLinks = vi.fn(async () => LINK);
  const gw = testGateway({
    accessToken: KEY,
    fetchImpl,
    policy: { enableWrites: true },
    maxAttempts: 1,
    ...(options.links === false ? {} : { fileLinks }),
  });
  const calls = () =>
    (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>).map(([url, init]) => ({
      method: init?.method ?? 'GET',
      url,
      body: init?.body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    }));
  return { gw, fetchImpl, fileLinks, calls };
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

const attach = (contentType: string, content: Uint8Array | string, fileName: string) => ({
  recordType: 'Invoices',
  recordId: g(3),
  fileName,
  contentType,
  contentBase64: typeof content === 'string' ? content : Buffer.from(content).toString('base64'),
});

describe('attach_file: files in', () => {
  it('carries the file mark in the catalog, and the base64 limit in the schema', () => {
    const entry = xeroToolCatalog.find(tool => tool.name === 'attach_file')!;
    expect(entry.file).toEqual({
      field: 'contentBase64',
      nameField: 'fileName',
      typeField: 'contentType',
      maxBytes: ATTACHMENT_MAX_BYTES,
      types: ['pdf', 'jpeg', 'png', 'gif', 'tiff'],
    });
    expect(ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
    const schema = xeroGatewayTools.find(tool => tool.name === 'attach_file')!.inputSchema as {
      properties: Record<string, { maxLength?: number }>;
    };
    expect(schema.properties.contentBase64?.maxLength).toBe(ATTACHMENT_MAX_BASE64);
    // Only the tool that puts a file in has the mark.
    expect(xeroToolCatalog.filter(tool => tool.file).map(tool => tool.name)).toEqual(['attach_file']);
  });

  it('takes text, CSV, xlsx and docx as well, once the base64 and the size have passed and the bytes fit the type', async () => {
    const sent: Array<{ url: string; type: string; body: Buffer }> = [];
    const { gw } = setup([], {
      put: (url, init) => {
        sent.push({ url, type: (init.headers as Record<string, string>)['Content-Type'] ?? '', body: Buffer.from(init.body as Uint8Array) });
        return Response.json({ Attachments: [{ AttachmentID: g(31), FileName: 'x' }] });
      },
    });
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00]);
    for (const [type, content, name] of [
      ['text/plain', Buffer.from('Kvittering: kaffe 45,00 kr.\n'), 'note.txt'],
      ['text/csv', Buffer.from('dato;beløb\n2026-12-01;45,00\n'), 'linjer.csv'],
      ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', zip, 'ark.xlsx'],
      ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip, 'brev.docx'],
      ['application/pdf', PDF, 'bilag.pdf'],
    ] as const) {
      const result = await gw.callTool('attach_file', attach(type, content, name));
      expect(result.isError, texts(result).join(' ')).toBeUndefined();
    }
    expect(sent.map(entry => entry.type)).toEqual([
      'text/plain',
      'text/csv',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/pdf',
    ]);
    expect(sent[4]!.body.equals(PDF)).toBe(true);
  });

  it('refuses, before anything is sent, a file whose bytes are not the given type, loose base64 and a data: prefix', async () => {
    const { gw, fetchImpl } = setup();
    const refused = [
      attach('image/png', PDF, 'bilag.png'),
      attach('application/pdf', PNG, 'bilag.pdf'),
      attach('text/plain', PDF, 'bilag.txt'),
      attach('text/plain', Buffer.from([0x41, 0x00, 0x42]), 'nul.txt'),
      attach('text/csv', Buffer.from([0xff, 0xfe, 0x41]), 'latin.csv'),
      attach('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', Buffer.from('not a zip'), 'ark.xlsx'),
      attach('application/pdf', `${PDF.toString('base64').slice(0, 8)}\n${PDF.toString('base64').slice(8)}`, 'bilag.pdf'),
      attach('application/pdf', `data:application/pdf;base64,${PDF.toString('base64')}`, 'bilag.pdf'),
    ];
    for (const input of refused) {
      const result = await gw.callTool('attach_file', input);
      expect(result.isError).toBe(true);
      // The messages are our own: none repeats the content.
      expect(texts(result).join(' ')).not.toContain(input.contentBase64.slice(0, 12));
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a file over 10 MB from the length of its base64', async () => {
    const { gw, fetchImpl } = setup();
    const result = await gw.callTool('attach_file', attach('application/pdf', 'A'.repeat(ATTACHMENT_MAX_BASE64 + 4), 'stor.pdf'));
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('get_attachment: a file out as a link', () => {
  it('is refused before anything is sent when the host gives no file links', async () => {
    const { gw, fetchImpl } = setup([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: PDF }], { links: false });
    const result = await gw.callTool('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toContain(FILE_LINKS_UNAVAILABLE);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks the host for a link with the ids only and answers with it, never with the bytes', async () => {
    const { gw, fileLinks, calls } = setup([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: PDF }]);
    const result = await gw.callTool('get_attachment', { recordType: 'Invoices', recordId: g(3).toUpperCase(), attachmentId: g(30) });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(fileLinks).toHaveBeenCalledWith({
      tool: 'get_attachment',
      ids: { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) },
      fileName: 'bilag.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.byteLength,
    });
    expect(result.structuredContent).toEqual({
      attachment: { fileName: 'bilag.pdf', contentType: 'application/pdf', sizeBytes: PDF.byteLength, ...LINK },
    });
    expect(result.shown).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(PDF.toString('base64'));
    // Only the list was read: a PDF is not fetched to make a link.
    expect(calls().map(call => call.url.split('?')[0])).toEqual([RECORD]);
    expect(FILE_LINK_TOOLS).toEqual(['get_attachment']);
  });

  it('also shows a small PNG as an image, read with its type as Accept and the organization in the header', async () => {
    const { gw, calls } = setup([{ id: g(32), name: 'kvittering.png', mime: 'image/png', bytes: PNG }]);
    const result = await gw.callTool('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(32) });
    expect(result.isError, texts(result).join(' ')).toBeUndefined();
    expect(result.shown).toEqual([{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }]);
    const content = calls()[1]!;
    expect(content.url).toBe(`${RECORD}/${g(32)}`);
    expect(content.headers.Accept).toBe('image/png');
    expect(content.headers['xero-tenant-id']).toBe(TENANT);
    expect(content.headers.Authorization).toMatch(/^Bearer /);
  });

  it('shows no image for a picture over the limit, and gives an active type on as application/octet-stream', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_INLINE_IMAGE_BYTES)]);
    const { gw, calls } = setup([
      { id: g(33), name: 'stor.png', mime: 'image/png', bytes: big },
      { id: g(34), name: 'side.html', mime: 'text/html', bytes: Buffer.from('<p>x</p>') },
    ]);
    const image = await gw.callTool('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(33) });
    expect(image.shown).toBeUndefined();
    expect(calls()).toHaveLength(1);
    const page = await gw.callTool('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(34) });
    expect((page.structuredContent as { attachment: { contentType: string } }).attachment.contentType).toBe('application/octet-stream');
  });

  it('refuses an attachment that is not on the record', async () => {
    const { gw, fileLinks } = setup([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: PDF }]);
    const result = await gw.callTool('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(39) });
    expect(result.isError).toBe(true);
    expect(fileLinks).not.toHaveBeenCalled();
  });
});

describe('openFile: the file behind a link', () => {
  it('streams the file with its current name, type and size', async () => {
    const { gw, calls } = setup([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: PDF }]);
    const opened = await gw.openFile('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect({ fileName: opened.fileName, contentType: opened.contentType, sizeBytes: opened.sizeBytes }).toEqual({
      fileName: 'bilag.pdf',
      contentType: 'application/pdf',
      sizeBytes: PDF.byteLength,
    });
    expect((await readAll(opened.body)).equals(PDF)).toBe(true);
    expect(calls()[1]!.headers.Accept).toBe('application/pdf');
  });

  it('refuses a tool that shows no file, ids that do not pass the schema, and a tool turned off', async () => {
    const { gw, fetchImpl } = setup([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: PDF }]);
    const notFiles = await gw.openFile('list_attachments', { recordType: 'Invoices', recordId: g(3) });
    expect(notFiles.ok).toBe(false);
    const badIds = await gw.openFile('get_attachment', { recordType: 'Accounts', recordId: g(3), attachmentId: g(30) });
    expect(badIds.ok).toBe(false);
    const extra = await gw.openFile('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30), other: 'x' });
    expect(extra.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();

    const off = testGateway({
      accessToken: KEY,
      fetchImpl: fakeXero([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: PDF }]),
      policy: { disabledTools: ['get_attachment'] },
    });
    expect((await off.openFile('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) })).ok).toBe(false);
  });

  it('stops the stream when the file holds a key of the connection', async () => {
    const { gw } = setup([{ id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: Buffer.from(`%PDF-1.4\n${KEY}\n`) }]);
    const opened = await gw.openFile('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    await expect(readAll(opened.body)).rejects.toThrow(STREAM_KEY_REFUSED);
  });

  it('follows no redirect from Xero', async () => {
    const { gw } = setup([
      { id: g(30), name: 'bilag.pdf', mime: 'application/pdf', bytes: new Uint8Array(0), status: 302, headers: { location: 'https://files.test/x' } },
    ]);
    const opened = await gw.openFile('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) });
    expect(opened.ok).toBe(false);
    if (opened.ok) return;
    expect(texts(opened.result).join(' ')).toContain('redirect');
  });
});

describe('the client: a file as a stream', () => {
  it('renews the access token once on a 401 and sends the request again', async () => {
    let refused = false;
    const inner = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input).split('?')[0] ?? '';
      if (url === RECORD) return Response.json({ Attachments: [{ AttachmentID: g(30), FileName: 'bilag.pdf', MimeType: 'application/pdf' }] });
      if (!refused) {
        refused = true;
        return new Response(null, { status: 401 });
      }
      return new Response(PDF, { status: 200, headers: { 'content-type': 'application/pdf', 'content-length': String(PDF.byteLength) } });
    });
    const gw = testGateway({ accessToken: KEY, fetchImpl: inner, maxAttempts: 1 });
    const opened = await gw.openFile('get_attachment', { recordType: 'Invoices', recordId: g(3), attachmentId: g(30) });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect((await readAll(opened.body)).equals(PDF)).toBe(true);
    const contentCalls = (inner.mock.calls as unknown as Array<[string, RequestInit]>).filter(([url]) => url !== RECORD);
    expect(contentCalls).toHaveLength(2);
  });
});
