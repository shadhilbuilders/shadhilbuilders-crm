// Every date the app prints is day-first, and it is IST (owner rule, 2026-12-14).
//
// The library's `dateIntl` singleton is en-US: MM/dd/yyyy. This app builds its
// own instance in '@/lib/format' (dd/MM/yyyy, Asia/Kolkata), so one import from
// the wrong place silently prints 12/14 to a rep who reads 14/12 - and worse,
// 12/14 and 12/01 are ambiguous rather than merely reordered.
//
// protects= the shared formatter is day-first AND pinned to IST, so a server
//   component in a UTC container cannot print yesterday's date;
// fails_when= any module imports dateIntl/DateIntl straight from the library
//   again, or the shared config drifts to a month-first pattern;
// no_claim= that third-party calendar widgets (which take an explicit pattern
//   per call, e.g. 'd MMM yyyy') are covered by the scan - those are checked by
//   their own renders, not here.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { dateIntl } from './format';

const SRC = join(process.cwd(), 'src');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...sourceFiles(full));
      continue;
    }
    if (!entry.endsWith('.ts') && !entry.endsWith('.tsx')) continue;
    if (entry.includes('.test.') || entry.includes('.spec.')) continue;
    out.push(full);
  }
  return out;
}

/** Strip line comments so prose ABOUT the bad import is not flagged. */
function codeOnly(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      const comment = line.indexOf('//');
      return comment === -1 ? line : line.slice(0, comment);
    })
    .join('\n');
}

describe('date formatting', () => {
  it('prints a date day-first', () => {
    // 05:00 UTC is 10:30 IST on the same day, so this isolates the ORDER.
    expect(dateIntl.formatDate('2026-12-14T05:00:00.000Z')).toBe('14/12/2026');
    expect(dateIntl.formatDateTime('2026-12-14T05:00:00.000Z')).toBe('14/12/2026 10:30 AM');
  });

  it('reads a late-evening timestamp as the next IST day, not the previous one', () => {
    // 18:40 UTC on the 13th is 00:10 IST on the 14th. A UTC container that
    // formats in its own zone prints 13/12 and the office reads the wrong day -
    // this is the failure the pinned timeZone prevents.
    expect(dateIntl.formatDate('2026-12-13T18:40:00.000Z')).toBe('14/12/2026');
  });

  it('has no direct library dateIntl import left in the app', { timeout: 30_000 }, () => {
    // Same shape as no-mime-relabel.test.ts: a source-shape guard, because the
    // wrong import compiles, renders, and only shows up as a swapped day.
    // './format' is the one place allowed to touch the library class: it is the
    // configured instance every caller is supposed to use.
    const offenders = sourceFiles(SRC)
      .filter((file) => !file.endsWith(join('lib', 'format.ts')))
      .filter((file) =>
        /import\s*\{[^}]*\b(DateIntl|dateIntl)\b[^}]*\}\s*from\s*'@paalstack\/react-ui\/lib'/.test(
          codeOnly(readFileSync(file, 'utf8')),
        ),
      );
    expect(offenders).toEqual([]);
  });
});
