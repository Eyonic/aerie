import { describe, expect, it } from 'vitest';
import { clipboardTextToGrid, csvToGrid, gridToCsv, sniffCsvDelimiter, tsvToGrid } from '../src/lib/csv';

describe('CSV recovery round-tripping', () => {
  it('round-trips commas, quotes, line endings, and empty cells', () => {
    const grid = [
      ['plain', 'comma,value', 'say "hello"', 'line\nfeed'],
      ['carriage\rreturn', 'windows\r\nline', '', 'tail'],
    ];

    expect(csvToGrid(gridToCsv(grid))).toEqual(grid);
  });

  it('accepts a UTF-8 BOM and all common record separators', () => {
    expect(csvToGrid('\ufeffa,b\r\nc,d\re,f\ng,h\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'f'],
      ['g', 'h'],
    ]);
  });

  it('preserves newlines inside quoted fields', () => {
    expect(csvToGrid('"one\r\ntwo",three')).toEqual([['one\r\ntwo', 'three']]);
  });

  it('rejects unterminated and structurally invalid quoted fields', () => {
    expect(() => csvToGrid('"unfinished')).toThrow('invalid_csv');
    expect(() => csvToGrid('"closed"trailing')).toThrow('invalid_csv');
  });

  it('keeps a quote inside an unquoted field as literal text', () => {
    expect(csvToGrid('5" pipe,ok\nunquoted"quote,x')).toEqual([['5" pipe', 'ok'], ['unquoted"quote', 'x']]);
  });

  it('sniffs semicolon, comma and tab files and ignores delimiters inside quotes', () => {
    expect(sniffCsvDelimiter('naam;bedrag\nJan;12,50\nPiet;3,25')).toBe(';');
    expect(sniffCsvDelimiter('name,amount\n"Doe; Jane",12\nJan,3')).toBe(',');
    expect(sniffCsvDelimiter('a\tb\n1,5\t2;3')).toBe('\t');
    expect(sniffCsvDelimiter('\ufeffnaam;"multi\nline;x"\r\nJan;1,5')).toBe(';');
    expect(sniffCsvDelimiter('single column\nno delimiter')).toBe(',');
    expect(sniffCsvDelimiter('')).toBe(',');
  });

  it('round-trips a European Excel file with its own delimiter', () => {
    const source = 'naam;bedrag\nJan;12,50';
    const delimiter = sniffCsvDelimiter(source);
    const grid = csvToGrid(source, delimiter);
    expect(grid).toEqual([['naam', 'bedrag'], ['Jan', '12,50']]);
    expect(gridToCsv(grid, delimiter)).toBe('naam;bedrag\nJan;"12,50"');
    expect(csvToGrid(gridToCsv(grid, delimiter), sniffCsvDelimiter(gridToCsv(grid, delimiter)))).toEqual(grid);
    // A comma file whose cells contain semicolons must not flip to `;` on the next open.
    const tricky = [['a;b'], ['c;d']];
    expect(csvToGrid(gridToCsv(tricky), sniffCsvDelimiter(gridToCsv(tricky)))).toEqual(tricky);
  });

  it('parses spreadsheet clipboard TSV including quoted tabs and newlines', () => {
    expect(tsvToGrid('Name\tValue\r\nAlpha\t1\r\n"two\tparts"\t"line\nvalue"')).toEqual([
      ['Name', 'Value'],
      ['Alpha', '1'],
      ['two\tparts', 'line\nvalue'],
    ]);
  });

  it('treats clipboard text with tabs as TSV and everything else as one cell per line', () => {
    expect(clipboardTextToGrid('a\tb\n1\t2')).toEqual([['a', 'b'], ['1', '2']]);
    expect(clipboardTextToGrid('Hello, world')).toEqual([['Hello, world']]);
    expect(clipboardTextToGrid('He said "hi" to me')).toEqual([['He said "hi" to me']]);
    expect(clipboardTextToGrid('"quoted", line\r\nsecond; line\n')).toEqual([['"quoted", line'], ['second; line']]);
  });

  it('never fails a paste: malformed TSV quoting falls back to the literal text', () => {
    expect(clipboardTextToGrid('"open\tb\nc\td')).toEqual([['"open', 'b'], ['c', 'd']]);
    expect(clipboardTextToGrid('"x"y\tz')).toEqual([['"x"y', 'z']]);
    expect(clipboardTextToGrid('say "hi"\tok')).toEqual([['say "hi"', 'ok']]);
  });
});
