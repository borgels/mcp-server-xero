import { decodeFileInput, type FileType } from '../attachments.js';
import { MAX_UPLOAD_BYTES, type UpstreamClient } from './client.js';
import { api, oneRecord, records, recordPath, UnexpectedAnswerError, type Attachable, type Json } from './resources.js';
import { encodePathParam } from '../path-params.js';

/**
 * Changes in the Xero Accounting API: the everyday work of a bookkeeper,
 * a salesperson and a purchaser. After Xero's OpenAPI document
 * (xero_accounting.yaml) and https://developer.xero.com/documentation/api/accounting/overview:
 *
 * - `PUT /<Collection>` creates, `POST /<Collection>/{id}` changes one record;
 *   both take the record in its envelope (`{ "Invoices": [ {...} ] }`) and
 *   answer with it.
 * - A document moves through statuses: DRAFT, SUBMITTED (waiting for
 *   approval), AUTHORISED (approved), PAID; a manual journal DRAFT, POSTED.
 *   A draft is deleted by setting its status to DELETED. An approved,
 *   posted, paid or sent document is never deleted or voided here.
 *
 * Every change to an existing record reads it first and checks its status;
 * a delete checks it right before the delete. No change takes bank details,
 * and no tool names a receiver of money or mail: a payment is registered in
 * the accounts against an invoice, and an invoice is e-mailed to the contact's
 * own address in Xero.
 */

/** Values left out of a body: undefined. */
function compact(value: Record<string, unknown>): Json {
  const out: Json = {};
  for (const [key, entry] of Object.entries(value)) if (entry !== undefined) out[key] = entry;
  return out;
}

/** A status as Xero wrote it, named in our text only when it is one of Xero's documented values. */
const KNOWN_STATUSES = new Set([
  'DRAFT',
  'SUBMITTED',
  'AUTHORISED',
  'PAID',
  'VOIDED',
  'DELETED',
  'POSTED',
  'ARCHIVED',
  'SENT',
  'DECLINED',
  'ACCEPTED',
  'INVOICED',
  'BILLED',
]);

function statusOf(record: Json): string {
  const status = typeof record.Status === 'string' ? record.Status.toUpperCase() : '';
  return KNOWN_STATUSES.has(status) ? status : 'another status';
}

function requireStatus(record: Json, allowed: readonly string[], what: string, action: string): void {
  const status = statusOf(record);
  if (!allowed.includes(status)) {
    throw new Error(`Refused: the ${what} has status ${status}; only a ${what} with status ${allowed.join(' or ')} can be ${action}. Nothing was changed.`);
  }
}

/** The one record a create answered with. */
function created(answer: unknown, key: string): Json {
  const { rows } = records(answer, key);
  if (rows.length !== 1 || !rows[0]) throw new UnexpectedAnswerError();
  return rows[0];
}

/** The old values of the fields a change sets, for the answer. */
function before(record: Json, keys: readonly string[]): Json {
  const out: Json = {};
  for (const key of keys) out[key] = record[key] ?? null;
  return out;
}

// ---------------------------------------------------------------------------
// Shared shapes

export interface LineInput {
  description?: string;
  quantity?: number;
  unitAmount?: number;
  accountCode?: string;
  taxType?: string;
  itemCode?: string;
  discountRate?: number;
  tracking?: Array<{ name: string; option: string }>;
}

function lineItems(lines: readonly LineInput[]): Json[] {
  return lines.map(line =>
    compact({
      Description: line.description,
      Quantity: line.quantity,
      UnitAmount: line.unitAmount,
      AccountCode: line.accountCode,
      TaxType: line.taxType,
      ItemCode: line.itemCode,
      DiscountRate: line.discountRate,
      Tracking: line.tracking?.map(entry => ({ Name: entry.name, Option: entry.option })),
    }),
  );
}

/** The fields of a document (invoice, credit note, quote, purchase order) a tool may set. */
export interface DocumentInput {
  contactId?: string;
  date?: string;
  dueDate?: string;
  reference?: string;
  lineAmountTypes?: string;
  currencyCode?: string;
  brandingThemeId?: string;
  lines?: LineInput[];
}

function documentBody(input: DocumentInput): Json {
  return compact({
    Contact: input.contactId ? { ContactID: input.contactId.toLowerCase() } : undefined,
    Date: input.date,
    DueDate: input.dueDate,
    Reference: input.reference,
    LineAmountTypes: input.lineAmountTypes,
    CurrencyCode: input.currencyCode,
    BrandingThemeID: input.brandingThemeId?.toLowerCase(),
    LineItems: input.lines ? lineItems(input.lines) : undefined,
  });
}

/** The Xero field each document input sets, for the old values in an answer. */
const DOCUMENT_FIELDS: Record<string, string> = {
  contactId: 'Contact',
  date: 'Date',
  dueDate: 'DueDate',
  reference: 'Reference',
  lineAmountTypes: 'LineAmountTypes',
  currencyCode: 'CurrencyCode',
  brandingThemeId: 'BrandingThemeID',
  lines: 'LineItems',
  invoiceNumber: 'InvoiceNumber',
  creditNoteNumber: 'CreditNoteNumber',
  expiryDate: 'ExpiryDate',
  title: 'Title',
  summary: 'Summary',
  terms: 'Terms',
  deliveryDate: 'DeliveryDate',
  attentionTo: 'AttentionTo',
  telephone: 'Telephone',
  deliveryInstructions: 'DeliveryInstructions',
  narration: 'Narration',
  showOnCashBasisReports: 'ShowOnCashBasisReports',
};

function changedFields(input: Record<string, unknown>): string[] {
  return Object.keys(input)
    .filter(key => input[key] !== undefined && Object.hasOwn(DOCUMENT_FIELDS, key))
    .map(key => DOCUMENT_FIELDS[key] as string);
}

// ---------------------------------------------------------------------------
// Invoices and bills

const EDITABLE = ['DRAFT', 'SUBMITTED'] as const;

async function currentInvoice(client: UpstreamClient, invoiceId: string): Promise<Json> {
  return oneRecord(await client.get(recordPath('Invoices', invoiceId, 'invoiceId')), 'Invoices', 'InvoiceID', invoiceId);
}

export async function createInvoice(
  client: UpstreamClient,
  input: DocumentInput & { type: string; invoiceNumber?: string; status?: string },
): Promise<Json> {
  const body = { ...documentBody(input), ...compact({ Type: input.type, InvoiceNumber: input.invoiceNumber, Status: input.status ?? 'DRAFT' }) };
  return { invoice: created(await client.put(api('/Invoices'), { Invoices: [body] }), 'Invoices') };
}

export async function updateInvoice(
  client: UpstreamClient,
  input: DocumentInput & { invoiceId: string; invoiceNumber?: string },
): Promise<Json> {
  const current = await currentInvoice(client, input.invoiceId);
  requireStatus(current, EDITABLE, 'invoice', 'changed');
  const { invoiceId, ...fields } = input;
  const body = { InvoiceID: invoiceId.toLowerCase(), ...documentBody(fields), ...compact({ InvoiceNumber: fields.invoiceNumber }) };
  const answer = await client.post(recordPath('Invoices', invoiceId, 'invoiceId'), { Invoices: [body] });
  return { before: before(current, changedFields(fields)), invoice: oneRecord(answer, 'Invoices', 'InvoiceID', invoiceId) };
}

async function setInvoiceStatus(client: UpstreamClient, invoiceId: string, status: 'AUTHORISED' | 'DELETED'): Promise<Json> {
  const answer = await client.post(recordPath('Invoices', invoiceId, 'invoiceId'), {
    Invoices: [{ InvoiceID: invoiceId.toLowerCase(), Status: status }],
  });
  return oneRecord(answer, 'Invoices', 'InvoiceID', invoiceId);
}

export async function approveInvoice(client: UpstreamClient, input: { invoiceId: string }): Promise<Json> {
  requireStatus(await currentInvoice(client, input.invoiceId), EDITABLE, 'invoice', 'approved');
  return { invoice: await setInvoiceStatus(client, input.invoiceId, 'AUTHORISED') };
}

export async function deleteInvoiceDraft(client: UpstreamClient, input: { invoiceId: string }): Promise<Json> {
  const current = await currentInvoice(client, input.invoiceId);
  requireStatus(current, EDITABLE, 'invoice', 'deleted');
  const after = await setInvoiceStatus(client, input.invoiceId, 'DELETED');
  return { deleted: statusOf(after) === 'DELETED', before: before(current, ['InvoiceNumber', 'Type', 'Status', 'Total', 'CurrencyCode']) };
}

export async function sendInvoice(client: UpstreamClient, input: { invoiceId: string }): Promise<Json> {
  const current = await currentInvoice(client, input.invoiceId);
  if (current.Type !== 'ACCREC') throw new Error('Refused: only a sales invoice (ACCREC) can be e-mailed. Nothing was sent.');
  requireStatus(current, ['AUTHORISED', 'PAID'], 'invoice', 'e-mailed');
  // Xero e-mails it to the contact's own addresses; no receiver is given here.
  await client.post(recordPath('Invoices', input.invoiceId, 'invoiceId', '/Email'), {});
  return { sent: true, invoiceId: input.invoiceId.toLowerCase(), invoiceNumber: current.InvoiceNumber ?? null };
}

// ---------------------------------------------------------------------------
// Credit notes

async function currentCreditNote(client: UpstreamClient, creditNoteId: string): Promise<Json> {
  return oneRecord(await client.get(recordPath('CreditNotes', creditNoteId, 'creditNoteId')), 'CreditNotes', 'CreditNoteID', creditNoteId);
}

export async function createCreditNote(
  client: UpstreamClient,
  input: DocumentInput & { type: string; creditNoteNumber?: string; status?: string },
): Promise<Json> {
  const { dueDate: _dueDate, ...fields } = input;
  const body = { ...documentBody(fields), ...compact({ Type: input.type, CreditNoteNumber: input.creditNoteNumber, Status: input.status ?? 'DRAFT' }) };
  return { creditNote: created(await client.put(api('/CreditNotes'), { CreditNotes: [body] }), 'CreditNotes') };
}

export async function updateCreditNote(
  client: UpstreamClient,
  input: DocumentInput & { creditNoteId: string; creditNoteNumber?: string },
): Promise<Json> {
  const current = await currentCreditNote(client, input.creditNoteId);
  requireStatus(current, EDITABLE, 'credit note', 'changed');
  const { creditNoteId, dueDate: _dueDate, ...fields } = input;
  const body = { CreditNoteID: creditNoteId.toLowerCase(), ...documentBody(fields), ...compact({ CreditNoteNumber: fields.creditNoteNumber }) };
  const answer = await client.post(recordPath('CreditNotes', creditNoteId, 'creditNoteId'), { CreditNotes: [body] });
  return { before: before(current, changedFields(fields)), creditNote: oneRecord(answer, 'CreditNotes', 'CreditNoteID', creditNoteId) };
}

async function setCreditNoteStatus(client: UpstreamClient, creditNoteId: string, status: 'AUTHORISED' | 'DELETED'): Promise<Json> {
  const answer = await client.post(recordPath('CreditNotes', creditNoteId, 'creditNoteId'), {
    CreditNotes: [{ CreditNoteID: creditNoteId.toLowerCase(), Status: status }],
  });
  return oneRecord(answer, 'CreditNotes', 'CreditNoteID', creditNoteId);
}

export async function approveCreditNote(client: UpstreamClient, input: { creditNoteId: string }): Promise<Json> {
  requireStatus(await currentCreditNote(client, input.creditNoteId), EDITABLE, 'credit note', 'approved');
  return { creditNote: await setCreditNoteStatus(client, input.creditNoteId, 'AUTHORISED') };
}

export async function deleteCreditNoteDraft(client: UpstreamClient, input: { creditNoteId: string }): Promise<Json> {
  const current = await currentCreditNote(client, input.creditNoteId);
  requireStatus(current, EDITABLE, 'credit note', 'deleted');
  const after = await setCreditNoteStatus(client, input.creditNoteId, 'DELETED');
  return { deleted: statusOf(after) === 'DELETED', before: before(current, ['CreditNoteNumber', 'Type', 'Status', 'Total', 'CurrencyCode']) };
}

/** Use an approved credit note against an approved invoice of the same contact: a booking in the accounts, no money moves. */
export async function allocateCreditNote(
  client: UpstreamClient,
  input: { creditNoteId: string; invoiceId: string; amount: number; date?: string },
): Promise<Json> {
  requireStatus(await currentCreditNote(client, input.creditNoteId), ['AUTHORISED'], 'credit note', 'allocated');
  requireStatus(await currentInvoice(client, input.invoiceId), ['AUTHORISED'], 'invoice', 'allocated to');
  const answer = await client.put(recordPath('CreditNotes', input.creditNoteId, 'creditNoteId', '/Allocations'), {
    // Xero needs the date on an allocation: today (UTC) unless one is given.
    Allocations: [{ Invoice: { InvoiceID: input.invoiceId.toLowerCase() }, Amount: input.amount, Date: input.date ?? new Date().toISOString().slice(0, 10) }],
  });
  return { allocation: created(answer, 'Allocations') };
}

// ---------------------------------------------------------------------------
// Payments: registered in the accounts, never sent anywhere

export async function registerPayment(
  client: UpstreamClient,
  input: { invoiceId: string; accountId?: string; accountCode?: string; date: string; amount: number; reference?: string; currencyRate?: number },
): Promise<Json> {
  requireStatus(await currentInvoice(client, input.invoiceId), ['AUTHORISED'], 'invoice', 'given a payment');
  const body = compact({
    Invoice: { InvoiceID: input.invoiceId.toLowerCase() },
    Account: input.accountId ? { AccountID: input.accountId.toLowerCase() } : { Code: input.accountCode },
    Date: input.date,
    Amount: input.amount,
    Reference: input.reference,
    CurrencyRate: input.currencyRate,
  });
  return { payment: created(await client.put(api('/Payments'), { Payments: [body] }), 'Payments') };
}

// ---------------------------------------------------------------------------
// Contacts (never bank details)

export interface ContactInput {
  name?: string;
  firstName?: string | null;
  lastName?: string | null;
  emailAddress?: string | null;
  contactNumber?: string | null;
  accountNumber?: string | null;
  taxNumber?: string | null;
  companyNumber?: string | null;
  website?: string | null;
  phone?: string | null;
  defaultCurrency?: string;
  street?: { addressLine1?: string; addressLine2?: string; city?: string; postalCode?: string; country?: string; attentionTo?: string } | null;
  salesPaymentTerms?: { days: number; type: string } | null;
  billsPaymentTerms?: { days: number; type: string } | null;
}

const CONTACT_FIELDS: Record<keyof ContactInput, string> = {
  name: 'Name',
  firstName: 'FirstName',
  lastName: 'LastName',
  emailAddress: 'EmailAddress',
  contactNumber: 'ContactNumber',
  accountNumber: 'AccountNumber',
  taxNumber: 'TaxNumber',
  companyNumber: 'CompanyNumber',
  website: 'Website',
  phone: 'Phones',
  defaultCurrency: 'DefaultCurrency',
  street: 'Addresses',
  salesPaymentTerms: 'PaymentTerms',
  billsPaymentTerms: 'PaymentTerms',
};

function contactBody(input: ContactInput): Json {
  const text = (value: string | null | undefined) => (value === null ? '' : value);
  const terms =
    input.salesPaymentTerms !== undefined || input.billsPaymentTerms !== undefined
      ? compact({
          Sales: input.salesPaymentTerms === null ? {} : input.salesPaymentTerms ? { Day: input.salesPaymentTerms.days, Type: input.salesPaymentTerms.type } : undefined,
          Bills: input.billsPaymentTerms === null ? {} : input.billsPaymentTerms ? { Day: input.billsPaymentTerms.days, Type: input.billsPaymentTerms.type } : undefined,
        })
      : undefined;
  return compact({
    Name: input.name,
    FirstName: text(input.firstName),
    LastName: text(input.lastName),
    EmailAddress: text(input.emailAddress),
    ContactNumber: text(input.contactNumber),
    AccountNumber: text(input.accountNumber),
    TaxNumber: text(input.taxNumber),
    CompanyNumber: text(input.companyNumber),
    Website: text(input.website),
    DefaultCurrency: input.defaultCurrency,
    Phones: input.phone === undefined ? undefined : [{ PhoneType: 'DEFAULT', PhoneNumber: input.phone ?? '' }],
    Addresses:
      input.street === undefined
        ? undefined
        : [
            compact({
              AddressType: 'STREET',
              AddressLine1: input.street?.addressLine1 ?? '',
              AddressLine2: input.street?.addressLine2 ?? '',
              City: input.street?.city ?? '',
              PostalCode: input.street?.postalCode ?? '',
              Country: input.street?.country ?? '',
              AttentionTo: input.street?.attentionTo ?? '',
            }),
          ],
    PaymentTerms: terms,
  });
}

export async function createContact(client: UpstreamClient, input: ContactInput & { name: string }): Promise<Json> {
  return { contact: created(await client.put(api('/Contacts'), { Contacts: [contactBody(input)] }), 'Contacts') };
}

export async function updateContact(client: UpstreamClient, input: ContactInput & { contactId: string }): Promise<Json> {
  const { contactId, ...fields } = input;
  const current = oneRecord(await client.get(recordPath('Contacts', contactId, 'contactId')), 'Contacts', 'ContactID', contactId);
  const keys = [
    ...new Set(
      Object.keys(fields)
        .filter(key => (fields as Record<string, unknown>)[key] !== undefined && Object.hasOwn(CONTACT_FIELDS, key))
        .map(key => CONTACT_FIELDS[key as keyof ContactInput]),
    ),
  ];
  const answer = await client.post(recordPath('Contacts', contactId, 'contactId'), {
    Contacts: [{ ContactID: contactId.toLowerCase(), ...contactBody(fields) }],
  });
  return { before: before(current, keys), contact: oneRecord(answer, 'Contacts', 'ContactID', contactId) };
}

// ---------------------------------------------------------------------------
// Items

export interface ItemInput {
  code?: string;
  name?: string;
  description?: string | null;
  purchaseDescription?: string | null;
  isSold?: boolean;
  isPurchased?: boolean;
  sales?: { unitPrice?: number; accountCode?: string; taxType?: string };
  purchase?: { unitPrice?: number; accountCode?: string; taxType?: string };
}

function itemBody(input: ItemInput): Json {
  const details = (value?: { unitPrice?: number; accountCode?: string; taxType?: string }) =>
    value ? compact({ UnitPrice: value.unitPrice, AccountCode: value.accountCode, TaxType: value.taxType }) : undefined;
  return compact({
    Code: input.code,
    Name: input.name,
    Description: input.description === null ? '' : input.description,
    PurchaseDescription: input.purchaseDescription === null ? '' : input.purchaseDescription,
    IsSold: input.isSold,
    IsPurchased: input.isPurchased,
    SalesDetails: details(input.sales),
    PurchaseDetails: details(input.purchase),
  });
}

const ITEM_FIELDS: Record<keyof ItemInput, string> = {
  code: 'Code',
  name: 'Name',
  description: 'Description',
  purchaseDescription: 'PurchaseDescription',
  isSold: 'IsSold',
  isPurchased: 'IsPurchased',
  sales: 'SalesDetails',
  purchase: 'PurchaseDetails',
};

export async function createItem(client: UpstreamClient, input: ItemInput & { code: string }): Promise<Json> {
  return { item: created(await client.put(api('/Items'), { Items: [itemBody(input)] }), 'Items') };
}

export async function updateItem(client: UpstreamClient, input: ItemInput & { itemId: string }): Promise<Json> {
  const { itemId, ...fields } = input;
  const current = oneRecord(await client.get(recordPath('Items', itemId, 'itemId')), 'Items', 'ItemID', itemId);
  const keys = Object.keys(fields)
    .filter(key => (fields as Record<string, unknown>)[key] !== undefined && Object.hasOwn(ITEM_FIELDS, key))
    .map(key => ITEM_FIELDS[key as keyof ItemInput]);
  // Xero needs the code on every change of an item.
  const body = { ItemID: itemId.toLowerCase(), ...itemBody({ ...fields, code: fields.code ?? (current.Code as string | undefined) }) };
  const answer = await client.post(recordPath('Items', itemId, 'itemId'), { Items: [body] });
  return { before: before(current, keys), item: oneRecord(answer, 'Items', 'ItemID', itemId) };
}

// ---------------------------------------------------------------------------
// Quotes

async function currentQuote(client: UpstreamClient, quoteId: string): Promise<Json> {
  return oneRecord(await client.get(recordPath('Quotes', quoteId, 'quoteId')), 'Quotes', 'QuoteID', quoteId);
}

export interface QuoteInput extends DocumentInput {
  expiryDate?: string;
  title?: string | null;
  summary?: string | null;
  terms?: string | null;
}

function quoteBody(input: QuoteInput): Json {
  const { dueDate: _dueDate, ...fields } = input;
  return {
    ...documentBody(fields),
    ...compact({
      ExpiryDate: input.expiryDate,
      Title: input.title === null ? '' : input.title,
      Summary: input.summary === null ? '' : input.summary,
      Terms: input.terms === null ? '' : input.terms,
    }),
  };
}

/** Xero needs the contact and the date on every change of a quote: from the quote as it is, unless the change sets them. */
function quoteKeys(current: Json): Json {
  const contact = current.Contact as Json | undefined;
  return compact({
    Contact: contact && typeof contact.ContactID === 'string' ? { ContactID: contact.ContactID } : undefined,
    Date: current.Date,
  });
}

export async function createQuote(client: UpstreamClient, input: QuoteInput): Promise<Json> {
  return { quote: created(await client.put(api('/Quotes'), { Quotes: [{ ...quoteBody(input), Status: 'DRAFT' }] }), 'Quotes') };
}

export async function updateQuoteDraft(client: UpstreamClient, input: QuoteInput & { quoteId: string }): Promise<Json> {
  const current = await currentQuote(client, input.quoteId);
  requireStatus(current, ['DRAFT'], 'quote', 'changed');
  const { quoteId, ...fields } = input;
  const body = { QuoteID: quoteId.toLowerCase(), ...quoteKeys(current), ...quoteBody(fields) };
  const answer = await client.post(recordPath('Quotes', quoteId, 'quoteId'), { Quotes: [body] });
  return { before: before(current, changedFields(fields)), quote: oneRecord(answer, 'Quotes', 'QuoteID', quoteId) };
}

export async function deleteQuoteDraft(client: UpstreamClient, input: { quoteId: string }): Promise<Json> {
  const current = await currentQuote(client, input.quoteId);
  requireStatus(current, ['DRAFT'], 'quote', 'deleted');
  const answer = await client.post(recordPath('Quotes', input.quoteId, 'quoteId'), {
    Quotes: [{ QuoteID: input.quoteId.toLowerCase(), ...quoteKeys(current), Status: 'DELETED' }],
  });
  const after = oneRecord(answer, 'Quotes', 'QuoteID', input.quoteId);
  return { deleted: statusOf(after) === 'DELETED', before: before(current, ['QuoteNumber', 'Status', 'Total', 'CurrencyCode']) };
}

// ---------------------------------------------------------------------------
// Purchase orders

async function currentPurchaseOrder(client: UpstreamClient, purchaseOrderId: string): Promise<Json> {
  return oneRecord(
    await client.get(recordPath('PurchaseOrders', purchaseOrderId, 'purchaseOrderId')),
    'PurchaseOrders',
    'PurchaseOrderID',
    purchaseOrderId,
  );
}

export interface PurchaseOrderInput extends DocumentInput {
  deliveryDate?: string;
  attentionTo?: string | null;
  telephone?: string | null;
  deliveryInstructions?: string | null;
}

function purchaseOrderBody(input: PurchaseOrderInput): Json {
  const { dueDate: _dueDate, ...fields } = input;
  return {
    ...documentBody(fields),
    ...compact({
      DeliveryDate: input.deliveryDate,
      AttentionTo: input.attentionTo === null ? '' : input.attentionTo,
      Telephone: input.telephone === null ? '' : input.telephone,
      DeliveryInstructions: input.deliveryInstructions === null ? '' : input.deliveryInstructions,
    }),
  };
}

export async function createPurchaseOrder(client: UpstreamClient, input: PurchaseOrderInput & { status?: string }): Promise<Json> {
  const body = { ...purchaseOrderBody(input), Status: input.status ?? 'DRAFT' };
  return { purchaseOrder: created(await client.put(api('/PurchaseOrders'), { PurchaseOrders: [body] }), 'PurchaseOrders') };
}

export async function updatePurchaseOrder(client: UpstreamClient, input: PurchaseOrderInput & { purchaseOrderId: string }): Promise<Json> {
  const current = await currentPurchaseOrder(client, input.purchaseOrderId);
  requireStatus(current, EDITABLE, 'purchase order', 'changed');
  const { purchaseOrderId, ...fields } = input;
  const body = { PurchaseOrderID: purchaseOrderId.toLowerCase(), ...purchaseOrderBody(fields) };
  const answer = await client.post(recordPath('PurchaseOrders', purchaseOrderId, 'purchaseOrderId'), { PurchaseOrders: [body] });
  return {
    before: before(current, changedFields(fields)),
    purchaseOrder: oneRecord(answer, 'PurchaseOrders', 'PurchaseOrderID', purchaseOrderId),
  };
}

async function setPurchaseOrderStatus(client: UpstreamClient, purchaseOrderId: string, status: 'AUTHORISED' | 'DELETED'): Promise<Json> {
  const answer = await client.post(recordPath('PurchaseOrders', purchaseOrderId, 'purchaseOrderId'), {
    PurchaseOrders: [{ PurchaseOrderID: purchaseOrderId.toLowerCase(), Status: status }],
  });
  return oneRecord(answer, 'PurchaseOrders', 'PurchaseOrderID', purchaseOrderId);
}

export async function approvePurchaseOrder(client: UpstreamClient, input: { purchaseOrderId: string }): Promise<Json> {
  requireStatus(await currentPurchaseOrder(client, input.purchaseOrderId), EDITABLE, 'purchase order', 'approved');
  return { purchaseOrder: await setPurchaseOrderStatus(client, input.purchaseOrderId, 'AUTHORISED') };
}

export async function deletePurchaseOrderDraft(client: UpstreamClient, input: { purchaseOrderId: string }): Promise<Json> {
  const current = await currentPurchaseOrder(client, input.purchaseOrderId);
  requireStatus(current, EDITABLE, 'purchase order', 'deleted');
  if (current.SentToContact === true) throw new Error('Refused: the purchase order has been sent to the supplier. Nothing was changed.');
  const after = await setPurchaseOrderStatus(client, input.purchaseOrderId, 'DELETED');
  return { deleted: statusOf(after) === 'DELETED', before: before(current, ['PurchaseOrderNumber', 'Status', 'Total', 'CurrencyCode']) };
}

// ---------------------------------------------------------------------------
// Manual journals

async function currentManualJournal(client: UpstreamClient, manualJournalId: string): Promise<Json> {
  return oneRecord(
    await client.get(recordPath('ManualJournals', manualJournalId, 'manualJournalId')),
    'ManualJournals',
    'ManualJournalID',
    manualJournalId,
  );
}

export interface JournalLineInput {
  lineAmount: number;
  accountCode: string;
  description?: string;
  taxType?: string;
  tracking?: Array<{ name: string; option: string }>;
}

export interface ManualJournalInput {
  narration?: string;
  date?: string;
  lineAmountTypes?: string;
  showOnCashBasisReports?: boolean;
  lines?: JournalLineInput[];
}

function manualJournalBody(input: ManualJournalInput): Json {
  return compact({
    Narration: input.narration,
    Date: input.date,
    LineAmountTypes: input.lineAmountTypes,
    ShowOnCashBasisReports: input.showOnCashBasisReports,
    JournalLines: input.lines?.map(line =>
      compact({
        LineAmount: line.lineAmount,
        AccountCode: line.accountCode,
        Description: line.description,
        TaxType: line.taxType,
        Tracking: line.tracking?.map(entry => ({ Name: entry.name, Option: entry.option })),
      }),
    ),
  });
}

export async function createManualJournal(client: UpstreamClient, input: ManualJournalInput & { status?: string }): Promise<Json> {
  const body = { ...manualJournalBody(input), Status: input.status ?? 'DRAFT' };
  return { manualJournal: created(await client.put(api('/ManualJournals'), { ManualJournals: [body] }), 'ManualJournals') };
}

export async function updateManualJournalDraft(client: UpstreamClient, input: ManualJournalInput & { manualJournalId: string }): Promise<Json> {
  const current = await currentManualJournal(client, input.manualJournalId);
  requireStatus(current, ['DRAFT'], 'manual journal', 'changed');
  const { manualJournalId, ...fields } = input;
  const keys = changedFields(fields).map(key => (key === 'LineItems' ? 'JournalLines' : key));
  // Xero needs the narration on every change of a manual journal.
  const body = { ManualJournalID: manualJournalId.toLowerCase(), Narration: current.Narration, ...manualJournalBody(fields) };
  const answer = await client.post(recordPath('ManualJournals', manualJournalId, 'manualJournalId'), { ManualJournals: [body] });
  return { before: before(current, keys), manualJournal: oneRecord(answer, 'ManualJournals', 'ManualJournalID', manualJournalId) };
}

async function setManualJournalStatus(
  client: UpstreamClient,
  current: Json,
  manualJournalId: string,
  status: 'POSTED' | 'DELETED',
): Promise<Json> {
  const answer = await client.post(recordPath('ManualJournals', manualJournalId, 'manualJournalId'), {
    ManualJournals: [{ ManualJournalID: manualJournalId.toLowerCase(), Narration: current.Narration, Status: status }],
  });
  return oneRecord(answer, 'ManualJournals', 'ManualJournalID', manualJournalId);
}

export async function postManualJournal(client: UpstreamClient, input: { manualJournalId: string }): Promise<Json> {
  const current = await currentManualJournal(client, input.manualJournalId);
  requireStatus(current, ['DRAFT'], 'manual journal', 'posted');
  return { manualJournal: await setManualJournalStatus(client, current, input.manualJournalId, 'POSTED') };
}

export async function deleteManualJournalDraft(client: UpstreamClient, input: { manualJournalId: string }): Promise<Json> {
  const current = await currentManualJournal(client, input.manualJournalId);
  requireStatus(current, ['DRAFT'], 'manual journal', 'deleted');
  const after = await setManualJournalStatus(client, current, input.manualJournalId, 'DELETED');
  return { deleted: statusOf(after) === 'DELETED', before: before(current, ['Date', 'Status']) };
}

// ---------------------------------------------------------------------------
// Attachments

/** The file types a file may be attached as, by Xero's list of accepted types, with the extensions each takes. */
export const ATTACHMENT_TYPES = {
  'application/pdf': ['pdf'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/gif': ['gif'],
  'image/tiff': ['tif', 'tiff'],
  'text/plain': ['txt'],
  'text/csv': ['csv'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
} as const satisfies Record<string, readonly string[]>;

export type AttachmentType = keyof typeof ATTACHMENT_TYPES;

/** The largest file attached, in bytes (Xero takes up to 25 MB; https://developer.xero.com/documentation/api/accounting/attachments). */
export const ATTACHMENT_MAX_BYTES = MAX_UPLOAD_BYTES;
/** The longest base64 text of a file within ATTACHMENT_MAX_BYTES. */
export const ATTACHMENT_MAX_BASE64 = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4;
/**
 * The types the shared attachments code reads from a file's first bytes, of those Xero takes: what a host may fill
 * into xero_attach_file itself (the `file` mark). The AI may also attach text, CSV, xlsx and docx.
 */
export const ATTACHMENT_FILE_TYPES: readonly FileType[] = Object.freeze(['pdf', 'jpeg', 'png', 'gif', 'tiff'] as FileType[]);

/** decodeFileInput's refusal for a type outside ATTACHMENT_FILE_TYPES: the base64 and the size have then passed. */
const OTHER_TYPE = `The file is not one of the accepted types: ${ATTACHMENT_FILE_TYPES.join(', ')}.`;
/** Types the shared code cannot read from the bytes, by what they must start with or hold. */
const ZIP_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);
const TEXT_TYPES: ReadonlySet<string> = new Set(['text/plain', 'text/csv']);

/** Whether the bytes are an Office Open XML file (a zip: `PK\x03\x04`). */
function isZip(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** Whether the bytes are text: UTF-8 without NUL characters. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check a file for xero_attach_file with the shared decodeFileInput: strict base64, the size from its length before
 * anything is decoded (at most ATTACHMENT_MAX_BYTES), and the type of a PDF or an image read from its first bytes,
 * which must be the given contentType. Text, CSV, xlsx and docx, which the shared code does not read, are taken once
 * the base64 and the size have passed and the bytes fit the given type (UTF-8 text, or a zip). The messages are our
 * own and repeat nothing of the input.
 */
export function checkAttachment(input: { fileName: string; contentType: AttachmentType; contentBase64: string }): Uint8Array {
  const extension = input.fileName.split('.').pop()?.toLowerCase() ?? '';
  if (!(ATTACHMENT_TYPES[input.contentType] as readonly string[]).includes(extension)) {
    throw new Error('The file name must end in an extension that matches contentType. Nothing was sent.');
  }
  // The given type is checked here, not by decodeFileInput, so a type it cannot read can still be taken.
  const decoded = decodeFileInput(
    { fileName: input.fileName, contentBase64: input.contentBase64 },
    { maxBytes: ATTACHMENT_MAX_BYTES, types: ATTACHMENT_FILE_TYPES },
  );
  if (decoded.ok) {
    if (decoded.contentType !== input.contentType) {
      throw new Error('The given contentType does not match the file. Nothing was sent.');
    }
    return decoded.bytes;
  }
  // Only the type check comes after the base64 and size checks, so a file refused for its type has passed them.
  if (decoded.message !== OTHER_TYPE) throw new Error(`${decoded.message} Nothing was sent.`);
  const bytes = new Uint8Array(Buffer.from(input.contentBase64, 'base64'));
  if (ZIP_TYPES.has(input.contentType) ? isZip(bytes) : TEXT_TYPES.has(input.contentType) && isText(bytes)) return bytes;
  throw new Error('The given contentType does not match the file. Nothing was sent.');
}

export async function attachFile(
  client: UpstreamClient,
  input: { recordType: Attachable; recordId: string; fileName: string; contentType: AttachmentType; contentBase64: string; includeOnline?: boolean },
): Promise<Json> {
  const bytes = checkAttachment(input);
  const path = recordPath(input.recordType, input.recordId, 'recordId', `/Attachments/${encodePathParam(input.fileName, 'fileName')}`);
  const online = input.includeOnline && (input.recordType === 'Invoices' || input.recordType === 'CreditNotes') ? { IncludeOnline: true } : undefined;
  const answer = await client.putBytes(path, bytes, input.contentType, online);
  return { attachment: created(answer, 'Attachments') };
}
