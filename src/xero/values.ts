/**
 * Value rules shared by tool schemas, handlers and the change resolution.
 *
 * Xero names records and organizations (tenants) by a GUID (`format: uuid` in
 * the published OpenAPI document, https://github.com/XeroAPI/Xero-OpenAPI),
 * accounts by a code, tax rates by a tax type. Dates are written
 * `YYYY-MM-DD` in requests.
 */

/** A GUID as Xero writes them: 8-4-4-4-12 hexadecimal digits. */
export const GUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isGuid(value: unknown): value is string {
  return typeof value === 'string' && GUID_PATTERN.test(value);
}

/** The organization (tenant) an instance serves: a GUID, as Xero's connections list gives it. */
export function isTenantId(value: unknown): value is string {
  return isGuid(value);
}

/** A calendar date written YYYY-MM-DD that exists. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** A date YYYY-MM-DD as Xero's filter language writes it: DateTime(2026, 01, 31). Only for a validated date. */
export function xeroDateTime(date: string): string {
  const [year, month, day] = date.split('-');
  return `DateTime(${year}, ${month}, ${day})`;
}

/**
 * Xero's JSON writes dates as `/Date(1518685950940+0000)/` (milliseconds
 * since 1970, with an optional offset). Such a string becomes an ISO date
 * (`YYYY-MM-DD`) when it is midnight UTC, else an ISO timestamp; any other
 * value is returned as it is.
 */
export function fromXeroDate(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const match = /^\/Date\((-?\d{1,15})([+-]\d{4})?\)\/$/.exec(value);
  if (!match) return value;
  const date = new Date(Number(match[1]));
  if (Number.isNaN(date.getTime())) return value;
  const iso = date.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso;
}
