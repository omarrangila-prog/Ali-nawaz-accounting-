import type { ISODate, Period } from '@/types';

export function uid(): string {
  return (
    Date.now().toString(36) + Math.random().toString(36).slice(2, 10)
  ).toUpperCase();
}

export function now(): number {
  return Date.now();
}

export function todayISO(): ISODate {
  return new Date().toISOString().slice(0, 10);
}

export function periodOf(dateISO: ISODate): Period {
  const [y, m] = dateISO.split('-').map(Number);
  return { year: y, month: m };
}

/**
 * Default entry date for a selected period. If the period is the current month,
 * use today; otherwise use the 1st of that month so new entries land inside the
 * month the user is viewing without touching the date field.
 */
export function defaultDateForPeriod(p: Period): ISODate {
  const today = new Date();
  if (p.year === today.getFullYear() && p.month === today.getMonth() + 1) {
    return today.toISOString().slice(0, 10);
  }
  return `${p.year}-${String(p.month).padStart(2, '0')}-01`;
}

export function periodKey(p: Period): string {
  return `${p.year}-${String(p.month).padStart(2, '0')}`;
}

export function samePeriod(a: Period, b: Period): boolean {
  return a.year === b.year && a.month === b.month;
}

/** Returns the previous month/year. */
export function prevPeriod(p: Period): Period {
  return p.month === 1
    ? { month: 12, year: p.year - 1 }
    : { month: p.month - 1, year: p.year };
}

export const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export function monthName(m: number): string {
  return MONTHS[m - 1] ?? '';
}

/*
 * One formatter each, made once. toLocaleString() with a locale builds a new
 * formatter on EVERY call, which on a 2,800-row Cash Book cost about a second
 * per screen update. Same locale and options, so the text is identical.
 */
const NUMBER_FMT = new Intl.NumberFormat('en-PK');
const DATE_FMT = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const dateText = new Map<string, string>();

export function formatMoney(n: number, currency = 'PKR'): string {
  const sign = n < 0 ? '-' : '';
  const v = Math.abs(Math.round(n));
  return `${sign}${currency} ${NUMBER_FMT.format(v)}`;
}

export function formatNumber(n: number): string {
  return NUMBER_FMT.format(Math.round(n));
}

export function formatDate(iso: ISODate): string {
  let text = dateText.get(iso);
  if (text === undefined) {
    text = DATE_FMT.format(new Date(iso + 'T00:00:00'));
    if (dateText.size > 20000) dateText.clear();
    dateText.set(iso, text);
  }
  return text;
}

export function clampPositive(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Case-insensitive fuzzy contains for search + smart-entry party matching. */
export function fuzzyIncludes(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase().trim());
}

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * Normalize a bond denomination for duplicate detection: strip commas/spaces
 * and lowercase, so "1,500", "1500" and " 1500 " all match. Numeric names are
 * compared by number when possible (so "01500" == "1500").
 */
export function normalizeDenomination(name: string): string {
  const cleaned = name.trim().replace(/[,\s]/g, '').toLowerCase();
  const n = Number(cleaned);
  return Number.isFinite(n) && cleaned !== '' ? String(n) : cleaned;
}

/** Normalize a party name for duplicate detection (case + spacing). */
export function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Re-date an ISO date into a target month/year, keeping the day-of-month.
 * If the target month has fewer days (e.g. day 31 → February), clamp to the
 * last valid day of that month.
 */
export function shiftDateToPeriod(dateISO: ISODate, target: Period): ISODate {
  const day = Number(dateISO.split('-')[2]) || 1;
  const lastDay = new Date(target.year, target.month, 0).getDate();
  const d = Math.min(day, lastDay);
  return `${target.year}-${String(target.month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/**
 * Look a record up by id without searching the whole list each time. The
 * table is built once per list and reused until the list itself is replaced
 * (every data change gives a new list), so it is never out of date.
 */
export interface IdLookup<T> { get(id: string | null | undefined): T | undefined }
const idTables = new WeakMap<readonly { id: string }[], IdLookup<unknown>>();
export function byId<T extends { id: string }>(list: readonly T[]): IdLookup<T> {
  let table = idTables.get(list) as IdLookup<T> | undefined;
  if (!table) {
    const map = new Map(list.map((x) => [x.id, x]));
    table = { get: (id) => (id == null ? undefined : map.get(id)) };
    idTables.set(list, table);
  }
  return table;
}
