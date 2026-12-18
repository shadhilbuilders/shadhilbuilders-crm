// The Lead Inbox's list view as ONE value, so the address bar can round-trip it
// (2026-12-18).
//
// History: D23 (2026-09-07) moved the search into the URL so back-navigation
// restored the slice, then the owner filter and the created-date pair joined it.
// The status filter, the page, the page size and the sort stayed in `useState`
// only - so opening a lead and coming back dropped them, and the operator
// re-picked "New" a dozen times a day. Reading the same list twice must not
// depend on which of those facts someone remembered to persist.
//
// Everything here is pure. The page owns React; this file owns the shape, the
// parser that trusts nothing it finds in a URL, and the serialiser that omits
// defaults instead of spelling them out.
import type { DateRange } from 'react-day-picker';

import { LEAD_STATES } from '@/lib/leads';
import { rangeFromParams, rangeToParams } from '@/lib/lead-date-range';

/** The columns the API accepts for `sortBy` (leads.service.ts whitelist). */
export const LEAD_SORT_COLUMNS = ['updatedAt', 'createdAt', 'name'] as const;
export type LeadSortColumn = (typeof LEAD_SORT_COLUMNS)[number];
export type LeadSortDir = 'asc' | 'desc';

/** 10 rows a page: the DataTable's first page-size option and the inbox default. */
export const LEAD_LIST_DEFAULT_PAGE_SIZE = 10;
/** A page size larger than this is a hand-edited URL, not a choice. */
const MAX_PAGE_SIZE = 100;

/** Anything that can answer `get(name)` - URLSearchParams and Next's read-only twin. */
export type ParamReader = { get(name: string): string | null };

/**
 * The whole list view. `sortBy` is undefined until a column header is clicked:
 * the server's own ordering (overdue NEW first, then freshest) is the default
 * and is deliberately not something the URL has to describe.
 */
export type LeadListView = {
  /** The raw search box text. Only ≥2 characters reach the API (D9). */
  search: string;
  states: string[];
  owners: string[];
  range: DateRange | undefined;
  /** 1-indexed, matching the DataTable's Pagination. */
  page: number;
  pageSize: number;
  sortBy: LeadSortColumn | undefined;
  sortDir: LeadSortDir | undefined;
};

/** A fresh, unfiltered view. A function so the arrays are never shared. */
export function defaultLeadListView(): LeadListView {
  return {
    search: '',
    states: [],
    owners: [],
    range: undefined,
    page: 1,
    pageSize: LEAD_LIST_DEFAULT_PAGE_SIZE,
    sortBy: undefined,
    sortDir: undefined,
  };
}

const LEAD_STATE_VALUES = new Set<string>(LEAD_STATES);

function splitList(raw: string | null): string[] {
  if (raw === null) return [];
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}

function intInRange(raw: string | null, fallback: number, max: number): number {
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) return fallback;
  return value;
}

/**
 * Read a view out of the URL. Junk is dropped rather than forwarded: an unknown
 * status would reach the API as a filter, an out-of-range page would ask for
 * rows that do not exist, and a malformed date would throw during the first
 * render (see rangeFromParams).
 */
export function parseLeadListView(params: ParamReader): LeadListView {
  const sortBy = LEAD_SORT_COLUMNS.find((column) => column === params.get('sortBy'));
  const dirRaw = params.get('sortDir');
  // A direction without a column sorts nothing; a column without a direction is
  // ascending, which is what a hand-written link most likely meant.
  const sortDir: LeadSortDir | undefined =
    sortBy === undefined ? undefined : dirRaw === 'desc' ? 'desc' : 'asc';

  return {
    search: params.get('q') ?? '',
    states: splitList(params.get('state')).filter((state) => LEAD_STATE_VALUES.has(state)),
    owners: splitList(params.get('ownerId')),
    range: rangeFromParams(params.get('from'), params.get('to')),
    page: intInRange(params.get('page'), 1, 100_000),
    pageSize: intInRange(params.get('size'), LEAD_LIST_DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    sortBy,
    sortDir,
  };
}

/**
 * The query string for a view: '' when the list is untouched, otherwise
 * '?q=…&state=…'. Defaults are omitted so a plain queue has a plain URL and the
 * page can tell "no filter" from "filter that happens to match everything".
 */
export function leadListViewQuery(view: LeadListView): string {
  const usp = new URLSearchParams();
  // ≥2 characters is the search contract; a shorter draft is not a filter, so it
  // is not worth persisting (the API would ignore it).
  if (view.search.length >= 2) usp.set('q', view.search);
  if (view.states.length > 0) usp.set('state', view.states.join(','));
  if (view.owners.length > 0) usp.set('ownerId', view.owners.join(','));
  // Plain LOCAL days, never instants - see lib/lead-date-range.ts.
  const days = rangeToParams(view.range);
  if (days !== null) {
    usp.set('from', days.from);
    usp.set('to', days.to);
  }
  if (view.page > 1) usp.set('page', String(view.page));
  if (view.pageSize !== LEAD_LIST_DEFAULT_PAGE_SIZE) usp.set('size', String(view.pageSize));
  if (view.sortBy !== undefined) {
    usp.set('sortBy', view.sortBy);
    if (view.sortDir !== undefined) usp.set('sortDir', view.sortDir);
  }
  const query = usp.toString();
  return query.length === 0 ? '' : `?${query}`;
}

/**
 * Attach an existing query string to a path. Accepts the string with or
 * without its leading '?', which is the difference between what
 * `leadListViewQuery` returns and what `useSearchParams().toString()` returns -
 * the one mismatch that has no business becoming a `??` at every call site.
 */
export function withQuery(baseHref: string, query: string): string {
  const trimmed = query.startsWith('?') ? query.slice(1) : query;
  return trimmed.length === 0 ? baseHref : `${baseHref}?${trimmed}`;
}
