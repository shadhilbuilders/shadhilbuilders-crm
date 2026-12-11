// Lead CSV import/export helpers (2026-12-11).
//
// The import endpoint answers `{ created, skipped, errors }` where every entry
// in `errors` names the 1-based line of the uploaded file. The page reports
// that result in a dialog and a toast, so the shaping lives here: pure
// functions, no fetch, no React, unit-tested in lead-csv.test.ts.
//
// A long file can answer with many error lines. The dialog lists the first
// few and counts the rest rather than turning the panel into a scroll of
// repeated sentences; the count is always shown so nothing is hidden silently.
import type { LeadImportResult, LeadImportRowError } from '@shadhil/api-types';

/** Rows past this count are counted, not listed one by one. */
export const IMPORT_ERROR_PREVIEW_LIMIT = 10;

/**
 * One line for the dialog subtitle and the toast: how many leads landed, how
 * many rows were skipped, and how many need attention. The error clause is
 * omitted when the file had none, so a clean import reads as a clean import.
 */
export function importResultHeadline(result: LeadImportResult): string {
  const parts = [
    `${result.created} ${result.created === 1 ? 'lead' : 'leads'} created`,
    `${result.skipped} skipped`,
  ];
  if (result.errors.length > 0) {
    parts.push(
      `${result.errors.length} ${result.errors.length === 1 ? 'row needs' : 'rows need'} attention`,
    );
  }
  return parts.join(' · ');
}

export type ImportErrorSummary = {
  /** Ready-to-render lines, `Line 4: phone is required`. */
  lines: string[];
  /** Error rows not in `lines` because they passed the preview limit. */
  hiddenCount: number;
};

/**
 * Shape the per-line errors for display: the server's `line` is 1-based and
 * counts the header, which is what the operator sees in their spreadsheet.
 */
export function formatImportErrors(
  errors: readonly LeadImportRowError[],
  limit: number = IMPORT_ERROR_PREVIEW_LIMIT,
): ImportErrorSummary {
  const shown = errors.slice(0, Math.max(0, limit));
  return {
    lines: shown.map((error) => `Line ${error.line}: ${error.message}`),
    hiddenCount: Math.max(0, errors.length - shown.length),
  };
}

const CONTENT_DISPOSITION_FILENAME = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i;

/**
 * The filename the server asked for, used for the download. The export route
 * sends `Content-Disposition: attachment; filename="leads.csv"`; falling back
 * keeps the download named even if a proxy drops the header.
 */
export function filenameFromContentDisposition(
  header: string | null,
  fallback: string = 'leads.csv',
): string {
  if (header === null) return fallback;
  const match = CONTENT_DISPOSITION_FILENAME.exec(header);
  const name = match?.[1]?.trim() ?? '';
  return name.length > 0 ? name : fallback;
}
