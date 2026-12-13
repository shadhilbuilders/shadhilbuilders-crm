// ReasonSuggestions - one phrase list, three reason surfaces (2026-12-13).
//
// The behaviour worth pinning is the value rule, because a chip that appends
// blindly turns the audit trail into "On leave - load rebalanced / Territory
// change / Performance review" glued into one string:
//   - empty field        -> the phrase
//   - another suggestion -> replaced
//   - the user's own text-> appended on a new line
//
// And the two form rules: a chip never submits the form on its own, but the
// value it wrote is what the submit then sends.
import { useState } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ASSIGN_REASON_SUGGESTIONS,
  REASON_SUGGESTIONS,
  ReasonSuggestions,
  reasonWithSuggestion,
} from './ReasonSuggestions';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
  });
  return container;
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  root = null;
  container?.remove();
  container = null;
});

async function clickChip(host: HTMLElement, phrase: string): Promise<void> {
  const chip = [
    ...host.querySelectorAll<HTMLButtonElement>('[data-qa="reassign-reason-suggestion"]'),
  ].find((b) => b.textContent === phrase);
  if (chip === undefined) throw new Error(`chip not found: ${phrase}`);
  await act(async () => {
    chip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function click(host: HTMLElement, selector: string): Promise<void> {
  const el = host.querySelector<HTMLElement>(selector);
  if (el === null) throw new Error(`missing element: ${selector}`);
  await act(async () => {
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.click();
  });
}

describe('reasonWithSuggestion', () => {
  it('sets the phrase when the field is empty or only whitespace', () => {
    expect(reasonWithSuggestion('', 'Territory change')).toBe('Territory change');
    expect(reasonWithSuggestion('   ', 'Territory change')).toBe('Territory change');
  });

  it('replaces another suggested phrase instead of stacking phrases', () => {
    expect(reasonWithSuggestion('On leave - load rebalanced', 'Territory change')).toBe(
      'Territory change',
    );
  });

  it('appends on a new line when the user typed their own text', () => {
    expect(reasonWithSuggestion('Handing off to the site team', 'Territory change')).toBe(
      'Handing off to the site team\nTerritory change',
    );
    // A trailing newline the user left behind does not become a blank line.
    expect(reasonWithSuggestion('Handing off\n', 'Territory change')).toBe(
      'Handing off\nTerritory change',
    );
  });
});

describe('the assign vocabulary', () => {
  it('offers ten distinct instructions, each one shippable as an audit sentence', () => {
    expect(ASSIGN_REASON_SUGGESTIONS).toHaveLength(10);
    expect(new Set(ASSIGN_REASON_SUGGESTIONS).size).toBe(10);
    for (const phrase of ASSIGN_REASON_SUGGESTIONS) {
      // The list a manager scans in two seconds: no stubs, no trailing blanks.
      expect(phrase.length).toBeGreaterThan(20);
      expect(phrase).toBe(phrase.trim());
      expect(phrase.endsWith('.')).toBe(true);
    }
  });

  it('renders the assign list when asked for it, with the same sm chips', async () => {
    const host = await mount(
      <ReasonSuggestions value="" onChange={vi.fn()} phrases={ASSIGN_REASON_SUGGESTIONS} />,
    );
    const chips = host.querySelectorAll<HTMLButtonElement>(
      '[data-qa="reassign-reason-suggestion"]',
    );
    expect(chips).toHaveLength(10);
    expect([...chips].map((c) => c.textContent)).toEqual([...ASSIGN_REASON_SUGGESTIONS]);
    for (const chip of chips) {
      expect(chip.getAttribute('type')).toBe('button');
    }
  });
});

describe('progressive disclosure: three inline, the rest behind More', () => {
  it('shows three chips and a More button, and no popover until it is opened', async () => {
    const host = await mount(
      <ReasonSuggestions
        value=""
        onChange={vi.fn()}
        phrases={ASSIGN_REASON_SUGGESTIONS}
        visibleCount={3}
      />,
    );

    const chips = host.querySelectorAll('[data-qa="reassign-reason-suggestion"]');
    expect(chips).toHaveLength(3);
    expect([...chips].map((c) => c.textContent)).toEqual([
      ...ASSIGN_REASON_SUGGESTIONS.slice(0, 3),
    ]);

    const more = host.querySelector('[data-qa="reassign-reason-more"]');
    expect(more).not.toBeNull();
    expect(more?.textContent).toContain('More (7)');
    // Closed by default: nothing from the full list is mounted yet.
    expect(document.querySelectorAll('[data-qa="reassign-reason-more-option"]')).toHaveLength(0);
  });

  it('lists only the suggestions that are NOT already on screen', async () => {
    const host = await mount(
      <ReasonSuggestions
        value=""
        onChange={vi.fn()}
        phrases={ASSIGN_REASON_SUGGESTIONS}
        visibleCount={3}
      />,
    );

    await click(host, '[data-qa="reassign-reason-more"]');

    const inline = [...host.querySelectorAll('[data-qa="reassign-reason-suggestion"]')].map(
      (c) => c.textContent,
    );
    const options = [...document.querySelectorAll('[data-qa="reassign-reason-more-option"]')];
    const popover = options.map((o) => o.textContent);

    // The tail, in order - not a second copy of the row beside the trigger.
    expect(popover).toEqual([...ASSIGN_REASON_SUGGESTIONS.slice(3)]);
    expect(popover.some((phrase) => inline.includes(phrase))).toBe(false);
    // Together the two lists cover the vocabulary exactly once.
    expect([...inline, ...popover]).toEqual([...ASSIGN_REASON_SUGGESTIONS]);
  });

  it('writes the phrase picked from the popover and closes it', async () => {
    const onChange = vi.fn();
    const host = await mount(
      <ReasonSuggestions
        value=""
        onChange={onChange}
        phrases={ASSIGN_REASON_SUGGESTIONS}
        visibleCount={3}
      />,
    );

    await click(host, '[data-qa="reassign-reason-more"]');
    const options = [...document.querySelectorAll('[data-qa="reassign-reason-more-option"]')];
    const last = ASSIGN_REASON_SUGGESTIONS[ASSIGN_REASON_SUGGESTIONS.length - 1];
    const target = options.find((o) => o.textContent === last) as HTMLButtonElement;

    await act(async () => {
      target.click();
    });

    expect(onChange).toHaveBeenCalledWith(last);
    expect(document.querySelectorAll('[data-qa="reassign-reason-more-option"]')).toHaveLength(0);
  });

  it('stays flat when the tail behind More would be two items', async () => {
    // A five-item list keeps all five: burying two behind "More" is more clicks
    // for less. The cap is for the long lists.
    const five = ASSIGN_REASON_SUGGESTIONS.slice(0, 5);
    const host = await mount(
      <ReasonSuggestions value="" onChange={vi.fn()} phrases={five} visibleCount={3} />,
    );
    expect(host.querySelectorAll('[data-qa="reassign-reason-suggestion"]')).toHaveLength(5);
    expect(host.querySelector('[data-qa="reassign-reason-more"]')).toBeNull();
  });

  it('leaves every chip visible when no limit is given', async () => {
    const host = await mount(
      <ReasonSuggestions value="" onChange={vi.fn()} phrases={ASSIGN_REASON_SUGGESTIONS} />,
    );
    expect(host.querySelectorAll('[data-qa="reassign-reason-suggestion"]')).toHaveLength(10);
    expect(host.querySelector('[data-qa="reassign-reason-more"]')).toBeNull();
  });
});

describe('ReasonSuggestions', () => {
  it('renders all six audit phrases as non-submitting buttons', async () => {
    const host = await mount(<ReasonSuggestions value="" onChange={vi.fn()} />);
    const chips = host.querySelectorAll<HTMLButtonElement>(
      '[data-qa="reassign-reason-suggestion"]',
    );
    expect(chips).toHaveLength(6);
    expect([...chips].map((c) => c.textContent)).toEqual([...REASON_SUGGESTIONS]);
    for (const chip of chips) {
      expect(chip.getAttribute('type')).toBe('button');
      // Keyboard reachable: a native button with no tabindex="-1".
      expect(chip.tabIndex).toBe(0);
      expect(chip.getAttribute('aria-label')).toBeNull();
    }
  });

  it('writes the phrase into the field value', async () => {
    const onChange = vi.fn();
    const host = await mount(<ReasonSuggestions value="" onChange={onChange} />);
    await clickChip(host, 'Territory change');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('Territory change');
  });

  it('replaces another suggestion rather than appending it', async () => {
    const onChange = vi.fn();
    const host = await mount(
      <ReasonSuggestions value="On leave - load rebalanced" onChange={onChange} />,
    );
    await clickChip(host, 'Performance review');
    expect(onChange).toHaveBeenCalledWith('Performance review');
  });

  it('never submits the form on its own, but the submit sends what the chip wrote', async () => {
    const onSubmit = vi.fn();

    function Harness() {
      const [reason, setReason] = useState('');
      return (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit(reason);
          }}
        >
          <textarea value={reason} onChange={(e) => setReason(e.currentTarget.value)} />
          <ReasonSuggestions value={reason} onChange={setReason} />
          <button type="submit">Save</button>
        </form>
      );
    }

    const host = await mount(<Harness />);
    const form = host.querySelector('form');
    expect(form).not.toBeNull();

    await clickChip(host, 'Customer asked for a different contact');
    // A click on a chip must not have submitted anything yet.
    expect(onSubmit).not.toHaveBeenCalled();

    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith('Customer asked for a different contact');
    expect(host.querySelector('textarea')?.value).toBe('Customer asked for a different contact');
  });

  it('is hidden while the mutation is pending', async () => {
    const host = await mount(<ReasonSuggestions value="" onChange={vi.fn()} disabled />);
    expect(host.querySelector('[data-qa="reassign-reason-suggestion"]')).toBeNull();
    expect(host.querySelector('[data-qa="reassign-reason-suggestions"]')).toBeNull();
  });
});
