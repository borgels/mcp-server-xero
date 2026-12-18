import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHmac, createHash } from 'node:crypto';
import { z } from 'zod/v4';
import {
  DELETE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../xero/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../xero/audit.js';
import type { FileType } from '../attachments.js';
import { readOnlyClient, type UpstreamClient } from '../xero/client.js';
import { errorText, formatUnknownError, redactDeep, type SecretRedactor } from '../errors.js';
import { withheldResult } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import {
  ACCOUNT_CLASSES,
  ATTACHABLE,
  BANK_TRANSACTION_TYPES,
  checkConnection,
  CREDIT_NOTE_TYPES,
  getAgedReport,
  getAttachment,
  getBalanceSheet,
  getBankTransaction,
  getContact,
  getCreditNote,
  getInvoice,
  getItem,
  getManualJournal,
  getOrganisation,
  getPayment,
  getProfitAndLoss,
  getPurchaseOrder,
  getQuote,
  getTrialBalance,
  INVOICE_STATUSES,
  INVOICE_TYPES,
  listAccounts,
  listAttachments,
  listBankTransactions,
  listContacts,
  listCreditNotes,
  listInvoices,
  listItems,
  listManualJournals,
  listPayments,
  listPurchaseOrders,
  listQuotes,
  listTaxRates,
  listTrackingCategories,
  MANUAL_JOURNAL_STATUSES,
  openAttachment,
  PAYMENT_STATUSES,
  PAYMENT_TYPES,
  PURCHASE_ORDER_STATUSES,
  QUOTE_STATUSES,
  REPORT_TIMEFRAMES,
  type AttachmentIds,
  type OpenedUpstreamFile,
} from '../xero/resources.js';
import {
  allocateCreditNote,
  approveCreditNote,
  approveInvoice,
  approvePurchaseOrder,
  ATTACHMENT_FILE_TYPES,
  ATTACHMENT_MAX_BASE64,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_TYPES,
  attachFile,
  createContact,
  createCreditNote,
  createInvoice,
  createItem,
  createManualJournal,
  createPurchaseOrder,
  createQuote,
  deleteCreditNoteDraft,
  deleteInvoiceDraft,
  deleteManualJournalDraft,
  deletePurchaseOrderDraft,
  deleteQuoteDraft,
  postManualJournal,
  registerPayment,
  sendInvoice,
  updateContact,
  updateCreditNote,
  updateInvoice,
  updateItem,
  updateManualJournalDraft,
  updatePurchaseOrder,
  updateQuoteDraft,
} from '../xero/changes.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  currentInstancePolicy,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  validatePolicyConfig,
} from '../xero/policy.js';
import { daysBetween, GUID_PATTERN, isGuid, isIsoDate } from '../xero/values.js';
import {
  getOverdueByCustomer,
  OVERDUE_DEFAULT_LIMIT,
  OVERDUE_MAX_LIMIT,
  OVERDUE_OUTPUT_SCHEMA,
} from '../xero/overdue.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof DELETE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the API base (`{name}` marks a
 * caller-supplied segment). Every request to /api.xro/2.0 names the
 * instance's own organization in the `xero-tenant-id` header. Published in
 * the gateway tool catalog so a host can see what each tool touches; keep it
 * in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PUT';
  path: string;
}

/** A client that carries the redactor of its instance (XeroClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * What a write tool does. `register_payment` enters a payment already made in
 * the accounts and `allocate` uses a credit note against an invoice; neither
 * moves money.
 */
export type XeroChangeAction = 'create' | 'update' | 'approve' | 'post' | 'delete' | 'send' | 'register_payment' | 'allocate' | 'attach';

/** The kind of record a write tool touches. */
export type XeroChangeRecord =
  | 'invoice'
  | 'credit_note'
  | 'payment'
  | 'contact'
  | 'item'
  | 'quote'
  | 'purchase_order'
  | 'manual_journal'
  | 'attachment';

/**
 * The type a logged value must have; anything else is left out of the values.
 *   guid      a Xero GUID, in clear
 *   date      a date YYYY-MM-DD, in clear
 *   count     the number of entries in a list, never the entries
 *   flag      true or false, in clear
 *   kind      one value from a fixed list the tool's schema allows (a type, a status, a currency code), in clear
 *   fields    the names of the fields given, never their values
 * Names, e-mail addresses, amounts, texts and other values a person wrote are never log fields.
 */
export type XeroLogFieldType = 'guid' | 'date' | 'count' | 'flag' | 'kind' | 'fields';

export interface XeroLogField {
  readonly name: string;
  readonly type: XeroLogFieldType;
}

/**
 * Write tools only: what the change does, for a host that logs a change
 * before it is sent. `logFields` are the input fields that identify it, each
 * with the one type its value must have.
 */
export interface XeroChangeSpec {
  readonly action: XeroChangeAction;
  readonly record: XeroChangeRecord;
  /**
   * Always false: no tool pays anyone or moves money. Registering a payment enters in the accounts a payment that
   * was made; sending goes to the contact's own address in Xero; no tool takes a receiver of money or mail.
   */
  readonly movesMoney: false;
  readonly logFields: readonly XeroLogField[];
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`xero_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. */
  broad?: boolean;
  /** Write tools: what the change does. */
  change?: XeroChangeSpec;
  /**
   * The fixed form of the answer (MCP outputSchema, JSON Schema with an object root), on the tools whose answer the
   * server composes itself. The gateway gives it in the tool's definition and the answer as structuredContent.
   */
  outputSchema?: Readonly<Record<string, unknown>>;
  /** True when a person should confirm each call outside the chat. No tool here moves money, so none is. */
  requiresConfirmation?: boolean;
  /**
   * A tool that puts a file into Xero (src/attachments.ts): `field` is the input field with the file as base64,
   * `nameField` and `typeField` the fields with its name and MIME type, `maxBytes` the largest file (decoded) and
   * `types` the types a host may fill in itself. The handler checks the file with decodeFileInput and the same rules.
   * Published as `file` in the gateway catalog, so a host can fill the field itself.
   */
  file?: { field: string; nameField?: string; typeField?: string; maxBytes: number; types: readonly FileType[] };
  /**
   * A tool that shows a file as a link (src/attachments.ts): opens the file as a stream when the host's link is
   * opened (the gateway's openFile). It gets the ids the handler gave the host's `fileLinks` hook, checked with the
   * tool's own input schema, and runs under the same policy and audit as the tool.
   */
  openFile?: (client: UpstreamClient, ids: Record<string, string>) => Promise<OpenedUpstreamFile>;
  /** Cross-field checks the schema shape cannot express. Returns a refusal or undefined. */
  check?: (input: Record<string, unknown>) => string | undefined;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
  } as unknown as ToolDefinition;
}

const change = (action: XeroChangeAction, record: XeroChangeRecord, logFields: Record<string, XeroLogFieldType>): XeroChangeSpec => ({
  action,
  record,
  movesMoney: false,
  logFields: Object.entries(logFields).map(([name, type]) => ({ name, type })),
});

// ---------------------------------------------------------------------------
// Schemas

const guid = (what: string) => z.string().trim().regex(GUID_PATTERN, 'must be a GUID').describe(what);
const dateSchema = z.string().trim().refine(isIsoDate, 'must be a date written YYYY-MM-DD');
/** A search value: a plain text Xero searches in, without quotes, backslashes or control characters. */
const searchText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^"\\\u0000-\u001f]+$/, 'without quotes, backslashes or control characters');
const pageShape = {
  page: z.number().int().min(1).max(10_000).optional().describe('The page, from 1 (default 1).'),
  pageSize: z.number().int().min(1).max(100).optional().describe('Records per page (default 50, at most 100).'),
};
const money = z.number().finite().min(-1_000_000_000).max(1_000_000_000);
const positiveMoney = z.number().finite().gt(0).max(1_000_000_000);
const accountCode = z.string().trim().regex(/^[A-Za-z0-9._-]{1,10}$/, 'an account code, e.g. 200');
const taxType = z.string().trim().regex(/^[A-Za-z0-9_]{1,50}$/, 'a tax type from list_tax_rates, e.g. OUTPUT2');
const itemCode = z.string().trim().min(1).max(30).regex(/^[^\u0000-\u001f]+$/, 'without control characters');
const currencyCode = z.string().trim().regex(/^[A-Z]{3}$/, 'a currency code, e.g. DKK').describe('Currency (default the organization’s base currency).');
const text = (max: number) => z.string().trim().max(max);
const nullableText = (max: number) => z.union([z.string().trim().max(max), z.null()]).optional();
const lineAmountTypes = z
  .enum(['Exclusive', 'Inclusive', 'NoTax'])
  .optional()
  .describe('Whether amounts are without tax (Exclusive, default), with tax (Inclusive) or without tax at all (NoTax).');
const tracking = z
  .array(z.strictObject({ name: text(100).min(1).describe('Tracking category name.'), option: text(100).min(1).describe('Option name.') }))
  .max(2)
  .optional()
  .describe('Tracking (at most two categories, from list_tracking_categories).');

const line = z.strictObject({
  description: text(4000).optional().describe('The line text (required without an item).'),
  quantity: z.number().finite().min(-1_000_000).max(1_000_000).optional().describe('Quantity (default 1).'),
  unitAmount: money.optional().describe('Price per unit.'),
  accountCode: accountCode.optional().describe('The account, e.g. 200 (list_accounts, or the item’s).'),
  taxType: taxType.optional().describe('Tax type (list_tax_rates; default the account’s).'),
  itemCode: itemCode.optional().describe('An item code from list_items; its text, price and account are the defaults.'),
  discountRate: z.number().min(0).max(100).optional().describe('Discount in percent (sales only).'),
  tracking,
});
const lines = z.array(line).min(1).max(200);

/** Every line needs a text or an item. */
function linesCheck(input: Record<string, unknown>): string | undefined {
  const given = Array.isArray(input.lines) ? (input.lines as Array<Record<string, unknown>>) : [];
  return given.some(entry => entry.description === undefined && entry.itemCode === undefined)
    ? 'Every line needs a description or an itemCode.'
    : undefined;
}

function period(input: Record<string, unknown>, fromKey = 'from', toKey = 'to'): string | undefined {
  const from = input[fromKey];
  const to = input[toKey];
  if (from === undefined || to === undefined) return undefined;
  return daysBetween(String(from), String(to)) < 0 ? `${toKey} is before ${fromKey}.` : undefined;
}

const all = (...checks: Array<(input: Record<string, unknown>) => string | undefined>) => (input: Record<string, unknown>) => {
  for (const check of checks) {
    const refusal = check(input);
    if (refusal) return refusal;
  }
  return undefined;
};

/** At least one field to change besides the id. */
const someChange = (idKey: string) => (input: Record<string, unknown>) =>
  Object.keys(input).some(key => key !== idKey && input[key] !== undefined) ? undefined : 'Give at least one field to change.';

/** The fields of a document a tool may set (invoice, credit note, quote, purchase order). */
const documentShape = {
  date: dateSchema.optional().describe('Date, YYYY-MM-DD (default today).'),
  reference: text(255).optional().describe('Reference.'),
  lineAmountTypes,
  currencyCode: currencyCode.optional(),
  brandingThemeId: guid('A branding theme (invoice layout).').optional(),
};

const contactFields = {
  firstName: nullableText(255).describe('First name of the main person.'),
  lastName: nullableText(255).describe('Last name of the main person.'),
  emailAddress: nullableText(255).describe('E-mail address (invoices are e-mailed here).'),
  contactNumber: nullableText(50).describe('Your own id for the contact (from another system).'),
  accountNumber: nullableText(50).describe('Customer or supplier number (not a bank account).'),
  taxNumber: nullableText(50).describe('VAT or CVR number.'),
  companyNumber: nullableText(50).describe('Company registration number.'),
  website: nullableText(255).describe('Website.'),
  phone: nullableText(50).describe('Phone number.'),
  defaultCurrency: currencyCode.optional(),
  street: z
    .union([
      z.strictObject({
        addressLine1: text(500).optional(),
        addressLine2: text(500).optional(),
        city: text(255).optional(),
        postalCode: text(50).optional(),
        country: text(50).optional(),
        attentionTo: text(255).optional(),
      }),
      z.null(),
    ])
    .optional()
    .describe('Street address (null clears it).'),
  salesPaymentTerms: z
    .union([
      z.strictObject({
        days: z.number().int().min(0).max(366),
        type: z.enum(['DAYSAFTERBILLDATE', 'DAYSAFTERBILLMONTH', 'OFCURRENTMONTH', 'OFFOLLOWINGMONTH']),
      }),
      z.null(),
    ])
    .optional()
    .describe('Payment terms on sales invoices to the contact.'),
  billsPaymentTerms: z
    .union([
      z.strictObject({
        days: z.number().int().min(0).max(366),
        type: z.enum(['DAYSAFTERBILLDATE', 'DAYSAFTERBILLMONTH', 'OFCURRENTMONTH', 'OFFOLLOWINGMONTH']),
      }),
      z.null(),
    ])
    .optional()
    .describe('Payment terms on bills from the contact.'),
};

const itemDetails = z
  .strictObject({
    unitPrice: money.optional().describe('Price per unit.'),
    accountCode: accountCode.optional().describe('Account.'),
    taxType: taxType.optional().describe('Tax type.'),
  })
  .optional();

const itemFields = {
  name: text(50).min(1).optional().describe('Name (at most 50 characters).'),
  description: nullableText(4000).describe('Sales description.'),
  purchaseDescription: nullableText(4000).describe('Purchase description.'),
  isSold: z.boolean().optional().describe('Sold (default true).'),
  isPurchased: z.boolean().optional().describe('Purchased (default true).'),
  sales: itemDetails.describe('Sales price, account and tax type.'),
  purchase: itemDetails.describe('Purchase price, account and tax type.'),
};

const quoteFields = {
  expiryDate: dateSchema.optional().describe('Valid until, YYYY-MM-DD.'),
  title: nullableText(100).describe('Title.'),
  summary: nullableText(3000).describe('Summary.'),
  terms: nullableText(4000).describe('Terms.'),
};

const purchaseOrderFields = {
  deliveryDate: dateSchema.optional().describe('Delivery date, YYYY-MM-DD.'),
  attentionTo: nullableText(255).describe('Attention of.'),
  telephone: nullableText(50).describe('Telephone for the delivery.'),
  deliveryInstructions: nullableText(500).describe('Delivery instructions.'),
};

const journalLine = z.strictObject({
  lineAmount: money.refine(value => value !== 0, 'must not be 0').describe('Amount: positive is a debit, negative a credit.'),
  accountCode: accountCode.describe('The account (list_accounts).'),
  description: text(4000).optional().describe('Line text.'),
  taxType: taxType.optional().describe('Tax type (list_tax_rates).'),
  tracking,
});

/** A manual journal balances: at least two lines whose amounts add up to zero (to the cent). */
function journalCheck(input: Record<string, unknown>): string | undefined {
  if (!Array.isArray(input.lines)) return undefined;
  const given = input.lines as Array<{ lineAmount: number }>;
  if (given.length < 2) return 'A manual journal needs at least two lines.';
  const cents = given.reduce((sum, entry) => sum + Math.round(entry.lineAmount * 100), 0);
  return cents === 0 ? undefined : 'The lines must add up to zero: debits (positive) and credits (negative) must balance.';
}

const WRITE_NOTE = 'Off unless writes are enabled (XERO_ENABLE_WRITES, or the gateway host policy enableWrites).';
const API = '/api.xro/2.0';
const READ_BACK = (path: string): UpstreamOperation => ({ access: 'read', method: 'GET', path: `${API}${path}` });

export const XERO_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'xero_check_connection',
    title: 'Check Xero connection',
    description:
      "Check that the connection works: whether the organization is among those the connection covers and Xero shows it, with its name, country, base currency and whether it is Xero's demo company. On failure the answer has connected false, a reason code and a sentence about what to do.",
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Checked the connection.',
    upstream: [
      { access: 'read', method: 'GET', path: '/connections' },
      READ_BACK('/Organisation'),
    ],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'xero_get_organisation',
    title: 'Get organisation (Xero)',
    description: 'The organization: name, legal name, country, base currency, financial year end, tax settings, addresses and phone numbers.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the organisation.',
    upstream: [READ_BACK('/Organisation')],
    handler: async client => getOrganisation(client),
  }),

  // -------------------------------------------------------------------------
  // Contacts

  defineTool({
    name: 'xero_list_contacts',
    title: 'List contacts (Xero)',
    description:
      'Customers and suppliers, by name: contact id, name, number, e-mail, tax number, whether customer or supplier, and balances. Search in name, number and e-mail. Bank details are never shown.',
    inputShape: {
      search: searchText(100).optional().describe('Search in name, contact number and e-mail.'),
      kind: z.enum(['customer', 'supplier']).optional().describe('Only customers or only suppliers.'),
      includeArchived: z.boolean().optional().describe('Include archived contacts.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed contacts.',
    upstream: [READ_BACK('/Contacts')],
    handler: async (client, input) => listContacts(client, input),
  }),
  defineTool({
    name: 'xero_get_contact',
    title: 'Get contact (Xero)',
    description: 'One contact with addresses, phones, persons, payment terms, default accounts and balances. Bank details are never shown.',
    inputShape: { contactId: guid('The contact (from list_contacts).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched contact.',
    upstream: [READ_BACK('/Contacts/{contactId}')],
    handler: async (client, input) => getContact(client, input),
  }),
  defineTool({
    name: 'xero_create_contact',
    title: 'Create contact (Xero)',
    description: `Create a customer or supplier. Bank details cannot be set. ${WRITE_NOTE}`,
    inputShape: { name: text(255).min(1).describe('Name (unique in Xero).'), ...contactFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created contact.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/Contacts` }],
    change: change('create', 'contact', { fields: 'fields' }),
    handler: async (client, input) => createContact(client, input),
  }),
  defineTool({
    name: 'xero_update_contact',
    title: 'Update contact (Xero)',
    description: `Change fields of a contact; the answer holds the old values under before. Bank details cannot be changed. ${WRITE_NOTE}`,
    inputShape: { contactId: guid('The contact.'), name: text(255).min(1).optional().describe('Name.'), ...contactFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated contact.',
    upstream: [READ_BACK('/Contacts/{contactId}'), { access: 'write', method: 'POST', path: `${API}/Contacts/{contactId}` }],
    change: change('update', 'contact', { contactId: 'guid', fields: 'fields' }),
    check: someChange('contactId'),
    handler: async (client, input) => updateContact(client, input),
  }),

  // -------------------------------------------------------------------------
  // Invoices and bills

  defineTool({
    name: 'xero_list_invoices',
    title: 'List invoices and bills (Xero)',
    description:
      'Sales invoices (ACCREC) and bills from suppliers (ACCPAY), newest first, without lines: number, contact, dates, status, totals, amount due and paid. Filter by type, status, contact, date or due date, or search in number and reference.',
    inputShape: {
      type: z.enum(INVOICE_TYPES).optional().describe('ACCREC for sales invoices, ACCPAY for bills.'),
      statuses: z.array(z.enum(INVOICE_STATUSES)).min(1).max(6).optional().describe('Only these statuses.'),
      contactId: guid('Only this contact.').optional(),
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      dueFrom: dateSchema.optional().describe('First due date, YYYY-MM-DD.'),
      dueTo: dateSchema.optional().describe('Last due date, YYYY-MM-DD.'),
      search: searchText(100).optional().describe('Search in invoice number and reference.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed invoices.',
    upstream: [READ_BACK('/Invoices')],
    check: all(input => period(input), input => period(input, 'dueFrom', 'dueTo')),
    handler: async (client, input) => listInvoices(client, input),
  }),
  defineTool({
    name: 'xero_get_invoice',
    title: 'Get invoice or bill (Xero)',
    description: 'One invoice or bill with its lines, payments, credit notes used against it, status and totals.',
    inputShape: { invoiceId: guid('The invoice (from list_invoices).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched invoice.',
    upstream: [READ_BACK('/Invoices/{invoiceId}')],
    handler: async (client, input) => getInvoice(client, input),
  }),
  defineTool({
    name: 'xero_create_invoice',
    title: 'Create invoice or bill (Xero)',
    description: `Create a sales invoice (ACCREC) or a bill from a supplier (ACCPAY), as a draft by default, or submitted for approval or approved at once. Nothing is e-mailed. ${WRITE_NOTE}`,
    inputShape: {
      type: z.enum(INVOICE_TYPES).describe('ACCREC for a sales invoice, ACCPAY for a bill.'),
      contactId: guid('The customer or supplier (from list_contacts).'),
      ...documentShape,
      dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD (default from the payment terms).'),
      invoiceNumber: text(255).min(1).optional().describe('Number: for a bill, the supplier’s invoice number; for a sales invoice Xero numbers it.'),
      status: z.enum(['DRAFT', 'SUBMITTED', 'AUTHORISED']).optional().describe('DRAFT (default), SUBMITTED for approval, or AUTHORISED (approved).'),
      lines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created invoice.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/Invoices` }],
    change: change('create', 'invoice', { type: 'kind', contactId: 'guid', status: 'kind', date: 'date', lines: 'count' }),
    check: all(linesCheck, input => period(input, 'date', 'dueDate')),
    handler: async (client, input) => createInvoice(client, input),
  }),
  defineTool({
    name: 'xero_create_invoice_draft',
    title: 'Create draft sales invoice (Xero)',
    description: `Create a sales invoice (ACCREC) to a customer as a draft, and only that: it cannot be a bill, cannot be submitted or approved, and nothing is e-mailed. For a role that makes invoice drafts that someone else approves and sends. ${WRITE_NOTE}`,
    inputShape: {
      contactId: guid('The customer (from list_contacts).'),
      ...documentShape,
      dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD (default from the payment terms).'),
      lines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft sales invoice.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/Invoices` }],
    change: change('create', 'invoice', { contactId: 'guid', date: 'date', lines: 'count' }),
    check: all(linesCheck, input => period(input, 'date', 'dueDate')),
    // Type and status are fixed here, never taken from the input.
    handler: async (client, input) => createInvoice(client, { ...input, type: 'ACCREC', status: 'DRAFT' }),
  }),
  defineTool({
    name: 'xero_update_invoice',
    title: 'Update draft invoice or bill (Xero)',
    description: `Change an invoice or bill that is a draft or waiting for approval; refused for one that is approved, paid or sent. Lines given replace all lines. The answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: guid('The invoice.'),
      contactId: guid('The customer or supplier.').optional(),
      ...documentShape,
      dueDate: dateSchema.optional().describe('Due date, YYYY-MM-DD.'),
      invoiceNumber: text(255).min(1).optional().describe('Number.'),
      lines: lines.optional().describe('All lines (replace the current ones).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated invoice.',
    upstream: [READ_BACK('/Invoices/{invoiceId}'), { access: 'write', method: 'POST', path: `${API}/Invoices/{invoiceId}` }],
    change: change('update', 'invoice', { invoiceId: 'guid', fields: 'fields' }),
    check: all(someChange('invoiceId'), linesCheck),
    handler: async (client, input) => updateInvoice(client, input),
  }),
  defineTool({
    name: 'xero_approve_invoice',
    title: 'Approve invoice or bill (Xero)',
    description: `Approve (AUTHORISED) an invoice or bill that is a draft or waiting for approval. A sales invoice is not e-mailed by this. ${WRITE_NOTE}`,
    inputShape: { invoiceId: guid('The invoice.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Approved invoice.',
    upstream: [READ_BACK('/Invoices/{invoiceId}'), { access: 'write', method: 'POST', path: `${API}/Invoices/{invoiceId}` }],
    change: change('approve', 'invoice', { invoiceId: 'guid' }),
    handler: async (client, input) => approveInvoice(client, input),
  }),
  defineTool({
    name: 'xero_delete_invoice_draft',
    title: 'Delete draft invoice or bill (Xero)',
    description: `Delete an invoice or bill that is a draft or waiting for approval, checked right before the delete; one that is approved, paid or voided is refused. ${WRITE_NOTE}`,
    inputShape: { invoiceId: guid('The invoice.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft invoice.',
    upstream: [READ_BACK('/Invoices/{invoiceId}'), { access: 'write', method: 'POST', path: `${API}/Invoices/{invoiceId}` }],
    change: change('delete', 'invoice', { invoiceId: 'guid' }),
    handler: async (client, input) => deleteInvoiceDraft(client, input),
  }),
  defineTool({
    name: 'xero_send_invoice',
    title: 'E-mail invoice (Xero)',
    description: `E-mail an approved sales invoice to the contact's own e-mail address in Xero (no receiver can be given). ${WRITE_NOTE}`,
    inputShape: { invoiceId: guid('The sales invoice.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'E-mailed invoice.',
    upstream: [READ_BACK('/Invoices/{invoiceId}'), { access: 'write', method: 'POST', path: `${API}/Invoices/{invoiceId}/Email` }],
    change: change('send', 'invoice', { invoiceId: 'guid' }),
    handler: async (client, input) => sendInvoice(client, input),
  }),

  // -------------------------------------------------------------------------
  // Credit notes

  defineTool({
    name: 'xero_list_credit_notes',
    title: 'List credit notes (Xero)',
    description: 'Credit notes to customers (ACCRECCREDIT) and from suppliers (ACCPAYCREDIT), newest first. Filter by type, status, contact or date.',
    inputShape: {
      type: z.enum(CREDIT_NOTE_TYPES).optional().describe('ACCRECCREDIT (sales) or ACCPAYCREDIT (purchases).'),
      status: z.enum(INVOICE_STATUSES).optional().describe('Only this status.'),
      contactId: guid('Only this contact.').optional(),
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed credit notes.',
    upstream: [READ_BACK('/CreditNotes')],
    check: input => period(input),
    handler: async (client, input) => listCreditNotes(client, input),
  }),
  defineTool({
    name: 'xero_get_credit_note',
    title: 'Get credit note (Xero)',
    description: 'One credit note with lines, allocations to invoices and remaining credit.',
    inputShape: { creditNoteId: guid('The credit note (from list_credit_notes).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched credit note.',
    upstream: [READ_BACK('/CreditNotes/{creditNoteId}')],
    handler: async (client, input) => getCreditNote(client, input),
  }),
  defineTool({
    name: 'xero_create_credit_note',
    title: 'Create credit note (Xero)',
    description: `Create a credit note to a customer (ACCRECCREDIT) or from a supplier (ACCPAYCREDIT), as a draft by default. ${WRITE_NOTE}`,
    inputShape: {
      type: z.enum(CREDIT_NOTE_TYPES).describe('ACCRECCREDIT (to a customer) or ACCPAYCREDIT (from a supplier).'),
      contactId: guid('The customer or supplier.'),
      ...documentShape,
      creditNoteNumber: text(255).min(1).optional().describe('Number (for a supplier’s credit note, theirs).'),
      status: z.enum(['DRAFT', 'SUBMITTED', 'AUTHORISED']).optional().describe('DRAFT (default), SUBMITTED or AUTHORISED.'),
      lines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created credit note.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/CreditNotes` }],
    change: change('create', 'credit_note', { type: 'kind', contactId: 'guid', status: 'kind', date: 'date', lines: 'count' }),
    check: linesCheck,
    handler: async (client, input) => createCreditNote(client, input),
  }),
  defineTool({
    name: 'xero_update_credit_note',
    title: 'Update draft credit note (Xero)',
    description: `Change a credit note that is a draft or waiting for approval. Lines given replace all lines. ${WRITE_NOTE}`,
    inputShape: {
      creditNoteId: guid('The credit note.'),
      contactId: guid('The customer or supplier.').optional(),
      ...documentShape,
      creditNoteNumber: text(255).min(1).optional().describe('Number.'),
      lines: lines.optional().describe('All lines (replace the current ones).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated credit note.',
    upstream: [READ_BACK('/CreditNotes/{creditNoteId}'), { access: 'write', method: 'POST', path: `${API}/CreditNotes/{creditNoteId}` }],
    change: change('update', 'credit_note', { creditNoteId: 'guid', fields: 'fields' }),
    check: all(someChange('creditNoteId'), linesCheck),
    handler: async (client, input) => updateCreditNote(client, input),
  }),
  defineTool({
    name: 'xero_approve_credit_note',
    title: 'Approve credit note (Xero)',
    description: `Approve (AUTHORISED) a credit note that is a draft or waiting for approval. ${WRITE_NOTE}`,
    inputShape: { creditNoteId: guid('The credit note.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Approved credit note.',
    upstream: [READ_BACK('/CreditNotes/{creditNoteId}'), { access: 'write', method: 'POST', path: `${API}/CreditNotes/{creditNoteId}` }],
    change: change('approve', 'credit_note', { creditNoteId: 'guid' }),
    handler: async (client, input) => approveCreditNote(client, input),
  }),
  defineTool({
    name: 'xero_delete_credit_note_draft',
    title: 'Delete draft credit note (Xero)',
    description: `Delete a credit note that is a draft or waiting for approval, checked right before the delete. ${WRITE_NOTE}`,
    inputShape: { creditNoteId: guid('The credit note.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft credit note.',
    upstream: [READ_BACK('/CreditNotes/{creditNoteId}'), { access: 'write', method: 'POST', path: `${API}/CreditNotes/{creditNoteId}` }],
    change: change('delete', 'credit_note', { creditNoteId: 'guid' }),
    handler: async (client, input) => deleteCreditNoteDraft(client, input),
  }),
  defineTool({
    name: 'xero_allocate_credit_note',
    title: 'Use credit note against invoice (Xero)',
    description: `Use an approved credit note against an approved invoice or bill of the same contact (an allocation in the accounts; no money moves). ${WRITE_NOTE}`,
    inputShape: {
      creditNoteId: guid('The approved credit note.'),
      invoiceId: guid('The approved invoice or bill.'),
      amount: positiveMoney.describe('Amount to use, at most what is left on both.'),
      date: dateSchema.optional().describe('Date, YYYY-MM-DD (default today).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Allocated credit note.',
    upstream: [
      READ_BACK('/CreditNotes/{creditNoteId}'),
      READ_BACK('/Invoices/{invoiceId}'),
      { access: 'write', method: 'PUT', path: `${API}/CreditNotes/{creditNoteId}/Allocations` },
    ],
    change: change('allocate', 'credit_note', { creditNoteId: 'guid', invoiceId: 'guid', date: 'date' }),
    handler: async (client, input) => allocateCreditNote(client, input),
  }),

  // -------------------------------------------------------------------------
  // Payments and bank transactions

  defineTool({
    name: 'xero_list_payments',
    title: 'List payments (Xero)',
    description: 'Payments registered against invoices, bills and credit notes, newest first. Filter by date, status, type or invoice.',
    inputShape: {
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      status: z.enum(PAYMENT_STATUSES).optional().describe('Only this status.'),
      paymentType: z.enum(PAYMENT_TYPES).optional().describe('Only this type, e.g. ACCRECPAYMENT (from customers) or ACCPAYPAYMENT (to suppliers).'),
      invoiceId: guid('Only payments on this invoice.').optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed payments.',
    upstream: [READ_BACK('/Payments')],
    check: input => period(input),
    handler: async (client, input) => listPayments(client, input),
  }),
  defineTool({
    name: 'xero_get_payment',
    title: 'Get payment (Xero)',
    description: 'One payment: invoice, account, date, amount, reference and status.',
    inputShape: { paymentId: guid('The payment (from list_payments).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched payment.',
    upstream: [READ_BACK('/Payments/{paymentId}')],
    handler: async (client, input) => getPayment(client, input),
  }),
  defineTool({
    name: 'xero_register_payment',
    title: 'Register payment (Xero)',
    description: `Register in the accounts a payment that was made on an approved invoice or bill: received from a customer, or paid to a supplier outside Xero. It moves no money and pays no one. The account is one of the organization's own bank accounts (list_accounts with bankAccountsOnly). ${WRITE_NOTE}`,
    inputShape: {
      invoiceId: guid('The approved invoice or bill.'),
      accountId: guid('The bank account the money went in or out of (list_accounts).').optional(),
      accountCode: accountCode.optional().describe('Or the code of that account.'),
      date: dateSchema.describe('Payment date, YYYY-MM-DD.'),
      amount: positiveMoney.describe('Amount, in the invoice currency.'),
      reference: text(255).optional().describe('Reference.'),
      currencyRate: z.number().finite().gt(0).max(1_000_000).optional().describe('Exchange rate, for an invoice in a foreign currency.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Registered payment.',
    upstream: [READ_BACK('/Invoices/{invoiceId}'), { access: 'write', method: 'PUT', path: `${API}/Payments` }],
    change: change('register_payment', 'payment', { invoiceId: 'guid', accountId: 'guid', date: 'date' }),
    check: input => ((input.accountId === undefined) === (input.accountCode === undefined) ? 'Give accountId or accountCode, not both.' : undefined),
    handler: async (client, input) => registerPayment(client, input),
  }),
  defineTool({
    name: 'xero_list_bank_transactions',
    title: 'List bank transactions (Xero)',
    description: 'Spend and receive money transactions on the bank accounts, newest first. Filter by date, type, status or bank account.',
    inputShape: {
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      type: z.enum(BANK_TRANSACTION_TYPES).optional().describe('Only this type.'),
      status: z.enum(PAYMENT_STATUSES).optional().describe('Only this status.'),
      bankAccountId: guid('Only this bank account (list_accounts).').optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed bank transactions.',
    upstream: [READ_BACK('/BankTransactions')],
    check: input => period(input),
    handler: async (client, input) => listBankTransactions(client, input),
  }),
  defineTool({
    name: 'xero_get_bank_transaction',
    title: 'Get bank transaction (Xero)',
    description: 'One bank transaction with its lines and whether it is reconciled.',
    inputShape: { bankTransactionId: guid('The bank transaction.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched bank transaction.',
    upstream: [READ_BACK('/BankTransactions/{bankTransactionId}')],
    handler: async (client, input) => getBankTransaction(client, input),
  }),

  // -------------------------------------------------------------------------
  // Accounts, tax rates, tracking (read only)

  defineTool({
    name: 'xero_list_accounts',
    title: 'List accounts (Xero)',
    description:
      'The chart of accounts, read only: code, name, type, class, tax type and whether payments are allowed. Bank account numbers are never shown. The chart of accounts cannot be changed here.',
    inputShape: {
      accountClass: z.enum(ACCOUNT_CLASSES).optional().describe('Only this class.'),
      bankAccountsOnly: z.boolean().optional().describe('Only the bank accounts (to register payments).'),
      includeArchived: z.boolean().optional().describe('Include archived accounts.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed accounts.',
    upstream: [READ_BACK('/Accounts')],
    handler: async (client, input) => listAccounts(client, input),
  }),
  defineTool({
    name: 'xero_list_tax_rates',
    title: 'List tax rates (Xero)',
    description: 'Tax rates (momskoder) with their tax type, name and rate, read only.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed tax rates.',
    upstream: [READ_BACK('/TaxRates')],
    handler: async client => listTaxRates(client),
  }),
  defineTool({
    name: 'xero_list_tracking_categories',
    title: 'List tracking categories (Xero)',
    description: 'Tracking categories (e.g. departments or projects) and their options, read only.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed tracking categories.',
    upstream: [READ_BACK('/TrackingCategories')],
    handler: async client => listTrackingCategories(client),
  }),

  // -------------------------------------------------------------------------
  // Items

  defineTool({
    name: 'xero_list_items',
    title: 'List items (Xero)',
    description: 'Items (varer and services): code, name, descriptions, sales and purchase price, account and tax type.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed items.',
    upstream: [READ_BACK('/Items')],
    handler: async client => listItems(client),
  }),
  defineTool({
    name: 'xero_get_item',
    title: 'Get item (Xero)',
    description: 'One item.',
    inputShape: { itemId: guid('The item (from list_items).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched item.',
    upstream: [READ_BACK('/Items/{itemId}')],
    handler: async (client, input) => getItem(client, input),
  }),
  defineTool({
    name: 'xero_create_item',
    title: 'Create item (Xero)',
    description: `Create an item (not a tracked inventory item). ${WRITE_NOTE}`,
    inputShape: { code: itemCode.describe('Item code (unique, at most 30 characters).'), ...itemFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created item.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/Items` }],
    change: change('create', 'item', { fields: 'fields' }),
    handler: async (client, input) => createItem(client, input),
  }),
  defineTool({
    name: 'xero_update_item',
    title: 'Update item (Xero)',
    description: `Change fields of an item; the answer holds the old values under before. ${WRITE_NOTE}`,
    inputShape: { itemId: guid('The item.'), code: itemCode.optional().describe('Item code.'), ...itemFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated item.',
    upstream: [READ_BACK('/Items/{itemId}'), { access: 'write', method: 'POST', path: `${API}/Items/{itemId}` }],
    change: change('update', 'item', { itemId: 'guid', fields: 'fields' }),
    check: someChange('itemId'),
    handler: async (client, input) => updateItem(client, input),
  }),

  // -------------------------------------------------------------------------
  // Quotes

  defineTool({
    name: 'xero_list_quotes',
    title: 'List quotes (Xero)',
    description: 'Quotes (tilbud), newest first: number, contact, dates, status and totals. Filter by status, contact or date.',
    inputShape: {
      status: z.enum(QUOTE_STATUSES).optional().describe('Only this status.'),
      contactId: guid('Only this contact.').optional(),
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      page: pageShape.page,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed quotes.',
    upstream: [READ_BACK('/Quotes')],
    check: input => period(input),
    handler: async (client, input) => listQuotes(client, input),
  }),
  defineTool({
    name: 'xero_get_quote',
    title: 'Get quote (Xero)',
    description: 'One quote with lines, terms and totals.',
    inputShape: { quoteId: guid('The quote (from list_quotes).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched quote.',
    upstream: [READ_BACK('/Quotes/{quoteId}')],
    handler: async (client, input) => getQuote(client, input),
  }),
  defineTool({
    name: 'xero_create_quote',
    title: 'Create quote (Xero)',
    description: `Create a quote as a draft. Nothing is sent. ${WRITE_NOTE}`,
    inputShape: { contactId: guid('The customer.'), ...documentShape, date: dateSchema.describe('Date, YYYY-MM-DD.'), ...quoteFields, lines },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created quote.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/Quotes` }],
    change: change('create', 'quote', { contactId: 'guid', date: 'date', lines: 'count' }),
    check: all(linesCheck, input => period(input, 'date', 'expiryDate')),
    handler: async (client, input) => createQuote(client, input),
  }),
  defineTool({
    name: 'xero_update_quote',
    title: 'Update draft quote (Xero)',
    description: `Change a quote that is a draft; refused once it is sent, accepted, declined or invoiced. Lines given replace all lines. ${WRITE_NOTE}`,
    inputShape: {
      quoteId: guid('The quote.'),
      contactId: guid('The customer.').optional(),
      ...documentShape,
      ...quoteFields,
      lines: lines.optional().describe('All lines (replace the current ones).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated quote.',
    upstream: [READ_BACK('/Quotes/{quoteId}'), { access: 'write', method: 'POST', path: `${API}/Quotes/{quoteId}` }],
    change: change('update', 'quote', { quoteId: 'guid', fields: 'fields' }),
    check: all(someChange('quoteId'), linesCheck),
    handler: async (client, input) => updateQuoteDraft(client, input),
  }),
  defineTool({
    name: 'xero_delete_quote_draft',
    title: 'Delete draft quote (Xero)',
    description: `Delete a quote that is a draft, checked right before the delete. ${WRITE_NOTE}`,
    inputShape: { quoteId: guid('The quote.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft quote.',
    upstream: [READ_BACK('/Quotes/{quoteId}'), { access: 'write', method: 'POST', path: `${API}/Quotes/{quoteId}` }],
    change: change('delete', 'quote', { quoteId: 'guid' }),
    handler: async (client, input) => deleteQuoteDraft(client, input),
  }),

  // -------------------------------------------------------------------------
  // Purchase orders

  defineTool({
    name: 'xero_list_purchase_orders',
    title: 'List purchase orders (Xero)',
    description: 'Purchase orders, newest first: number, supplier, dates, status and totals. Filter by status or date.',
    inputShape: {
      status: z.enum(PURCHASE_ORDER_STATUSES).optional().describe('Only this status.'),
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed purchase orders.',
    upstream: [READ_BACK('/PurchaseOrders')],
    check: input => period(input),
    handler: async (client, input) => listPurchaseOrders(client, input),
  }),
  defineTool({
    name: 'xero_get_purchase_order',
    title: 'Get purchase order (Xero)',
    description: 'One purchase order with lines, delivery details and totals.',
    inputShape: { purchaseOrderId: guid('The purchase order.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched purchase order.',
    upstream: [READ_BACK('/PurchaseOrders/{purchaseOrderId}')],
    handler: async (client, input) => getPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'xero_create_purchase_order',
    title: 'Create purchase order (Xero)',
    description: `Create a purchase order to a supplier, as a draft by default. Nothing is sent. ${WRITE_NOTE}`,
    inputShape: {
      contactId: guid('The supplier.'),
      ...documentShape,
      ...purchaseOrderFields,
      status: z.enum(['DRAFT', 'SUBMITTED', 'AUTHORISED']).optional().describe('DRAFT (default), SUBMITTED or AUTHORISED.'),
      lines,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created purchase order.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/PurchaseOrders` }],
    change: change('create', 'purchase_order', { contactId: 'guid', status: 'kind', date: 'date', lines: 'count' }),
    check: linesCheck,
    handler: async (client, input) => createPurchaseOrder(client, input),
  }),
  defineTool({
    name: 'xero_update_purchase_order',
    title: 'Update draft purchase order (Xero)',
    description: `Change a purchase order that is a draft or waiting for approval. Lines given replace all lines. ${WRITE_NOTE}`,
    inputShape: {
      purchaseOrderId: guid('The purchase order.'),
      contactId: guid('The supplier.').optional(),
      ...documentShape,
      ...purchaseOrderFields,
      lines: lines.optional().describe('All lines (replace the current ones).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated purchase order.',
    upstream: [READ_BACK('/PurchaseOrders/{purchaseOrderId}'), { access: 'write', method: 'POST', path: `${API}/PurchaseOrders/{purchaseOrderId}` }],
    change: change('update', 'purchase_order', { purchaseOrderId: 'guid', fields: 'fields' }),
    check: all(someChange('purchaseOrderId'), linesCheck),
    handler: async (client, input) => updatePurchaseOrder(client, input),
  }),
  defineTool({
    name: 'xero_approve_purchase_order',
    title: 'Approve purchase order (Xero)',
    description: `Approve (AUTHORISED) a purchase order that is a draft or waiting for approval. Nothing is sent. ${WRITE_NOTE}`,
    inputShape: { purchaseOrderId: guid('The purchase order.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Approved purchase order.',
    upstream: [READ_BACK('/PurchaseOrders/{purchaseOrderId}'), { access: 'write', method: 'POST', path: `${API}/PurchaseOrders/{purchaseOrderId}` }],
    change: change('approve', 'purchase_order', { purchaseOrderId: 'guid' }),
    handler: async (client, input) => approvePurchaseOrder(client, input),
  }),
  defineTool({
    name: 'xero_delete_purchase_order_draft',
    title: 'Delete draft purchase order (Xero)',
    description: `Delete a purchase order that is a draft or waiting for approval and was never sent, checked right before the delete. ${WRITE_NOTE}`,
    inputShape: { purchaseOrderId: guid('The purchase order.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft purchase order.',
    upstream: [READ_BACK('/PurchaseOrders/{purchaseOrderId}'), { access: 'write', method: 'POST', path: `${API}/PurchaseOrders/{purchaseOrderId}` }],
    change: change('delete', 'purchase_order', { purchaseOrderId: 'guid' }),
    handler: async (client, input) => deletePurchaseOrderDraft(client, input),
  }),

  // -------------------------------------------------------------------------
  // Manual journals

  defineTool({
    name: 'xero_list_manual_journals',
    title: 'List manual journals (Xero)',
    description: 'Manual journals (posteringer), newest first: narration, date, status and lines. Filter by status or date.',
    inputShape: {
      status: z.enum(MANUAL_JOURNAL_STATUSES).optional().describe('Only this status.'),
      from: dateSchema.optional().describe('First date, YYYY-MM-DD.'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed manual journals.',
    upstream: [READ_BACK('/ManualJournals')],
    check: input => period(input),
    handler: async (client, input) => listManualJournals(client, input),
  }),
  defineTool({
    name: 'xero_get_manual_journal',
    title: 'Get manual journal (Xero)',
    description: 'One manual journal with its lines.',
    inputShape: { manualJournalId: guid('The manual journal.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched manual journal.',
    upstream: [READ_BACK('/ManualJournals/{manualJournalId}')],
    handler: async (client, input) => getManualJournal(client, input),
  }),
  defineTool({
    name: 'xero_create_manual_journal',
    title: 'Create manual journal (Xero)',
    description: `Create a manual journal, as a draft by default or posted at once. The lines must balance: debits positive, credits negative, adding up to zero. ${WRITE_NOTE}`,
    inputShape: {
      narration: text(4000).min(1).describe('What the journal is for.'),
      date: dateSchema.optional().describe('Date, YYYY-MM-DD (default today).'),
      lineAmountTypes,
      showOnCashBasisReports: z.boolean().optional().describe('Show on cash basis reports (default true).'),
      status: z.enum(['DRAFT', 'POSTED']).optional().describe('DRAFT (default) or POSTED.'),
      lines: z.array(journalLine).min(2).max(200),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created manual journal.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/ManualJournals` }],
    change: change('create', 'manual_journal', { status: 'kind', date: 'date', lines: 'count' }),
    check: journalCheck,
    handler: async (client, input) => createManualJournal(client, input),
  }),
  defineTool({
    name: 'xero_update_manual_journal',
    title: 'Update draft manual journal (Xero)',
    description: `Change a manual journal that is a draft; refused once it is posted. Lines given replace all lines and must balance. ${WRITE_NOTE}`,
    inputShape: {
      manualJournalId: guid('The manual journal.'),
      narration: text(4000).min(1).optional().describe('What the journal is for.'),
      date: dateSchema.optional().describe('Date, YYYY-MM-DD.'),
      lineAmountTypes,
      showOnCashBasisReports: z.boolean().optional().describe('Show on cash basis reports.'),
      lines: z.array(journalLine).min(2).max(200).optional().describe('All lines (replace the current ones).'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated manual journal.',
    upstream: [READ_BACK('/ManualJournals/{manualJournalId}'), { access: 'write', method: 'POST', path: `${API}/ManualJournals/{manualJournalId}` }],
    change: change('update', 'manual_journal', { manualJournalId: 'guid', fields: 'fields' }),
    check: all(someChange('manualJournalId'), journalCheck),
    handler: async (client, input) => updateManualJournalDraft(client, input),
  }),
  defineTool({
    name: 'xero_post_manual_journal',
    title: 'Post manual journal (Xero)',
    description: `Post a manual journal that is a draft. ${WRITE_NOTE}`,
    inputShape: { manualJournalId: guid('The manual journal.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Posted manual journal.',
    upstream: [READ_BACK('/ManualJournals/{manualJournalId}'), { access: 'write', method: 'POST', path: `${API}/ManualJournals/{manualJournalId}` }],
    change: change('post', 'manual_journal', { manualJournalId: 'guid' }),
    handler: async (client, input) => postManualJournal(client, input),
  }),
  defineTool({
    name: 'xero_delete_manual_journal_draft',
    title: 'Delete draft manual journal (Xero)',
    description: `Delete a manual journal that is a draft, checked right before the delete; a posted one is refused. ${WRITE_NOTE}`,
    inputShape: { manualJournalId: guid('The manual journal.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Deleted draft manual journal.',
    upstream: [READ_BACK('/ManualJournals/{manualJournalId}'), { access: 'write', method: 'POST', path: `${API}/ManualJournals/{manualJournalId}` }],
    change: change('delete', 'manual_journal', { manualJournalId: 'guid' }),
    handler: async (client, input) => deleteManualJournalDraft(client, input),
  }),

  // -------------------------------------------------------------------------
  // Attachments

  defineTool({
    name: 'xero_list_attachments',
    title: 'List attachments (Xero)',
    description: 'The files attached to an invoice, credit note, bank transaction, contact, manual journal, quote or purchase order: name, type and size.',
    inputShape: {
      recordType: z.enum(ATTACHABLE).describe('The kind of record.'),
      recordId: guid('The record.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed attachments.',
    upstream: [READ_BACK('/{recordType}/{recordId}/Attachments')],
    handler: async (client, input) => listAttachments(client, input),
  }),
  defineTool({
    name: 'xero_attach_file',
    title: 'Attach file (Xero)',
    description: `Attach a file (a receipt, an invoice from a supplier, a document) to an invoice, credit note, bank transaction, contact, manual journal, quote or purchase order. At most 10 MB. ${WRITE_NOTE}`,
    inputShape: {
      recordType: z.enum(ATTACHABLE).describe('The kind of record.'),
      recordId: guid('The record.'),
      fileName: z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,98}\.[A-Za-z0-9]{1,5}$/, 'a file name with an extension, e.g. receipt.pdf')
        .refine(value => !value.includes('..'), 'without ..')
        .describe('File name with extension, e.g. receipt.pdf.'),
      contentType: z
        .enum(Object.keys(ATTACHMENT_TYPES) as [keyof typeof ATTACHMENT_TYPES, ...Array<keyof typeof ATTACHMENT_TYPES>])
        .describe('The file type. A PDF or an image must be the type its content is.'),
      contentBase64: z
        .string()
        .min(4)
        .max(ATTACHMENT_MAX_BASE64)
        .describe('The file, base64-encoded (standard alphabet, padded, no line breaks or data: prefix).'),
      includeOnline: z.boolean().optional().describe('Invoices and credit notes: show the file with the online invoice.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Attached file.',
    upstream: [{ access: 'write', method: 'PUT', path: `${API}/{recordType}/{recordId}/Attachments/{fileName}` }],
    change: change('attach', 'attachment', { recordType: 'kind', recordId: 'guid', contentType: 'kind' }),
    file: { field: 'contentBase64', nameField: 'fileName', typeField: 'contentType', maxBytes: ATTACHMENT_MAX_BYTES, types: ATTACHMENT_FILE_TYPES },
    handler: async (client, input) => attachFile(client, input),
  }),
  defineTool({
    name: 'xero_get_attachment',
    title: 'Open attachment (Xero)',
    description:
      'One file attached to an invoice, credit note, bank transaction, contact, manual journal, quote or purchase order, as a short-lived link the person can open (attachmentId from list_attachments), with its name, type and size. A small JPEG or PNG is also shown. The file itself is never in the answer. Only where the host gives file links.',
    inputShape: {
      recordType: z.enum(ATTACHABLE).describe('The kind of record.'),
      recordId: guid('The record.'),
      attachmentId: guid('The attachment (AttachmentID from list_attachments).'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Made a link to the attachment.',
    upstream: [READ_BACK('/{recordType}/{recordId}/Attachments'), READ_BACK('/{recordType}/{recordId}/Attachments/{attachmentId}')],
    handler: async (client, input) => getAttachment(client, input),
    openFile: async (client, ids) => openAttachment(client, ids as unknown as AttachmentIds),
  }),

  // -------------------------------------------------------------------------
  // Reports

  defineTool({
    name: 'xero_get_balance_sheet',
    title: 'Balance sheet (Xero)',
    description: 'The balance sheet at a date, optionally compared with earlier periods.',
    inputShape: {
      date: dateSchema.optional().describe('At this date, YYYY-MM-DD (default today).'),
      periods: z.number().int().min(1).max(11).optional().describe('Earlier periods to compare with.'),
      timeframe: z.enum(REPORT_TIMEFRAMES).optional().describe('Length of each period (default MONTH).'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the balance sheet.',
    upstream: [READ_BACK('/Reports/BalanceSheet')],
    handler: async (client, input) => getBalanceSheet(client, input),
  }),
  defineTool({
    name: 'xero_get_profit_and_loss',
    title: 'Profit and loss (Xero)',
    description: 'The profit and loss statement for a period, optionally compared with earlier periods.',
    inputShape: {
      from: dateSchema.optional().describe('First date, YYYY-MM-DD (default the start of this month).'),
      to: dateSchema.optional().describe('Last date, YYYY-MM-DD (default the end of this month).'),
      periods: z.number().int().min(1).max(11).optional().describe('Earlier periods to compare with.'),
      timeframe: z.enum(REPORT_TIMEFRAMES).optional().describe('Length of each period (default MONTH).'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched profit and loss.',
    upstream: [READ_BACK('/Reports/ProfitAndLoss')],
    check: input => period(input),
    handler: async (client, input) => getProfitAndLoss(client, input),
  }),
  defineTool({
    name: 'xero_get_trial_balance',
    title: 'Trial balance (Xero)',
    description: 'The trial balance (saldobalance) at a date.',
    inputShape: { date: dateSchema.optional().describe('At this date, YYYY-MM-DD (default today).') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the trial balance.',
    upstream: [READ_BACK('/Reports/TrialBalance')],
    handler: async (client, input) => getTrialBalance(client, input),
  }),
  defineTool({
    name: 'xero_get_aged_receivables',
    title: 'Aged receivables for a customer (Xero)',
    description: 'What one customer owes, by age (current, 30, 60, 90 days and older), invoice by invoice.',
    inputShape: {
      contactId: guid('The customer.'),
      date: dateSchema.optional().describe('At this date, YYYY-MM-DD (default today).'),
      from: dateSchema.optional().describe('Only invoices from this date.'),
      to: dateSchema.optional().describe('Only invoices to this date.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched aged receivables.',
    upstream: [READ_BACK('/Reports/AgedReceivablesByContact')],
    check: input => period(input),
    handler: async (client, input) => getAgedReport(client, 'AgedReceivablesByContact', input),
  }),
  defineTool({
    name: 'xero_get_aged_payables',
    title: 'Aged payables for a supplier (Xero)',
    description: 'What the organization owes one supplier, by age (current, 30, 60, 90 days and older), bill by bill.',
    inputShape: {
      contactId: guid('The supplier.'),
      date: dateSchema.optional().describe('At this date, YYYY-MM-DD (default today).'),
      from: dateSchema.optional().describe('Only bills from this date.'),
      to: dateSchema.optional().describe('Only bills to this date.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched aged payables.',
    upstream: [READ_BACK('/Reports/AgedPayablesByContact')],
    check: input => period(input),
    handler: async (client, input) => getAgedReport(client, 'AgedPayablesByContact', input),
  }),
  defineTool({
    name: 'xero_overdue_by_customer',
    title: 'Overdue invoices per customer (Xero)',
    description:
      `Who owes us money: the approved sales invoices (ACCREC, AUTHORISED) with something left to pay and a due date before today, summed per customer and sorted by the overdue amount, largest first. Per customer: the contact id, name, what is left to pay (AmountDue: payments, credit notes and prepayments used against the invoice are taken off) in the base currency, the number of overdue invoices, the oldest due date and how many days overdue it is today (in the organisation's time zone). Totals and the age brackets (1-30, 31-60, 61-90, over 90 days) cover all customers; limit (default ${OVERDUE_DEFAULT_LIMIT}, at most ${OVERDUE_MAX_LIMIT}) caps the list. An invoice in another currency is counted in notInBaseCurrency and left out of the sums, since Xero gives its amount due only in that currency. complete is false when there were more overdue invoices than one call reads. Only sums per customer and the oldest due date; no invoice lines, references or addresses.`,
    inputShape: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(OVERDUE_MAX_LIMIT)
        .optional()
        .describe(`The most customers to list, largest overdue amount first (default ${OVERDUE_DEFAULT_LIMIT}). The totals cover all customers.`),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Summed the overdue invoices per customer.',
    upstream: [READ_BACK('/Organisation'), READ_BACK('/Invoices')],
    outputSchema: OVERDUE_OUTPUT_SCHEMA,
    handler: async (client, input) => getOverdueByCustomer(client, input),
  }),
];

/** The fields the update tools can change: the names that may be logged (never their values). */
const UPDATE_FIELD_KEYS: ReadonlySet<string> = new Set(
  XERO_TOOLS.filter(tool => tool.change && (tool.change.action === 'update' || tool.change.action === 'create')).flatMap(tool =>
    Object.keys(tool.inputShape).filter(key => !key.endsWith('Id') || key === 'contactId' || key === 'brandingThemeId'),
  ),
);

/**
 * Validate a write call's input exactly as executeTool does before it sends
 * anything: the strict schema, then the tool's own cross-field check. Used
 * by the change resolution, so a call it accepts is one that would run.
 */
export function validateCall(tool: ToolDefinition, input: unknown): { ok: true; data: Record<string, unknown> } | { ok: false } {
  const parsed = tool.inputSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false };
  const data = parsed.data as Record<string, unknown>;
  return tool.check?.(data) ? { ok: false } : { ok: true, data };
}

export function findTool(name: string): ToolDefinition | undefined {
  return XERO_TOOLS.find(tool => tool.name === name);
}

/** The pseudonym of a value: HMAC-SHA-256 with the host's key, else SHA-256; 16 hex characters with a prefix. */
export function pseudonym(value: string, key?: string | Uint8Array): string {
  if (key !== undefined && key.length > 0) {
    return `hmac:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`;
  }
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

const KIND_VALUES = /^[A-Za-z][A-Za-z_-]{0,19}$/;

/**
 * The value of one log field when it has exactly the field's type; otherwise
 * undefined. Never a name, an amount or a text.
 */
export function logFieldValue(
  type: XeroLogFieldType,
  value: unknown,
  _pseudonymKey?: string | Uint8Array,
): string | number | boolean | undefined {
  switch (type) {
    case 'guid':
      return isGuid(value) ? value.toLowerCase() : undefined;
    case 'date':
      return isIsoDate(value) ? value : undefined;
    case 'count':
      return Array.isArray(value) ? value.length : undefined;
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'kind':
      return typeof value === 'string' && KIND_VALUES.test(value) ? value : undefined;
    case 'fields': {
      // The whole validated input: the names of the fields given, never their values.
      if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
      const names = Object.keys(value)
        .filter(key => UPDATE_FIELD_KEYS.has(key) && (value as Record<string, unknown>)[key] !== undefined)
        .sort();
      return names.length > 0 ? names.join(',') : undefined;
    }
    default:
      return undefined;
  }
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(XERO_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (XERO_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return XERO_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        // The fixed form of the answer, as the gateway gives it; the SDK checks structuredContent against it.
        ...(tool.outputSchema ? { outputSchema: z.fromJSONSchema(tool.outputSchema as Parameters<typeof z.fromJSONSchema>[0]) } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        let result: { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: true };
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          const data = await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input));
          // Xero data can echo a token, in values or in object keys: redacted as data before it is serialised (a
          // serialised token is escaped and no longer matches), as on the gateway.
          result = mcpToolResult(tool, redactDeep(redactDeep(data, client.redactor), client.redactor));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          // A request Xero refused gives its fixed form after our message, with Xero's messages as data.
          result = { isError: true, content: [{ type: 'text' as const, text: errorText(error, client.redactor) }] };
        }
        // The same last check as the gateway: a result that still holds a whole token is withheld whole. A text that
        // only shares some characters with a token is ordinary data and is passed on as it came.
        return leaksSecret(result, client.redactor) ? withheldResult() : result;
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * The audit's view of a call context. Nothing the host sends is kept in
 * clear: a request id may be any text (a name, a phone number, an address),
 * so the audit keeps its pseudonym, which still ties the lines of one call
 * together for the host that knows the key; without a request id the audit
 * makes one. The caller becomes a pseudonym the same way. Both are keyed
 * with the host's policy.pseudonymKey when given.
 */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  const key = currentInstancePolicy()?.pseudonymKey;
  const given = typeof value.requestId === 'string' && value.requestId.length > 0 ? value.requestId.slice(0, 1000) : undefined;
  const requestId = given === undefined ? newRequestId() : pseudonym(given, key);
  const caller = contextString(value.caller, 320);
  return {
    requestId,
    ...(caller === undefined ? {} : { caller: pseudonym(caller, key) }),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
  run?: (client: UpstreamClient, input: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  const target = auditTarget(input);
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  const refusal = inputPolicy.allowed ? tool.check?.(input) : undefined;
  if (!inputPolicy.allowed || refusal) {
    const reason = inputPolicy.allowed ? (refusal as string) : inputPolicy.reason;
    await writeAuditEvent({ requestId, tool: tool.name, caller, action: 'policy_denied', target, reason }, { redactor });
    throw new Error(reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    // `run` instead of the handler: the same call under the same policy and audit (the gateway's openFile).
    const result = run ? await run(handlerClient, input) : await tool.handler(handlerClient, input as never);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target,
      status: 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

/** Why a call was rejected before it ran: a fixed code, never text from the caller. */
export type RejectionCode = 'unknown_tool' | 'invalid_input';

/**
 * Audit a call rejected before execution (unknown tool or invalid input).
 * The record holds only what we wrote: a known tool name (an unknown one is
 * recorded as `unknown` with a pseudonym of what was given), the argument
 * names that the tool's schema knows, the number of other arguments, and a
 * fixed code. A caller can put a name or a text anywhere, so nothing it
 * chose is logged in clear.
 */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  code: RejectionCode,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const tool = typeof toolName === 'string' ? findTool(toolName) : undefined;
  const known = new Set(tool ? Object.keys(tool.inputShape) : []);
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  const fields = keys.filter(key => known.has(key)).sort();
  await writeAuditEvent({
    requestId,
    tool: tool ? tool.name : 'unknown',
    caller,
    action: 'rejected',
    target: {
      ...(tool ? {} : { toolPseudonym: pseudonym(String(toolName).slice(0, 200)) }),
      fields,
      otherFields: keys.length - fields.length,
    },
    reason: code,
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  // A tool with a fixed form also gives its (redacted) data as structuredContent, the same as the text.
  return tool.outputSchema ? { content, structuredContent: data as Record<string, unknown> } : { content };
}
