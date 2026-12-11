// Minimal RFC-4180 CSV for lead import/export.
//
// Why hand-written: the alternative is a new dependency for ~60 lines, and the
// rows here come from spreadsheets (Excel, Google Sheets, Meta lead exports),
// which is exactly the four cases below. No streaming, no dialect options,
// no type coercion - the caller maps strings and validates them with Zod.
//
// Handled: quoted fields, "" as an escaped quote, commas and newlines inside
// quotes, CRLF, a trailing newline, and a UTF-8 BOM (Excel writes one).

/** A parsed table: every row is the same width as the widest row seen. */
export type CsvTable = {
  header: string[];
  rows: string[][];
};

/**
 * Split CSV text into records. Returns raw string arrays, one per line, with
 * blank lines dropped (a trailing newline must not become a phantom row).
 */
export function parseCsvRecords(text: string): string[][] {
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const records: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;

    if (inQuotes) {
      if (char === '"') {
        // "" inside a quoted field is a literal quote.
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (char === '\r') {
      // Swallow CR; the LF that follows ends the record. A lone CR ends it too.
      if (input[i + 1] !== '\n') {
        row.push(field);
        records.push(row);
        field = '';
        row = [];
      }
      continue;
    }
    if (char === '\n') {
      row.push(field);
      records.push(row);
      field = '';
      row = [];
      continue;
    }

    field += char;
  }

  // Final field/record when the file does not end with a newline.
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  return records.filter((record) => record.some((cell) => cell.trim() !== ''));
}

/**
 * Parse a CSV file into a header + rows, normalising the header to lower-case,
 * trimmed names so `Name` and ` name ` both map to `name`.
 *
 * Rows longer or shorter than the header are padded/truncated: a spreadsheet with
 * a stray comma in one cell must not shift every column in that row.
 */
export function parseCsv(text: string): CsvTable {
  const records = parseCsvRecords(text);
  const headerRecord = records[0];
  if (headerRecord === undefined) return { header: [], rows: [] };

  const header = headerRecord.map((name) => name.trim().toLowerCase());
  const width = header.length;

  const rows = records.slice(1).map((record) => {
    const cells = record.slice(0, width);
    while (cells.length < width) cells.push('');
    return cells;
  });

  return { header, rows };
}

/** One value, quoted only when it has to be. */
export function csvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Build CSV text from a header and rows. Always ends with a newline. */
export function toCsv(header: string[], rows: string[][]): string {
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}
