// The Lead Inbox view <-> URL contract.
//
// The bug these pin (2026-12-18): the status filter, the page, the page size and
// the sort lived in `useState` only, so opening a lead and returning to the
// queue reset them. Every fact the list needs to look the same again must
// survive a round trip through the address bar, and junk read back out of it
// must never reach the API.
import { describe, expect, it } from 'vitest';

import {
  defaultLeadListView,
  leadListViewQuery,
  parseLeadListView,
  withQuery,
  type LeadListView,
} from './lead-list-params';

const read = (query: string) => parseLeadListView(new URLSearchParams(query));

// A view with every field set to something that is NOT the default.
const FULL: LeadListView = {
  search: 'priya',
  states: ['NEW', 'CONTACTED'],
  owners: ['cmu-1', 'cmu-2'],
  range: { from: new Date(2026, 11, 1), to: new Date(2026, 11, 7) },
  page: 3,
  pageSize: 25,
  sortBy: 'updatedAt',
  sortDir: 'desc',
};

describe('parseLeadListView', () => {
  it('returns the default view for an empty URL', () => {
    expect(read('')).toEqual(defaultLeadListView());
  });

  it('round-trips every filter, the page and the sort', () => {
    expect(read(leadListViewQuery(FULL))).toEqual(FULL);
  });

  it('keeps a multi-value status filter in the order it was written', () => {
    expect(read('state=CONTACTED,NEW').states).toEqual(['CONTACTED', 'NEW']);
  });

  it('drops a status the enum does not define instead of forwarding it', () => {
    // An unknown value would reach the API as a filter and 400 the whole list.
    expect(read('state=NEW,BANANA').states).toEqual(['NEW']);
  });

  it('drops a malformed or out-of-range page instead of asking for nothing', () => {
    expect(read('page=0').page).toBe(1);
    expect(read('page=-2').page).toBe(1);
    expect(read('page=abc').page).toBe(1);
    expect(read('page=2.5').page).toBe(1);
    expect(read('page=2').page).toBe(2);
  });

  it('caps the page size and falls back on nonsense', () => {
    expect(read('size=1000').pageSize).toBe(10);
    expect(read('size=0').pageSize).toBe(10);
    expect(read('size=50').pageSize).toBe(50);
  });

  it('ignores a sort direction with no column, and defaults the direction', () => {
    // A direction alone sorts nothing: the server's own ordering is the default.
    expect(read('sortDir=desc').sortBy).toBeUndefined();
    expect(read('sortDir=desc').sortDir).toBeUndefined();
    expect(read('sortBy=name').sortDir).toBe('asc');
    // A column the API does not whitelist is not a sort.
    expect(read('sortBy=phone').sortBy).toBeUndefined();
  });

  it('keeps a half-finished date range as its single day', () => {
    const view = read('from=2026-12-01');
    expect(view.range?.from).toEqual(new Date(2026, 11, 1));
    expect(view.range?.to).toEqual(new Date(2026, 11, 1));
  });
});

describe('leadListViewQuery', () => {
  it('writes nothing for an untouched list', () => {
    expect(leadListViewQuery(defaultLeadListView())).toBe('');
  });

  it('keeps a one-character search out of the URL', () => {
    // Below 2 characters nothing reaches the API, so there is nothing to restore.
    expect(leadListViewQuery({ ...defaultLeadListView(), search: 'p' })).toBe('');
    expect(leadListViewQuery({ ...defaultLeadListView(), search: 'pr' })).toBe('?q=pr');
  });

  it('omits the defaults but keeps what differs', () => {
    const query = leadListViewQuery({ ...defaultLeadListView(), page: 2 });
    expect(query).toBe('?page=2');
    // pageSize 10 / page 1 / no sort are the defaults and stay out of the URL.
    expect(query).not.toContain('size=');
    expect(query).not.toContain('sortBy=');
  });
});

describe('withQuery', () => {
  it('attaches a query with or without its question mark', () => {
    expect(withQuery('/leads', 'q=demo')).toBe('/leads?q=demo');
    expect(withQuery('/leads', '?q=demo')).toBe('/leads?q=demo');
    expect(withQuery('/leads', '')).toBe('/leads');
  });

  it('survives the exact round trip the lead page does', () => {
    // page.tsx hands the query to the lead page, which hands it back to /leads.
    const listQuery = leadListViewQuery(FULL);
    const back = withQuery('/o/projects/p/leads', listQuery.slice(1));
    expect(read(back.split('?')[1] ?? '')).toEqual(FULL);
  });
});
