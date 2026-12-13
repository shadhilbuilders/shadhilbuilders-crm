// LeadReassignDialog - form body render tests.
//
// The Dialog shell is a Base UI portal (empty under renderToStaticMarkup),
// so per the repo rule the test targets the named export LeadReassignFormBody.
// Covers: visible labels + data-qa markers, no inline submit (footer owns it),
// and that the reason field is present (zod-required).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { ASSIGN_REASON_SUGGESTIONS } from '@/components/shared/ReasonSuggestions';

vi.mock('@/apis/client', () => ({
  api: vi.fn(),
  qs: (p: Record<string, unknown>) => `?${new URLSearchParams(String(p)).toString()}`,
}));

// useUsers fetches the default-10 assignee list; mock it (no QueryClient
// provider under renderToStaticMarkup).
vi.mock('@/hooks/queries/users', () => ({
  useUsers: vi.fn(() => ({ data: { rows: [] } })),
}));

// T-TEAM-LEADS-CLOSED (2026-12-04): the picker now hides people on a team that
// was switched off, so the form body reads the team list. Same no-provider rule.
vi.mock('@/hooks/queries/teams', () => ({
  useTeams: vi.fn(() => ({ data: [] })),
}));

import { LeadReassignFormBody, isAssignableAssignee } from './LeadReassignDialog';

const lead = { id: 'lead-1', name: 'Priya Sharma' };

describe('LeadReassignFormBody', () => {
  const noopSubmit = () => undefined;

  it('renders the assignee combobox (label + description) and the reason field', () => {
    const html = renderToStaticMarkup(
      <LeadReassignFormBody currentOwnerId="owner-1" projectId={null} onSubmit={noopSubmit} />,
    );
    expect(html).toContain('Assign to');
    expect(html).toContain('Telecallers, sales executives or managers');
    expect(html).toContain('Reason');
    expect(html).toContain('data-qa="lead-reassign-reason"');
  });

  it('offers three reasons inline and the rest behind More', () => {
    const html = renderToStaticMarkup(
      <LeadReassignFormBody currentOwnerId="owner-1" projectId={null} onSubmit={noopSubmit} />,
    );
    const inline = (html.match(/data-qa="reassign-reason-suggestion"/g) ?? []).length;
    expect(inline).toBe(3);
    expect(html).toContain('data-qa="reassign-reason-more"');
    // The count is the size of the hidden tail, not of the whole list.
    expect(html).toContain(`More (${ASSIGN_REASON_SUGGESTIONS.length - 3})`);
  });

  it('keeps the browser autofill list off the assignee search', () => {
    const html = renderToStaticMarkup(
      <LeadReassignFormBody currentOwnerId="owner-1" projectId={null} onSubmit={noopSubmit} />,
    );
    // Chrome stops honouring autocomplete="off" once it thinks a field is an
    // address field, and it decides that from the placeholder: "name or email"
    // is what put the owner's saved Gmail over the results.
    expect(html).toMatch(/autocomplete="off"/i);
    expect(html).toContain('data-form-type="other"');
    expect(html).not.toMatch(/placeholder="[^"]*email/i);
    // The guard must not cost us the label: Base UI takes the input's id from
    // `name`, so pinning a name there replaces the id and orphans the label.
    expect(html).toContain('for="assignee"');
    expect(html).not.toContain('name="staff-search"');
  });

  it('shows the reason as required', () => {
    const html = renderToStaticMarkup(
      <LeadReassignFormBody currentOwnerId="owner-1" projectId={null} onSubmit={noopSubmit} />,
    );
    expect(html).toContain('*');
  });

  it('hides the Form action section - Assign lives in the Dialog footer', () => {
    const html = renderToStaticMarkup(
      <LeadReassignFormBody currentOwnerId="owner-1" projectId={null} onSubmit={noopSubmit} />,
    );
    expect(html).not.toContain('data-qa="form-submit-button"');
    expect(html).not.toContain('data-qa="form-reset-button"');
    expect(html).not.toContain('data-qa="lead-reassign-confirm"');
  });

  it('uses the lead name only in the dialog shell (not the form body)', () => {
    const html = renderToStaticMarkup(
      <LeadReassignFormBody currentOwnerId="owner-1" projectId={null} onSubmit={noopSubmit} />,
    );
    expect(html).not.toContain(lead.name);
  });

  it('treats a person on a switched-off team as NOT assignable', () => {
    // T-TEAM-LEADS-CLOSED (2026-12-04): the server refuses a reassign into a
    // closed team, so the picker must not offer those people. Offering a target
    // the API rejects is the exact backend/UI drift this test guards against.
    // The picker is a Base UI combobox: its options live in a popup that is not
    // rendered in static markup, so the RULE is asserted directly. The rule is
    // one exported predicate used by both the default list and the remote
    // search, which is what keeps those two from drifting apart.
    const closed = new Set(['t-closed']);
    const opts = { currentOwnerId: 'owner-1', status: 'VISIT_SCHEDULED', closedTeamIds: closed };

    expect(isAssignableAssignee({ id: 'u-open', role: 'TELECALLER', teamId: 't-open' }, opts)).toBe(
      true,
    );
    expect(
      isAssignableAssignee({ id: 'u-closed', role: 'TELECALLER', teamId: 't-closed' }, opts),
    ).toBe(false);
    // The current owner is never a target, and a role that cannot own the state
    // is not one either - both conditions predate the team switch and must stay.
    expect(
      isAssignableAssignee({ id: 'owner-1', role: 'TELECALLER', teamId: 't-open' }, opts),
    ).toBe(false);
    expect(isAssignableAssignee({ id: 'u-x', role: 'SALES_EXEC', teamId: 't-open' }, opts)).toBe(
      false,
    );
    // No team on the row: unknown, so the server stays the authority.
    expect(isAssignableAssignee({ id: 'u-y', role: 'TELECALLER' }, opts)).toBe(true);
  });
});
