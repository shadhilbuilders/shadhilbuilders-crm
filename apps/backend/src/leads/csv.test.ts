// The CSV reader stands between a stranger's spreadsheet and Lead rows, so the
// cases below are the ones spreadsheets actually produce: an Excel BOM, CRLF
// line endings, a comma inside a quoted address, `""` for a quote, a ragged row
// where someone typed an extra comma, and a trailing newline.
//
// protects= import: a file that parses wrongly files wrong leads, and a wrong
//           lead is a call to the wrong person.
// fails_when= quoted fields stop being honoured, CRLF leaves `\r` on the last
//           cell, a BOM hides the first header name, or toCsv stops escaping.
// no_claim= this says nothing about validation (phone shape, source enum) or
//           about the import service's per-row behaviour.
import { describe, expect, it } from 'vitest';

import { csvCell, parseCsv, parseCsvRecords, toCsv } from './csv';

describe('parseCsv', () => {
  it('reads a plain file with a header', () => {
    const table = parseCsv('name,phone\nAsha,9000000001\nRavi,9000000002\n');

    expect(table.header).toEqual(['name', 'phone']);
    expect(table.rows).toEqual([
      ['Asha', '9000000001'],
      ['Ravi', '9000000002'],
    ]);
  });

  it('keeps a comma inside a quoted field', () => {
    const table = parseCsv('name,address\nAsha,"12 Main St, Chennai"\n');

    expect(table.rows[0]).toEqual(['Asha', '12 Main St, Chennai']);
  });

  it('reads "" as a literal quote and does not end the field early', () => {
    const table = parseCsv('name,notes\nAsha,"she said ""call me"""\n');

    expect(table.rows[0]).toEqual(['Asha', 'she said "call me"']);
  });

  it('keeps a newline inside a quoted field', () => {
    const table = parseCsv('name,notes\nAsha,"first line\nsecond line"\nRavi,ok\n');

    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]?.[1]).toBe('first line\nsecond line');
    expect(table.rows[1]).toEqual(['Ravi', 'ok']);
  });

  it('handles CRLF without leaving a carriage return on the last cell', () => {
    const table = parseCsv('name,phone\r\nAsha,9000000001\r\n');

    expect(table.header).toEqual(['name', 'phone']);
    expect(table.rows).toEqual([['Asha', '9000000001']]);
  });

  it('ignores a UTF-8 BOM, which Excel writes on every CSV', () => {
    const table = parseCsv('\uFEFFname,phone\nAsha,9000000001\n');

    // Without BOM handling the first header is "\uFEFFname" and the required
    // `name` column looks missing, so every import fails with a confusing 400.
    expect(table.header[0]).toBe('name');
  });

  it('drops blank lines but keeps genuinely empty cells', () => {
    const table = parseCsv('name,phone,email\nAsha,9000000001,\n\nRavi,9000000002,a@b.co\n');

    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]).toEqual(['Asha', '9000000001', '']);
  });

  it('pads a short row and truncates a long one to the header width', () => {
    const table = parseCsv('name,phone\nAsha,9000000001,extra\nRavi\n');

    // A stray comma must not shift the columns of the row after it.
    expect(table.rows[0]).toEqual(['Asha', '9000000001']);
    expect(table.rows[1]).toEqual(['Ravi', '']);
  });

  it('normalises header names, so Name and  name  both mean name', () => {
    const table = parseCsv('Name, PHONE \nAsha,9000000001\n');

    expect(table.header).toEqual(['name', 'phone']);
  });

  it('returns nothing for an empty file', () => {
    expect(parseCsv('')).toEqual({ header: [], rows: [] });
    expect(parseCsv('\n\n')).toEqual({ header: [], rows: [] });
  });

  it('reads a final row that has no trailing newline', () => {
    expect(parseCsvRecords('name,phone\nAsha,9000000001')).toEqual([
      ['name', 'phone'],
      ['Asha', '9000000001'],
    ]);
  });
});

describe('toCsv', () => {
  it('quotes only the cells that need it', () => {
    expect(csvCell('plain')).toBe('plain');
    expect(csvCell('has,comma')).toBe('"has,comma"');
    expect(csvCell('has"quote')).toBe('"has""quote"');
    expect(csvCell('has\nnewline')).toBe('"has\nnewline"');
  });

  it('round-trips through the parser', () => {
    const rows = [
      ['Asha', '12 Main St, Chennai', 'she said "hi"'],
      ['Ravi', '', 'line one\nline two'],
    ];

    const table = parseCsv(toCsv(['name', 'address', 'notes'], rows));

    expect(table.header).toEqual(['name', 'address', 'notes']);
    expect(table.rows).toEqual(rows);
  });

  it('ends the file with a newline so a shell can append to it', () => {
    expect(toCsv(['a'], [['1']])).toBe('a\r\n1\r\n');
  });
});
