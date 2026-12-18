// T-D3 - Lead Detail (state matrix).
//
// Pins the three render branches in apps/web/src/app/(app)/[projectId]/leads/[id]/page.tsx:
//
//   1. isLoading === true           → <Skeleton variant="card" /> + variant="list"
//   2. data is set                  → detail layout (LeadInfoCard + LeadActionPanel +
//                                       LeadVisitPanel + LeadTimeline + <LeadChatPane />)
//   3. data is undefined + error   → <ModulePending error={...} />
//
// The page has no separate empty state - a missing lead falls to the
// error branch (the route param ?id may not resolve, the BFF may 404,
// or the leads module is not yet wired up). ModulePending is the
// universal "couldn't load this" surface.
//
// Uses renderToStaticMarkup per the standing rule (apps/web has no
// @testing-library/react). The hook layer is mocked via vi.mock so the
// page renders with deterministic data.
//
// The detail page composes several child components (LeadActionPanel,
// LeadVisitPanel, LeadTimeline, LeadChatPane). Each of those pulls
// its own react-query hooks; mocking only `useLead`/`useLeadActivities`
// leaves the children crashing on `useQueryClient()`. We mock the
// child components as a render-only stub so the page-level state
// branches are the unit under test. (The children have their own
// dedicated tests.)
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

// next/navigation: useParams is a client hook. Render the page
// directly - the page reads `params?.id` from useParams; we use
// a string fallback that the page already handles.
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'lead-1', projectId: 'proj-1' }),
  // The delete action navigates back to the queue after a successful delete.
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  // 2026-12-18: the page reads the inbox's query so the "Leads" crumb returns
  // to the queue it was opened from. No query here = an unfiltered queue.
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/hooks/queries/crm', () => ({
  useLead: vi.fn(),
  useLeadActivities: vi.fn(),
  // T-LEAD-FACTS (2026-11-05): the page now renders LeadFactsPanel, which reads
  // the ledger. The panel itself is not under test here; it just needs a hook
  // that resolves so this suite keeps asserting the page's own state matrix.
  useLeadFacts: vi.fn(() => ({ data: undefined, isPending: false })),
  useDecideLeadFact: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  // 2026-11-23: deletion is available from this page for admins/owners.
  useDeleteLead: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  // T-NOTES (2026-11-27): the page now mounts LeadEditDialog (Edit beside
  // Delete), which calls useUpdateLead. The dialog is not under test here.
  useUpdateLead: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  // 2026-11-23: the page now renders LeadMarketingConsent, which owns the
  // consent ledger write. Not under test here; it needs a hook that resolves so
  // this suite keeps asserting the page's own state matrix.
  useRecordLeadConsent: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
}));

// Telephony (2026-12-11): the page now renders CallHistory, which reads calls
// through its own hook. Same reasoning as the facts panel above: the calls list
// has its own suite, so this one only needs a hook that resolves.
vi.mock('@/hooks/queries/telephony', () => ({
  useLeadCalls: vi.fn(() => ({ data: [], isLoading: false })),
  // The dial button mounts with the page, so the mock has to carry it. Its own
  // behaviour is covered by the hook test, not here.
  useStartCall: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  // T-SEAT-LOCK (2026-12-12): the button reads whether the shared line is taken.
  // Free by default here; the busy branch has its own suite.
  useTelephonySeat: vi.fn(() => ({ data: undefined, isLoading: false })),
  callRefusalMessage: (_code: string | null, fallback: string) => fallback,
}));

// Softphone (2026-12-12): the dial button now also tells the dock which lead is
// ringing. The dock has its own suite; here it only needs a callable stub, and
// mocking it keeps this test from needing the provider in the tree.
vi.mock('@/components/telephony/softphone-provider', () => ({
  useSoftphone: () => ({ showOutgoing: vi.fn(), connected: true }),
}));

// 2026-12-13: the page now renders the internal-note composer, which owns a
// useSendMessage mutation. Mocked for the same reason as the action panel: this
// suite renders outside a QueryClientProvider.
vi.mock('@/components/leads/AddNote', () => ({
  AddNote: () => <div data-qa="lead-add-note" />,
}));

vi.mock('@/components/shared/LeadActionPanel', () => ({
  LeadActionPanel: () => null,
  EditLeadForm: () => null,
}));
vi.mock('@/components/shared/LeadVisitPanel', () => ({
  LeadVisitPanel: () => null,
}));
vi.mock('@/components/shared/LeadChatPane', () => ({
  LeadChatPane: () => null,
}));
vi.mock('@/components/shared/LeadStatusBadge', () => ({
  LeadStatusBadge: () => null,
}));
vi.mock('@/components/shared/PhoneNumber', () => ({
  PhoneNumber: () => null,
}));

// Records the props the page gives the dialog: the page is the only place that
// knows which fields a save must carry, and a field it forgets to pass is a
// field the dialog posts back empty (the email-wipe bug, T-NOTES).
const editDialogProps: Array<Record<string, unknown>> = [];
vi.mock('@/components/leads/LeadEditDialog', () => ({
  LeadEditDialog: (props: Record<string, unknown>) => {
    editDialogProps.push(props);
    return null;
  },
}));

vi.mock('@/lib/session', () => ({
  useSessionUser: vi.fn(() => ({
    user: { id: 'u-1', role: 'ADMIN', email: 'a@x', teamId: null },
    isPending: false,
  })),
  // Mirrors the real gate: ADMIN and OWNER only.
  canDeleteLeads: (role?: string) => role === 'ADMIN' || role === 'OWNER',
}));

import LeadDetailPage from './page';
import { useLead, useLeadActivities } from '@/hooks/queries/crm';
import { useTelephonySeat } from '@/hooks/queries/telephony';
import { useSessionUser } from '@/lib/session';

const mockedUseLead = vi.mocked(useLead);
const mockedUseLeadActivities = vi.mocked(useLeadActivities);
const mockedUseTelephonySeat = vi.mocked(useTelephonySeat);
const mockedUseSessionUser = vi.mocked(useSessionUser);

const FULL_LEAD = {
  id: 'lead-1',
  name: 'Priya Sharma',
  phone: '+919876543210',
  email: 'priya@example.com',
  notes: null,
  budget: null,
  source: 'WEBSITE',
  status: 'NEW',
  ownerId: 'u-2',
  ownerName: 'Asha T.',
  ownerType: 'TELECALLER',
  coOwnerId: null,
  coOwnerName: null,
  teamId: 'team-1',
  projectId: null,
  createdAt: '2026-09-04T10:00:00Z',
  updatedAt: '2026-09-04T10:00:00Z',
};

afterEach(() => {
  vi.clearAllMocks();
});

describe('LeadDetailPage - T-D3 state matrix', () => {
  it('loading: useLead isLoading renders <Skeleton> and not the detail layout', () => {
    mockedUseLead.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never);
    mockedUseLeadActivities.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadDetailPage />);
    // Skeleton is rendered.
    expect(html).toContain('data-slot="skeleton"');
    // ModulePending ("failed to load") surface is NOT rendered.
    expect(html).not.toContain('failed to load');
  });

  it('data: useLead resolves with data renders the detail layout with the name + phone', () => {
    mockedUseLead.mockReturnValue({
      data: FULL_LEAD,
      isLoading: false,
      error: null,
    } as never);
    mockedUseLeadActivities.mockReturnValue({
      data: { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] },
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadDetailPage />);
    // The lead name appears in the breadcrumb.
    expect(html).toContain('Priya Sharma');
    // The info card renders the source + owner labels.
    expect(html).toContain('Website');
    expect(html).toContain('Asha T.');
    // No Skeleton on the data branch.
    expect(html).not.toContain('data-slot="skeleton"');
    // No ModulePending ("failed to load") surface.
    expect(html).not.toContain('failed to load');
  });

  it('error: useLead error and no data renders <ModulePending>', () => {
    const apiError = new Error('API 404: Lead not found');
    mockedUseLead.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: apiError,
    } as never);
    mockedUseLeadActivities.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: null,
    } as never);

    const html = renderToStaticMarkup(<LeadDetailPage />);
    // ModulePending surfaces the error message.
    expect(html).toContain('failed to load');
    expect(html).toContain('API 404');
    // No Skeleton.
    expect(html).not.toContain('data-slot="skeleton"');
  });
});

// ── Delete from the detail page (2026-11-23) ──────────────────────────
// You decide a lead is junk while reading it, so the action belongs here and not
// only in the list. Same role gate as the list: ADMIN/OWNER only, and the server
// refuses everyone else regardless of what the UI renders.
describe('LeadDetailPage - delete action', () => {
  const renderWithRole = (role: string, lead: Record<string, unknown> = FULL_LEAD) => {
    mockedUseLead.mockReturnValue({ data: lead, isLoading: false, error: null } as never);
    // Infinite query shape (pages), not a flat array.
    mockedUseLeadActivities.mockReturnValue({
      data: { pages: [{ items: [], nextCursor: null }] },
      isLoading: false,
      error: null,
      hasNextPage: false,
      isFetchingNextPage: false,
    } as never);
    mockedUseSessionUser.mockReturnValue({
      user: { id: 'u-1', role, email: 'a@x', teamId: null },
      isPending: false,
      error: null,
      refetchSession: async () => undefined,
    } as never);
    return renderToStaticMarkup(<LeadDetailPage />);
  };

  afterEach(() => {
    // Back to the default ADMIN session for the state-matrix tests above.
    mockedUseSessionUser.mockReturnValue({
      user: { id: 'u-1', role: 'ADMIN', email: 'a@x', teamId: null },
      isPending: false,
    } as never);
  });

  it('shows the delete action to an ADMIN', () => {
    expect(renderWithRole('ADMIN')).toContain('data-qa="lead-delete-button"');
  });

  it('shows it to an OWNER', () => {
    expect(renderWithRole('OWNER')).toContain('data-qa="lead-delete-button"');
  });

  it('hides it from a SALES_EXEC and a MANAGER', () => {
    expect(renderWithRole('SALES_EXEC')).not.toContain('data-qa="lead-delete-button"');
    expect(renderWithRole('MANAGER')).not.toContain('data-qa="lead-delete-button"');
  });

  // T-NOTES (2026-11-27): Edit sits beside Delete, and unlike Delete it is not
  // role-gated - any staff member who can read the lead writes the note, and the
  // server's own lane check decides whether the edit is allowed.
  it('offers Edit to every role, next to Delete', () => {
    for (const role of ['ADMIN', 'OWNER', 'MANAGER', 'SALES_EXEC', 'TELECALLER']) {
      const html = renderWithRole(role);
      expect(html).toContain('data-qa="lead-edit-button"');
    }
  });

  it('hands the dialog the budget, so saving a note cannot clear the band', () => {
    editDialogProps.length = 0;
    renderWithRole('ADMIN', { ...FULL_LEAD, budget: 'FROM_2CR_TO_5CR' });
    const lead = editDialogProps.at(-1)?.lead as Record<string, unknown> | null;
    expect(lead?.budget).toBe('FROM_2CR_TO_5CR');
  });

  it('renders the budget band in words, not as the enum', () => {
    const html = renderWithRole('ADMIN', { ...FULL_LEAD, budget: 'FROM_2CR_TO_5CR' });
    expect(html).toContain('\u20b92 crore - \u20b95 crore');
    expect(html).not.toContain('FROM_2CR_TO_5CR');
  });

  it('renders the note when the lead has one', () => {
    const html = renderWithRole('ADMIN', {
      ...FULL_LEAD,
      notes: 'Budget: 2 Cr - 5 Cr. Prefers Chennai.',
    });
    expect(html).toContain('data-qa="lead-notes"');
    expect(html).toContain('Budget: 2 Cr - 5 Cr. Prefers Chennai.');
  });
});

// ── One call at a time (T-SEAT-LOCK, 2026-12-12) ───────────────────────────
//
// Value: protects=the telecaller from pressing Call and learning about a
// colleague's live call only from a 409; fails_when=the button stays enabled
// while the line is taken, the reason never appears, or a caller's own call is
// reported as somebody else's.
describe('LeadDetailPage - the shared line', () => {
  const seatState = (over: Record<string, unknown>) =>
    ({
      data: {
        busy: true,
        callId: 'call-9',
        userId: 'u-2',
        userName: 'Priya',
        leadId: 'lead-1',
        leadName: 'Ravi Kumar',
        direction: 'OUTBOUND',
        since: '2026-12-12T20:00:00.000Z',
        ...over,
      },
    }) as unknown;

  const renderWithSeat = (seat: unknown) => {
    mockedUseLead.mockReturnValue({ data: FULL_LEAD, isLoading: false, error: null } as never);
    mockedUseLeadActivities.mockReturnValue({
      data: { pages: [{ items: [], nextCursor: null }], pageParams: [undefined] },
      isLoading: false,
      error: null,
    } as never);
    mockedUseTelephonySeat.mockReturnValue(seat as never);
    return renderToStaticMarkup(<LeadDetailPage />);
  };

  const callButton = (html: string): string => {
    const match = html.match(/<button[^>]*data-qa="lead-call-button"[^>]*>/);
    return match?.[0] ?? '';
  };

  it('disables Call and names who is speaking while a colleague holds the line', () => {
    const html = renderWithSeat(seatState({}));
    // `\sdisabled(=|\s|>)` and not the bare word: the button's class list carries
    // Tailwind `disabled:` variants, which are not the disabled attribute.
    expect(callButton(html)).toMatch(/\sdisabled(=|\s|>)/);
    expect(html).toContain('Priya is speaking to Ravi Kumar');
    expect(html).toContain('data-qa="lead-call-seat-message"');
  });

  it('leaves Call alone when the line is free', () => {
    const html = renderWithSeat({
      data: {
        busy: false,
        callId: null,
        userId: null,
        userName: null,
        leadId: null,
        leadName: null,
        direction: null,
        since: null,
      },
    } as unknown);
    expect(callButton(html)).not.toMatch(/\sdisabled(=|\s|>)/);
    expect(html).not.toContain('data-qa="lead-call-seat-message"');
  });

  it('says On a call for the caller own live call, without a wait message', () => {
    // The signed-in test user is u-1; the live call must therefore be theirs.
    const html = renderWithSeat(seatState({ userId: 'u-1', userName: 'Me' }));
    expect(html).toContain('On a call');
    expect(html).not.toContain('is speaking to');
  });
});
