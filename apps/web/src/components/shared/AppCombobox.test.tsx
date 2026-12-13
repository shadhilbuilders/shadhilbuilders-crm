// AppCombobox - the guard has to reach the input Chrome actually reads.
//
// The unit under test is the DOM, not the props: a wrapper that merges the right
// object but hands it to the wrong element (the library has a different input for
// the multi-select combobox) would pass a props assertion and still show the
// browser's saved-address list.
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Combobox } from '@/components/shared/AppCombobox';

const options = [
  { value: 'u-1', label: 'Demo Admin' },
  { value: 'u-2', label: 'Demo Telecaller' },
];

describe('AppCombobox', () => {
  it('marks the single-value input as nothing the browser should complete', () => {
    const html = renderToStaticMarkup(
      <Combobox options={options} placeholder="Search staff by name..." value={null} />,
    );

    expect(html).toMatch(/autocomplete="off"/i);
    expect(html).toContain('data-form-type="other"');
    expect(html).toContain('spellCheck="false"');
    expect(html).toContain('data-lpignore="true"');
  });

  it('marks the multi-select chips input too - that is the one with the caret', () => {
    const html = renderToStaticMarkup(
      <Combobox multiple options={options} placeholder="Filter by status" value={[]} />,
    );

    expect(html).toMatch(/autocomplete="off"/i);
    expect(html).toContain('data-form-type="other"');
  });

  it('lets a caller override the guard when a field is a real address field', () => {
    const html = renderToStaticMarkup(
      <Combobox
        options={options}
        placeholder="Type a customer email"
        value={null}
        inputProps={{ autoComplete: 'email' }}
      />,
    );

    // The caller wins: no half of our guard survives on top of their choice.
    expect(html).toMatch(/autocomplete="email"/i);
  });
});
