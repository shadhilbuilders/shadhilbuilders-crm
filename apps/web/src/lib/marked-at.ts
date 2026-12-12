// One timestamp, rendered or dropped.
//
// This exists because the settings card printed `Invalid Date` into a sentence
// for a person: the duty row's stamp had been renamed, the page still asked for
// the old field, and `new Date(undefined).toLocaleString()` answered with those
// two words. A date that cannot be read is not a date, and the honest rendering
// is to leave the clause out rather than show a placeholder.
import { dateIntl } from '@/lib/format';

export function formatMarkedAt(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value.trim() === '') return null;
  if (Number.isNaN(new Date(value).getTime())) return null;
  return dateIntl.formatDateTime(value);
}
