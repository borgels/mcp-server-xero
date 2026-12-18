import {
  FILE_LINKS_UNAVAILABLE,
  fileReference,
  inlineImage,
  MAX_INLINE_IMAGE_BYTES,
  readStreamUpTo,
  safeContentType,
  safeFileName,
  withImages,
  type InlineImage,
} from '../attachments.js';
import { XeroHttpError, XeroTokenError } from '../errors.js';
import { encodePathParam } from '../path-params.js';
import { ACCOUNTING, CONNECTIONS_PATH, type QueryValue, type UpstreamClient } from './client.js';
import { currentFileLinks } from './policy.js';
import { fromXeroDate, isGuid, xeroDateTime } from './values.js';

/**
 * Reads from the Xero Accounting API, after Xero's published OpenAPI document
 * (https://github.com/XeroAPI/Xero-OpenAPI, xero_accounting.yaml) and
 * https://developer.xero.com/documentation/api/accounting/overview. From
 * those:
 *
 * - Every request names the organization in the `xero-tenant-id` header (the
 *   client sets it; no input here can). The list of organizations a
 *   connection covers is https://api.xero.com/connections.
 * - Answers wrap their records in an envelope: `{ "Invoices": [...] }`,
 *   `{ "Contacts": [...] }`, also for a single record. Field names are
 *   PascalCase; dates are `/Date(1518685950940+0000)/`.
 * - Lists take `page` (from 1) and `pageSize` (at most 1000), filters as
 *   parameters (`Statuses`, `ContactIDs`, `searchTerm`) and in `where`, an
 *   expression in Xero's own filter language. `where` is only ever built here
 *   from validated enums, GUIDs and dates, never from text a caller gave.
 *
 * Every answer is cleaned the same way before it is given on: bank details
 * (a contact's `BankAccountDetails` and `BatchPayments`, an account's
 * `BankAccountNumber`) are left out, Xero's dates become ISO dates
 * (`YYYY-MM-DD`, or a timestamp when there is a time), the duplicate
 * `...DateString` fields are dropped, and a record must have the id that was
 * asked for.
 */

export type Json = Record<string, unknown>;

/** An answer that is not shaped as documented: our own text, nothing of the answer. */
export class UnexpectedAnswerError extends Error {
  constructor() {
    super('Xero answered without the expected data. Nothing in the answer was used.');
    this.name = 'UnexpectedAnswerError';
  }
}

/** Keys never given on from an answer, at any depth: bank details. */
export const HIDDEN_KEYS: ReadonlySet<string> = new Set(['BankAccountDetails', 'BankAccountNumber', 'BankAccountName', 'BatchPayments']);

/**
 * Lists in which Xero reports a problem inside a successful answer
 * (`ValidationErrors`, `Warnings`, each entry a `Message` Xero wrote). Only
 * their number is given on (`ValidationErrorsCount`, ...): their text is the
 * vendor's, and may quote input.
 */
const VENDOR_MESSAGE_LISTS: ReadonlySet<string> = new Set(['ValidationErrors', 'Warnings', 'Errors']);

/** Clean one value from an answer (see the module comment). Depth-limited. */
export function clean(value: unknown, depth = 0): unknown {
  if (depth > 30) return null;
  if (Array.isArray(value)) return value.map(entry => clean(entry, depth + 1));
  if (value && typeof value === 'object') {
    const out: Json = {};
    for (const [key, entry] of Object.entries(value)) {
      if (HIDDEN_KEYS.has(key) || key.endsWith('DateString')) continue;
      if (VENDOR_MESSAGE_LISTS.has(key)) {
        out[`${key}Count`] = Array.isArray(entry) ? entry.length : 0;
        continue;
      }
      out[key] = clean(entry, depth + 1);
    }
    return out;
  }
  return fromXeroDate(value);
}

/** The records of an envelope (`{ "<key>": [...] }`), cleaned, plus Xero's paging when it gives it. */
export function records(answer: unknown, key: string): { rows: Json[]; pagination?: Json } {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new UnexpectedAnswerError();
  const list = (answer as Json)[key];
  if (!Array.isArray(list) || list.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new UnexpectedAnswerError();
  }
  const pagination = (answer as Json).pagination;
  return {
    rows: list.map(row => clean(row) as Json),
    ...(pagination && typeof pagination === 'object' && !Array.isArray(pagination) ? { pagination: clean(pagination) as Json } : {}),
  };
}

/** The one record of an envelope with the id that was asked for, cleaned; anything else is refused. */
export function oneRecord(answer: unknown, key: string, idKey: string, id: string): Json {
  const { rows } = records(answer, key);
  const found = rows.find(row => typeof row[idKey] === 'string' && (row[idKey] as string).toLowerCase() === id.toLowerCase());
  if (!found) throw new UnexpectedAnswerError();
  return found;
}

/** A path in the Accounting API. */
export const api = (rest: string) => `${ACCOUNTING}${rest}`;

/** A path in the Accounting API to one record named by a GUID. */
export function recordPath(collection: string, id: string, name: string, rest = ''): string {
  if (!isGuid(id)) throw new Error(`${name} must be a GUID.`);
  return api(`/${collection}/${encodePathParam(id.toLowerCase(), name)}${rest}`);
}

/** `where` from conditions built here (see the module comment); undefined when there are none. */
function where(conditions: Array<string | undefined>): string | undefined {
  const given = conditions.filter((entry): entry is string => entry !== undefined);
  return given.length > 0 ? given.join(' AND ') : undefined;
}

const guidValue = (id: string) => `Guid("${id.toLowerCase()}")`;

function dateRange(field: string, from?: string, to?: string): Array<string | undefined> {
  return [from ? `${field}>=${xeroDateTime(from)}` : undefined, to ? `${field}<=${xeroDateTime(to)}` : undefined];
}

function paging(input: { page?: number; pageSize?: number }): Record<string, QueryValue> {
  return { page: input.page ?? 1, pageSize: input.pageSize ?? 50 };
}

// ---------------------------------------------------------------------------
// Fixed lists from the OpenAPI document

export const INVOICE_TYPES = ['ACCREC', 'ACCPAY'] as const;
export const INVOICE_STATUSES = ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'PAID', 'VOIDED', 'DELETED'] as const;
export const CREDIT_NOTE_TYPES = ['ACCRECCREDIT', 'ACCPAYCREDIT'] as const;
export const QUOTE_STATUSES = ['DRAFT', 'SENT', 'DECLINED', 'ACCEPTED', 'INVOICED', 'DELETED'] as const;
export const PURCHASE_ORDER_STATUSES = ['DRAFT', 'SUBMITTED', 'AUTHORISED', 'BILLED', 'DELETED'] as const;
export const MANUAL_JOURNAL_STATUSES = ['DRAFT', 'POSTED', 'DELETED', 'VOIDED', 'ARCHIVED'] as const;
export const PAYMENT_STATUSES = ['AUTHORISED', 'DELETED'] as const;
export const PAYMENT_TYPES = [
  'ACCRECPAYMENT',
  'ACCPAYPAYMENT',
  'ARCREDITPAYMENT',
  'APCREDITPAYMENT',
  'AROVERPAYMENTPAYMENT',
  'ARPREPAYMENTPAYMENT',
  'APPREPAYMENTPAYMENT',
  'APOVERPAYMENTPAYMENT',
] as const;
export const BANK_TRANSACTION_TYPES = [
  'RECEIVE',
  'SPEND',
  'RECEIVE-OVERPAYMENT',
  'RECEIVE-PREPAYMENT',
  'SPEND-OVERPAYMENT',
  'SPEND-PREPAYMENT',
  'RECEIVE-TRANSFER',
  'SPEND-TRANSFER',
] as const;
export const ACCOUNT_CLASSES = ['ASSET', 'EQUITY', 'EXPENSE', 'LIABILITY', 'REVENUE'] as const;
export const REPORT_TIMEFRAMES = ['MONTH', 'QUARTER', 'YEAR'] as const;
/** The records a file can be attached to, by their collection in the API. */
export const ATTACHABLE = ['Invoices', 'CreditNotes', 'BankTransactions', 'Contacts', 'ManualJournals', 'Quotes', 'PurchaseOrders'] as const;
export type Attachable = (typeof ATTACHABLE)[number];

// ---------------------------------------------------------------------------
// Connection and organization

/** Why the connection check failed: a fixed code, with our own text. */
const CONNECTION_REASONS = {
  access_refused:
    "Xero refused the app's access: the connection was withdrawn or has expired (a refresh token not used for 60 days). Connect the organization again.",
  organisation_not_connected:
    'The organization is not among those this connection covers: it was disconnected from the app in Xero. Connect it again.',
  no_permission: 'Xero refused to show the organization: the connection does not have the access it needs. Connect it again with all permissions.',
  throttled: "Xero is throttling this organization's calls (60 a minute, 5,000 a day). Retry later.",
  unavailable: 'Xero is not available right now. Retry later.',
  failed: 'The check could not reach Xero. Retry later.',
} as const;

export type ConnectionReason = keyof typeof CONNECTION_REASONS;

function connectionFailure(error: unknown): { reason: ConnectionReason; httpStatus?: number } {
  if (error instanceof XeroTokenError) return { reason: 'access_refused', httpStatus: error.status };
  if (error instanceof XeroHttpError) {
    const status = error.status;
    if (status === 401) return { reason: 'access_refused', httpStatus: status };
    if (status === 403) return { reason: 'no_permission', httpStatus: status };
    if (status === 429) return { reason: 'throttled', httpStatus: status };
    if (status >= 500) return { reason: 'unavailable', httpStatus: status };
    return { reason: 'failed', httpStatus: status };
  }
  return { reason: 'failed' };
}

/**
 * Whether the connection works for this instance's organization: the
 * organization is among those the connection covers, and Xero shows it. On
 * failure the answer has `connected: false`, a fixed `reason` code and our
 * own `message`, never Xero's text. Only the instance's own organization is
 * named; other organizations the same login may cover are only counted.
 */
export async function checkConnection(client: UpstreamClient): Promise<Json> {
  let connections: unknown;
  try {
    connections = await client.get(CONNECTIONS_PATH);
  } catch (error) {
    const failure = connectionFailure(error);
    return { connected: false, ...failure, message: CONNECTION_REASONS[failure.reason] };
  }
  if (!Array.isArray(connections)) throw new UnexpectedAnswerError();
  const own = connections.find(
    entry =>
      entry &&
      typeof entry === 'object' &&
      typeof (entry as Json).tenantId === 'string' &&
      ((entry as Json).tenantId as string).toLowerCase() === client.tenantId,
  ) as Json | undefined;
  if (!own) {
    return {
      connected: false,
      reason: 'organisation_not_connected',
      message: CONNECTION_REASONS.organisation_not_connected,
      otherOrganisations: connections.length,
    };
  }
  try {
    const organisation = records(await client.get(api('/Organisation')), 'Organisations').rows[0];
    if (!organisation) throw new UnexpectedAnswerError();
    return {
      connected: true,
      tenantType: typeof own.tenantType === 'string' ? own.tenantType : null,
      organisation: {
        Name: organisation.Name ?? null,
        LegalName: organisation.LegalName ?? null,
        CountryCode: organisation.CountryCode ?? null,
        BaseCurrency: organisation.BaseCurrency ?? null,
        Version: organisation.Version ?? null,
        OrganisationStatus: organisation.OrganisationStatus ?? null,
        IsDemoCompany: organisation.IsDemoCompany ?? null,
      },
    };
  } catch (error) {
    if (error instanceof UnexpectedAnswerError) throw error;
    const failure = connectionFailure(error);
    return { connected: false, ...failure, message: CONNECTION_REASONS[failure.reason] };
  }
}

export async function getOrganisation(client: UpstreamClient): Promise<Json> {
  const organisation = records(await client.get(api('/Organisation')), 'Organisations').rows[0];
  if (!organisation) throw new UnexpectedAnswerError();
  return { organisation };
}

// ---------------------------------------------------------------------------
// Contacts

export async function listContacts(
  client: UpstreamClient,
  input: { search?: string; kind?: 'customer' | 'supplier'; includeArchived?: boolean; page?: number; pageSize?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/Contacts'), {
      searchTerm: input.search,
      where: where([input.kind === 'customer' ? 'IsCustomer==true' : input.kind === 'supplier' ? 'IsSupplier==true' : undefined]),
      includeArchived: input.includeArchived,
      summaryOnly: true,
      order: 'Name ASC',
      ...paging(input),
    }),
    'Contacts',
  );
  return { contacts: rows, ...(pagination ? { pagination } : {}) };
}

export async function getContact(client: UpstreamClient, input: { contactId: string }): Promise<Json> {
  return { contact: oneRecord(await client.get(recordPath('Contacts', input.contactId, 'contactId')), 'Contacts', 'ContactID', input.contactId) };
}

// ---------------------------------------------------------------------------
// Invoices and bills

export async function listInvoices(
  client: UpstreamClient,
  input: {
    type?: (typeof INVOICE_TYPES)[number];
    statuses?: string[];
    contactId?: string;
    from?: string;
    to?: string;
    dueFrom?: string;
    dueTo?: string;
    search?: string;
    page?: number;
    pageSize?: number;
  },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/Invoices'), {
      where: where([
        input.type ? `Type=="${input.type}"` : undefined,
        ...dateRange('Date', input.from, input.to),
        ...dateRange('DueDate', input.dueFrom, input.dueTo),
      ]),
      Statuses: input.statuses,
      ContactIDs: input.contactId ? [input.contactId.toLowerCase()] : undefined,
      searchTerm: input.search,
      summaryOnly: true,
      order: 'Date DESC',
      ...paging(input),
    }),
    'Invoices',
  );
  return { invoices: rows, ...(pagination ? { pagination } : {}) };
}

export async function getInvoice(client: UpstreamClient, input: { invoiceId: string }): Promise<Json> {
  return { invoice: oneRecord(await client.get(recordPath('Invoices', input.invoiceId, 'invoiceId')), 'Invoices', 'InvoiceID', input.invoiceId) };
}

// ---------------------------------------------------------------------------
// Credit notes

export async function listCreditNotes(
  client: UpstreamClient,
  input: { type?: (typeof CREDIT_NOTE_TYPES)[number]; status?: string; contactId?: string; from?: string; to?: string; page?: number; pageSize?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/CreditNotes'), {
      where: where([
        input.type ? `Type=="${input.type}"` : undefined,
        input.status ? `Status=="${input.status}"` : undefined,
        input.contactId ? `Contact.ContactID==${guidValue(input.contactId)}` : undefined,
        ...dateRange('Date', input.from, input.to),
      ]),
      order: 'Date DESC',
      ...paging(input),
    }),
    'CreditNotes',
  );
  return { creditNotes: rows, ...(pagination ? { pagination } : {}) };
}

export async function getCreditNote(client: UpstreamClient, input: { creditNoteId: string }): Promise<Json> {
  return {
    creditNote: oneRecord(
      await client.get(recordPath('CreditNotes', input.creditNoteId, 'creditNoteId')),
      'CreditNotes',
      'CreditNoteID',
      input.creditNoteId,
    ),
  };
}

// ---------------------------------------------------------------------------
// Payments and bank transactions

export async function listPayments(
  client: UpstreamClient,
  input: { from?: string; to?: string; status?: string; paymentType?: string; invoiceId?: string; page?: number; pageSize?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/Payments'), {
      where: where([
        ...dateRange('Date', input.from, input.to),
        input.status ? `Status=="${input.status}"` : undefined,
        input.paymentType ? `PaymentType=="${input.paymentType}"` : undefined,
        input.invoiceId ? `Invoice.InvoiceID==${guidValue(input.invoiceId)}` : undefined,
      ]),
      order: 'Date DESC',
      ...paging(input),
    }),
    'Payments',
  );
  return { payments: rows, ...(pagination ? { pagination } : {}) };
}

export async function getPayment(client: UpstreamClient, input: { paymentId: string }): Promise<Json> {
  return { payment: oneRecord(await client.get(recordPath('Payments', input.paymentId, 'paymentId')), 'Payments', 'PaymentID', input.paymentId) };
}

export async function listBankTransactions(
  client: UpstreamClient,
  input: { from?: string; to?: string; type?: string; status?: string; bankAccountId?: string; page?: number; pageSize?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/BankTransactions'), {
      where: where([
        ...dateRange('Date', input.from, input.to),
        input.type ? `Type=="${input.type}"` : undefined,
        input.status ? `Status=="${input.status}"` : undefined,
        input.bankAccountId ? `BankAccount.AccountID==${guidValue(input.bankAccountId)}` : undefined,
      ]),
      order: 'Date DESC',
      ...paging(input),
    }),
    'BankTransactions',
  );
  return { bankTransactions: rows, ...(pagination ? { pagination } : {}) };
}

export async function getBankTransaction(client: UpstreamClient, input: { bankTransactionId: string }): Promise<Json> {
  return {
    bankTransaction: oneRecord(
      await client.get(recordPath('BankTransactions', input.bankTransactionId, 'bankTransactionId')),
      'BankTransactions',
      'BankTransactionID',
      input.bankTransactionId,
    ),
  };
}

// ---------------------------------------------------------------------------
// Settings read for bookkeeping: accounts, tax rates, tracking, items

export async function listAccounts(
  client: UpstreamClient,
  input: { accountClass?: string; bankAccountsOnly?: boolean; includeArchived?: boolean },
): Promise<Json> {
  const { rows } = records(
    await client.get(api('/Accounts'), {
      where: where([
        input.accountClass ? `Class=="${input.accountClass}"` : undefined,
        input.bankAccountsOnly ? 'Type=="BANK"' : undefined,
        input.includeArchived ? undefined : 'Status=="ACTIVE"',
      ]),
      order: 'Code ASC',
    }),
    'Accounts',
  );
  return { accounts: rows };
}

export async function listTaxRates(client: UpstreamClient): Promise<Json> {
  return { taxRates: records(await client.get(api('/TaxRates')), 'TaxRates').rows };
}

export async function listTrackingCategories(client: UpstreamClient): Promise<Json> {
  return { trackingCategories: records(await client.get(api('/TrackingCategories')), 'TrackingCategories').rows };
}

export async function listItems(client: UpstreamClient): Promise<Json> {
  return { items: records(await client.get(api('/Items'), { order: 'Code ASC' }), 'Items').rows };
}

export async function getItem(client: UpstreamClient, input: { itemId: string }): Promise<Json> {
  return { item: oneRecord(await client.get(recordPath('Items', input.itemId, 'itemId')), 'Items', 'ItemID', input.itemId) };
}

// ---------------------------------------------------------------------------
// Quotes, purchase orders, manual journals

export async function listQuotes(
  client: UpstreamClient,
  input: { status?: string; contactId?: string; from?: string; to?: string; page?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/Quotes'), {
      Status: input.status,
      ContactID: input.contactId?.toLowerCase(),
      DateFrom: input.from,
      DateTo: input.to,
      order: 'Date DESC',
      page: input.page ?? 1,
    }),
    'Quotes',
  );
  return { quotes: rows, ...(pagination ? { pagination } : {}) };
}

export async function getQuote(client: UpstreamClient, input: { quoteId: string }): Promise<Json> {
  return { quote: oneRecord(await client.get(recordPath('Quotes', input.quoteId, 'quoteId')), 'Quotes', 'QuoteID', input.quoteId) };
}

export async function listPurchaseOrders(
  client: UpstreamClient,
  input: { status?: string; from?: string; to?: string; page?: number; pageSize?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/PurchaseOrders'), {
      Status: input.status,
      DateFrom: input.from,
      DateTo: input.to,
      order: 'Date DESC',
      ...paging(input),
    }),
    'PurchaseOrders',
  );
  return { purchaseOrders: rows, ...(pagination ? { pagination } : {}) };
}

export async function getPurchaseOrder(client: UpstreamClient, input: { purchaseOrderId: string }): Promise<Json> {
  return {
    purchaseOrder: oneRecord(
      await client.get(recordPath('PurchaseOrders', input.purchaseOrderId, 'purchaseOrderId')),
      'PurchaseOrders',
      'PurchaseOrderID',
      input.purchaseOrderId,
    ),
  };
}

export async function listManualJournals(
  client: UpstreamClient,
  input: { status?: string; from?: string; to?: string; page?: number; pageSize?: number },
): Promise<Json> {
  const { rows, pagination } = records(
    await client.get(api('/ManualJournals'), {
      where: where([input.status ? `Status=="${input.status}"` : undefined, ...dateRange('Date', input.from, input.to)]),
      order: 'Date DESC',
      ...paging(input),
    }),
    'ManualJournals',
  );
  return { manualJournals: rows, ...(pagination ? { pagination } : {}) };
}

export async function getManualJournal(client: UpstreamClient, input: { manualJournalId: string }): Promise<Json> {
  return {
    manualJournal: oneRecord(
      await client.get(recordPath('ManualJournals', input.manualJournalId, 'manualJournalId')),
      'ManualJournals',
      'ManualJournalID',
      input.manualJournalId,
    ),
  };
}

// ---------------------------------------------------------------------------
// Attachments: the list, and one file as a link (src/attachments.ts). The bytes never go into an answer.

export async function listAttachments(client: UpstreamClient, input: { recordType: Attachable; recordId: string }): Promise<Json> {
  const { rows } = records(await client.get(recordPath(input.recordType, input.recordId, 'recordId', '/Attachments')), 'Attachments');
  return { attachments: rows };
}

/** The download name when Xero gives none that can be used: fixed, never built from a value. */
export const FALLBACK_ATTACHMENT_NAME = 'xero-attachment';

/** An attachment named by its record and its AttachmentID: the ids a file link carries. */
export interface AttachmentIds {
  recordType: Attachable;
  recordId: string;
  attachmentId: string;
}

/** An attachment's name, type and size as Xero lists them, made safe. */
interface AttachmentMetadata {
  fileName: string;
  contentType: string;
  sizeBytes?: number;
}

/**
 * The attachment's metadata from the record's list of attachments (Xero has no read of one attachment's metadata).
 * An id that is not on the list is refused with our own text.
 */
async function attachmentMetadata(client: UpstreamClient, input: AttachmentIds): Promise<AttachmentMetadata> {
  if (!isGuid(input.attachmentId)) throw new Error('attachmentId must be a GUID.');
  const { rows } = records(await client.get(recordPath(input.recordType, input.recordId, 'recordId', '/Attachments')), 'Attachments');
  const id = input.attachmentId.toLowerCase();
  const found = rows.find(row => typeof row.AttachmentID === 'string' && (row.AttachmentID as string).toLowerCase() === id);
  if (!found) throw new Error('The record has no attachment with that attachmentId (see list_attachments).');
  const size = found.ContentLength;
  return {
    fileName: safeFileName(found.FileName, FALLBACK_ATTACHMENT_NAME),
    contentType: inertType(found.MimeType),
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
  };
}

/** Types a browser runs or renders as a page: given on as application/octet-stream, so a link never opens as a page. */
const ACTIVE_TYPE = /(html|javascript|ecmascript|svg|xml)/;

/** A content type as it may go on to a person's browser: `type/subtype` only, and inert. */
function inertType(value: unknown): string {
  const type = safeContentType(value);
  return ACTIVE_TYPE.test(type) ? 'application/octet-stream' : type;
}

/** The path of an attachment's content, by its AttachmentID. */
function attachmentContentPath(input: AttachmentIds): string {
  return recordPath(input.recordType, input.recordId, 'recordId', `/Attachments/${encodePathParam(input.attachmentId.toLowerCase(), 'attachmentId')}`);
}

/** Types Xero is asked for as they are; anything else is asked for as any type. */
function acceptFor(contentType: string): string {
  return contentType === 'application/octet-stream' ? '*/*' : contentType;
}

/** A small JPEG or PNG to show next to the link, or none. A failure here never fails the answer: the link is enough. */
async function smallImage(client: UpstreamClient, input: AttachmentIds, metadata: AttachmentMetadata): Promise<InlineImage | undefined> {
  if (metadata.contentType !== 'image/jpeg' && metadata.contentType !== 'image/png') return undefined;
  if (metadata.sizeBytes !== undefined && metadata.sizeBytes > MAX_INLINE_IMAGE_BYTES) return undefined;
  try {
    const stream = await client.openStream(attachmentContentPath(input), metadata.contentType);
    const bytes = await readStreamUpTo(stream.body, MAX_INLINE_IMAGE_BYTES);
    return bytes ? inlineImage(bytes) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * xero_get_attachment: one attachment as a short-lived link from the host (fileLinks), with its name, type and size;
 * a JPEG or PNG of at most MAX_INLINE_IMAGE_BYTES is also shown as an image. Refused before anything is sent when the
 * host gives no file links (and on the MCP server, which has none).
 */
export async function getAttachment(client: UpstreamClient, input: AttachmentIds): Promise<unknown> {
  const links = currentFileLinks();
  if (!links) throw new Error(FILE_LINKS_UNAVAILABLE);
  const metadata = await attachmentMetadata(client, input);
  const link = await links({
    ids: { recordType: input.recordType, recordId: input.recordId.toLowerCase(), attachmentId: input.attachmentId.toLowerCase() },
    ...metadata,
  });
  const reference = fileReference(metadata, link);
  const image = await smallImage(client, input, metadata);
  return withImages({ attachment: reference }, image ? [image] : []);
}

/** A file opened for the gateway's openFile: the body as it arrives, and the name, type and size to give it. */
export interface OpenedUpstreamFile {
  body: ReadableStream<Uint8Array>;
  fileName: string;
  contentType: string;
  sizeBytes?: number;
}

/** Open an attachment as a stream, for a link made by xero_get_attachment. The metadata is read again, so the name is Xero's current one. */
export async function openAttachment(client: UpstreamClient, input: AttachmentIds): Promise<OpenedUpstreamFile> {
  const metadata = await attachmentMetadata(client, input);
  const stream = await client.openStream(attachmentContentPath(input), acceptFor(metadata.contentType));
  const sizeBytes = metadata.sizeBytes ?? stream.sizeBytes;
  return {
    body: stream.body,
    fileName: metadata.fileName,
    contentType: metadata.contentType === 'application/octet-stream' ? inertType(stream.contentType) : metadata.contentType,
    ...(sizeBytes === undefined ? {} : { sizeBytes }),
  };
}

// ---------------------------------------------------------------------------
// Reports

function report(answer: unknown): Json {
  const found = records(answer, 'Reports').rows[0];
  if (!found) throw new UnexpectedAnswerError();
  return { report: found };
}

export async function getBalanceSheet(
  client: UpstreamClient,
  input: { date?: string; periods?: number; timeframe?: string },
): Promise<Json> {
  return report(await client.get(api('/Reports/BalanceSheet'), { date: input.date, periods: input.periods, timeframe: input.timeframe }));
}

export async function getProfitAndLoss(
  client: UpstreamClient,
  input: { from?: string; to?: string; periods?: number; timeframe?: string },
): Promise<Json> {
  return report(
    await client.get(api('/Reports/ProfitAndLoss'), {
      fromDate: input.from,
      toDate: input.to,
      periods: input.periods,
      timeframe: input.timeframe,
    }),
  );
}

export async function getTrialBalance(client: UpstreamClient, input: { date?: string }): Promise<Json> {
  return report(await client.get(api('/Reports/TrialBalance'), { date: input.date }));
}

export async function getAgedReport(
  client: UpstreamClient,
  which: 'AgedReceivablesByContact' | 'AgedPayablesByContact',
  input: { contactId: string; date?: string; from?: string; to?: string },
): Promise<Json> {
  if (!isGuid(input.contactId)) throw new Error('contactId must be a GUID.');
  return report(
    await client.get(api(`/Reports/${which}`), {
      contactId: input.contactId.toLowerCase(),
      date: input.date,
      fromDate: input.from,
      toDate: input.to,
    }),
  );
}
