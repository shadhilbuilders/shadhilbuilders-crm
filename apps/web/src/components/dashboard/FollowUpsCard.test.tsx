// FollowUpsCard tests (owner, 2026-12-18).
//
// The card answers one question on a page full of numbers: "who have we promised to
// call back, and when". So the pins are the things that would make it lie:
//
//   - Today and All must be DIFFERENT lists (a card that renders the same rows twice
//     is the classic wiring bug and looks fine in a screenshot),
//   - an empty promise list must read as "nothing promised", not as a failed load,
//   - a capped list must say so rather than presenting a page as the queue,
//   - each row must link to ITS lead and name both people, because the whole point is
//     that the rep and the manager can both act on it.
//
// renderToStaticMarkup only, per the repo's standing rule (apps/web has no
// @testing-library/react - see TodayVisitsCard.test.tsx).
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { FollowUpsCard } from './FollowUpsCard';

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  name: `Lead ${id}`,
  phone: '9000000000',
  state: 'CALL_BACK',
  followUpAt: '2026-12-18T12:30:00.000Z',
  ownerId: 'owner-1',
  ownerName: 'Priya',
  managerName: 'Ravi',
  projectId: 'project-1',
  ...over,
});

const render = (followUps: unknown, isLoading = false) =>
  renderToStaticMarkup(
    <FollowUpsCard
      followUps={followUps as never}
      isLoading={isLoading}
      orgSlug="demo"
      projectSlug="demo-villas"
    />,
  );

/** Count occurrences of a data-qa marker in the markup. */
const countQa = (html: string, qa: string): number => html.split(`data-qa="${qa}"`).length - 1;

describe('FollowUpsCard', () => {
  it('renders today and all as two different lists', () => {
    const html = render({
      today: [row('due-today')],
      all: [row('missed', { followUpAt: '2026-12-17T09:00:00.000Z' }), row('due-today')],
      todayCount: 1,
      allCount: 2,
      allTruncated: false,
    });

    // Separate sections, and the row counts differ: the same list rendered twice
    // would read as a correct card in any screenshot.
    expect(html).toContain('data-qa="follow-ups-today"');
    expect(html).toContain('data-qa="follow-ups-all"');
    expect(countQa(html, 'follow-ups-today-row')).toBe(1);
    expect(countQa(html, 'follow-ups-all-row')).toBe(2);
  });

  it('links each row to its own lead and names owner and manager', () => {
    const html = render({
      today: [row('due-today')],
      all: [row('due-today')],
      todayCount: 1,
      allCount: 1,
      allTruncated: false,
    });

    expect(html).toContain('href="/demo/projects/demo-villas/leads/due-today"');
    // Both people, both labelled - the visits card's lesson about an unlabelled
    // trailing name reading as "the owner".
    expect(html).toMatch(/Owner:.*Priya/);
    expect(html).toMatch(/Manager:.*Ravi/);
  });

  it('says so when a lead has no manager instead of guessing', () => {
    const html = render({
      today: [],
      all: [row('no-team', { managerName: null })],
      todayCount: 0,
      allCount: 1,
      allTruncated: false,
    });

    expect(html).toContain('unassigned');
  });

  it('reads an empty promise list as nothing promised', () => {
    const html = render({ today: [], all: [], todayCount: 0, allCount: 0, allTruncated: false });

    expect(html).toContain('No call-backs promised right now');
    // Not a blank panel, which reads as a broken fetch.
    expect(html).not.toContain('Nothing outstanding.');
  });

  it('admits when the list is capped', () => {
    const html = render({
      today: [],
      all: [row('a'), row('b')],
      todayCount: 0,
      allCount: 87,
      allTruncated: true,
    });

    // The number beside the heading is the truth, and it names the page size, so a
    // reader cannot mistake two rows for the whole queue.
    expect(html).toContain('showing 2 of 87');
  });

  it('shows a skeleton while loading rather than an empty state', () => {
    const html = render(undefined, true);
    expect(html).not.toContain('No call-backs promised right now');
  });
});
