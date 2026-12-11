// @vitest-environment node
// lib/lead-csv.ts - pure import/export result shaping (2026-12-11).
import { describe, expect, it } from 'vitest';

import {
  filenameFromContentDisposition,
  formatImportErrors,
  importResultHeadline,
  IMPORT_ERROR_PREVIEW_LIMIT,
} from './lead-csv';

describe('importResultHeadline', () => {
  it('reports created and skipped counts, singular for one lead', () => {
    expect(importResultHeadline({ created: 1, skipped: 0, errors: [] })).toBe(
      '1 lead created · 0 skipped',
    );
    expect(importResultHeadline({ created: 12, skipped: 3, errors: [] })).toBe(
      '12 leads created · 3 skipped',
    );
  });

  it('names the error count and pluralizes it', () => {
    expect(
      importResultHeadline({
        created: 2,
        skipped: 1,
        errors: [{ line: 4, message: 'phone is required' }],
      }),
    ).toBe('2 leads created · 1 skipped · 1 row needs attention');

    expect(
      importResultHeadline({
        created: 0,
        skipped: 0,
        errors: [
          { line: 2, message: 'phone is required' },
          { line: 5, message: 'unknown source' },
        ],
      }),
    ).toBe('0 leads created · 0 skipped · 2 rows need attention');
  });
});

describe('formatImportErrors', () => {
  const errors = [
    { line: 2, message: 'phone is required' },
    { line: 5, message: 'unknown source' },
    { line: 9, message: 'name is required' },
  ];

  it('prefixes each message with its 1-based line', () => {
    expect(formatImportErrors(errors)).toEqual({
      lines: ['Line 2: phone is required', 'Line 5: unknown source', 'Line 9: name is required'],
      hiddenCount: 0,
    });
  });

  it('caps the list and counts the remainder', () => {
    expect(formatImportErrors(errors, 2)).toEqual({
      lines: ['Line 2: phone is required', 'Line 5: unknown source'],
      hiddenCount: 1,
    });
  });

  it('lists nothing for a clean file', () => {
    expect(formatImportErrors([])).toEqual({ lines: [], hiddenCount: 0 });
  });

  it('defaults the preview to the exported limit', () => {
    const many = Array.from({ length: IMPORT_ERROR_PREVIEW_LIMIT + 4 }, (_unused, index) => ({
      line: index + 2,
      message: 'bad row',
    }));
    const summary = formatImportErrors(many);
    expect(summary.lines).toHaveLength(IMPORT_ERROR_PREVIEW_LIMIT);
    expect(summary.hiddenCount).toBe(4);
  });
});

describe('filenameFromContentDisposition', () => {
  it('reads a quoted filename', () => {
    expect(filenameFromContentDisposition('attachment; filename="leads.csv"')).toBe('leads.csv');
  });

  it('reads an unquoted filename', () => {
    expect(filenameFromContentDisposition('attachment; filename=leads-2026.csv')).toBe(
      'leads-2026.csv',
    );
  });

  it('reads the RFC 5987 form', () => {
    expect(filenameFromContentDisposition("attachment; filename*=UTF-8''leads.csv")).toBe(
      'leads.csv',
    );
  });

  it('falls back when the header is missing or empty', () => {
    expect(filenameFromContentDisposition(null)).toBe('leads.csv');
    expect(filenameFromContentDisposition('attachment')).toBe('leads.csv');
    expect(filenameFromContentDisposition(null, 'export.csv')).toBe('export.csv');
  });
});
