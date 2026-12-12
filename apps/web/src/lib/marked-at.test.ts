// Value: protects=a person reading the settings card never sees a machine word
// where a time should be; fails_when=a missing or unparseable stamp is rendered,
// or a real ISO timestamp is dropped.
import { describe, expect, it } from 'vitest';

import { formatMarkedAt } from './marked-at';

describe('formatMarkedAt', () => {
  it('renders a real timestamp in the app format', () => {
    const label = formatMarkedAt('2026-12-12T18:54:12.047Z');
    expect(label).not.toBeNull();
    expect(label).not.toMatch(/Invalid/i);
    // dd/MM/yyyy hh:mm a, en-IN - the one shape the rest of the app uses.
    expect(label).toMatch(/^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2} (am|pm)$/i);
  });

  it('drops a missing stamp instead of printing a placeholder', () => {
    expect(formatMarkedAt(null)).toBeNull();
    expect(formatMarkedAt(undefined)).toBeNull();
    expect(formatMarkedAt('')).toBeNull();
    expect(formatMarkedAt('   ')).toBeNull();
  });

  it('drops a value the date parser cannot read', () => {
    // The exact bug: the card asked for a renamed field and got undefined, then
    // toLocaleString answered "Invalid Date". Never in the sentence again.
    expect(formatMarkedAt('not-a-date')).toBeNull();
    expect(formatMarkedAt('undefined')).toBeNull();
  });
});
