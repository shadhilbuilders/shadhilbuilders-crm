// T-LEAD-NOTE-COLOR (2026-12-10): the three colour buttons beside the notes.
//
// What is worth pinning here is not the Tailwind classes - it is the two
// behaviours a refactor would quietly break:
//   1. a click sends ONLY noteColor, so saving a flag can never overwrite the
//      note text the rep typed
//   2. clicking the flag that is already set clears it to NONE, which is the
//      only way back after a misclick
//
// Mounted with createRoot + act (no @testing-library/react in this app), same
// shape as src/lib/use-nav-sync.test.tsx.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
}));

vi.mock('@/hooks/queries/crm', () => ({
  useUpdateLead: () => ({ mutate: state.mutate, isPending: state.isPending }),
}));

vi.mock('@paalstack/react-ui', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { LeadNotes } from './lead-notes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(props: Parameters<typeof LeadNotes>[0]): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(<LeadNotes {...props} />);
  });
  return container;
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  state.mutate = vi.fn();
  state.isPending = false;
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
});

describe('LeadNotes', () => {
  it('renders nothing when the lead has no notes', async () => {
    const el = await mount({ leadId: 'lead-1', notes: null, noteColor: 'NONE' });
    expect(el.querySelector('[data-qa="lead-notes"]')).toBeNull();
  });

  it('shows three text-less buttons, each labelled for a screen reader', async () => {
    const el = await mount({ leadId: 'lead-1', notes: 'Wants corner unit', noteColor: 'NONE' });
    const buttons = el.querySelectorAll('button');
    expect(buttons).toHaveLength(3);
    expect([...buttons].map((b) => b.getAttribute('aria-label'))).toEqual([
      'Flag notes red',
      'Flag notes yellow',
      'Flag notes green',
    ]);
    // No text inside: the owner asked for buttons without text.
    expect([...buttons].map((b) => b.textContent)).toEqual(['', '', '']);
  });

  it('sends only the colour, so a flag click cannot overwrite the note text', async () => {
    const el = await mount({ leadId: 'lead-42', notes: 'Wants corner unit', noteColor: 'NONE' });
    const red = el.querySelector('[data-qa="note-color-red"]');
    expect(red).not.toBeNull();
    await click(red!);

    expect(state.mutate).toHaveBeenCalledTimes(1);
    const [body] = state.mutate.mock.calls[0]!;
    expect(body).toEqual({ id: 'lead-42', noteColor: 'RED' });
    expect(body).not.toHaveProperty('notes');
  });

  it('clears the flag when the same colour is clicked again', async () => {
    const el = await mount({ leadId: 'lead-1', notes: 'Called twice', noteColor: 'YELLOW' });
    const yellow = el.querySelector('[data-qa="note-color-yellow"]');
    expect(yellow?.getAttribute('aria-pressed')).toBe('true');
    await click(yellow!);
    expect(state.mutate).toHaveBeenCalledWith(
      { id: 'lead-1', noteColor: 'NONE' },
      expect.anything(),
    );
  });

  it('tints the panel the flag it carries', async () => {
    const el = await mount({ leadId: 'lead-1', notes: 'Hot lead', noteColor: 'GREEN' });
    const panel = el.querySelector('[data-note-color="GREEN"]');
    expect(panel).not.toBeNull();
    expect(panel?.className).toContain('bg-emerald-50');
  });
});
