export type CsvDelimiter = ',' | ';' | '\t';

/**
 * Encode a grid as RFC 4180-style CSV. Newlines inside fields are preserved,
 * and both LF and CR cause the field to be quoted.
 */
export function gridToCsv(grid: string[][], delimiter: CsvDelimiter = ','): string {
  return grid.map(row => row.map(cell => {
    // Every candidate delimiter is quoted so re-opening sniffs the same one.
    if (/[",;\t\r\n]/.test(cell)) return `"${cell.replace(/"/g, '""')}"`;
    return cell;
  }).join(delimiter)).join('\n');
}

/**
 * Parse delimited text without silently accepting malformed QUOTED fields.
 * A quote inside an unquoted field is literal text (`5" pipe`), as in Excel.
 * A final record separator does not create an extra empty row. Row widths are
 * deliberately left untouched; the spreadsheet editor normalizes them later.
 */
function delimitedToGrid(input: string, delimiter: CsvDelimiter): string[][] {
  const value = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let afterQuote = false;

  const finishField = () => {
    row.push(field);
    field = '';
    afterQuote = false;
  };
  const finishRow = () => {
    finishField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted) {
      if (ch === '"') {
        if (value[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (afterQuote) {
      if (ch === delimiter) finishField();
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && value[i + 1] === '\n') i++;
        finishRow();
      } else {
        throw new Error('invalid_csv');
      }
      continue;
    }

    if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      finishField();
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && value[i + 1] === '\n') i++;
      finishRow();
    } else {
      field += ch;
    }
  }

  if (quoted) throw new Error('invalid_csv');
  if (field !== '' || row.length || afterQuote || rows.length === 0) finishRow();
  return rows;
}

/**
 * Pick the delimiter whose per-line count (outside quotes) is the most
 * consistent over the first lines. European Excel exports use `;` because the
 * comma is the decimal separator there. Ties and delimiter-free text stay comma.
 */
export function sniffCsvDelimiter(input: string): CsvDelimiter {
  const value = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const candidates: CsvDelimiter[] = [',', ';', '\t'];
  const counts = candidates.map(() => [] as number[]);
  let line = candidates.map(() => 0);
  let quoted = false, fieldStart = true, lineHasText = false;
  const endLine = () => {
    if (lineHasText) line.forEach((n, i) => counts[i].push(n));
    line = candidates.map(() => 0); fieldStart = true; lineHasText = false;
  };
  for (let i = 0; i < value.length && counts[0].length < 20; i++) {
    const ch = value[i];
    if (quoted) { if (ch === '"') { if (value[i + 1] === '"') i++; else quoted = false; } continue; }
    if (ch === '\n' || ch === '\r') { endLine(); continue; }
    lineHasText = true;
    if (ch === '"' && fieldStart) { quoted = true; fieldStart = false; continue; }
    const at = candidates.indexOf(ch as CsvDelimiter);
    if (at >= 0) line[at]++;
    // Only the eventual winner's fields matter, but any candidate may open one.
    fieldStart = at >= 0;
  }
  if (counts[0].length < 20) endLine();
  let best: CsvDelimiter = ',', bestScore = 0;
  candidates.forEach((d, i) => {
    const rows = counts[i];
    if (!rows.length || !rows[0]) return;
    // Consistency with the header line first, then how many columns it yields.
    const score = (rows.filter(n => n === rows[0]).length / rows.length) * 1e6 + Math.min(rows[0], 9999);
    if (score > bestScore) { best = d; bestScore = score; }
  });
  return best;
}

export function csvToGrid(input: string, delimiter: CsvDelimiter = ','): string[][] {
  return delimitedToGrid(input, delimiter);
}

/** Parse the tab-delimited text emitted by spreadsheet clipboard formats. */
export function tsvToGrid(input: string): string[][] {
  return delimitedToGrid(input, '\t');
}

/**
 * Turn text/plain clipboard data into cells. Spreadsheet apps put tabs between
 * cells, so text WITHOUT a tab is prose: one cell per line, commas and quotes
 * kept verbatim. Pasting must never fail — malformed quoting falls back to the
 * literal text split on tabs and newlines.
 */
export function clipboardTextToGrid(input: string): string[][] {
  const literal = () => input.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(line => line.split('\t'));
  if (!input.includes('\t')) return literal();
  try { return tsvToGrid(input); }
  catch { return literal(); }
}
