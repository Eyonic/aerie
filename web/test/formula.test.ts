import { beforeEach, expect, it } from 'vitest';
import { computedVal, parseNumber, renameSheetInCellValue, renameSheetInFormula, rewriteFormulaRefs, setFormulaWorkbook, shiftFormula } from '../src/lib/formula';

const grid = (rows: string[][]) => rows;
const val = (g: string[][], f: string) => { g[9] = g[9] || []; g[9][9] = f; return computedVal(g, 9, 9); };
beforeEach(() => setFormulaWorkbook([]));

it('evaluates the basics as before', () => {
  const g = grid([['10', '20', '=A1+B1'], ['x', '', '=SUM(A1:B1)*2']]);
  expect(computedVal(g, 0, 2)).toBe(30);
  expect(computedVal(g, 1, 2)).toBe(60);
  expect(val(g, '=IF(A1>5,"big","small")')).toBe('big');
  expect(val(g, '=1/0')).toBe('#DIV/0!');
  expect(val(g, '=J10')).toBe('#CIRC!');
  expect(val(g, '=LOG10(1)')).toBe('#ERR!');
});

it('parses scientific notation and rejects trailing tokens', () => {
  const g = grid([['5']]);
  expect(val(g, '=1e3')).toBe(1000);
  expect(val(g, '=2.5E-1+1')).toBe(1.25);
  expect(val(g, '=1 2')).toBe('#ERR!');
  expect(val(g, '=SUM(A1:A1) garbage')).toBe('#ERR!');
  expect(val(g, '=A1B')).toBe('#ERR!');
});

it('supports & concatenation, absolute refs and left-associative ^', () => {
  const g = grid([['ab', '3']]);
  expect(val(g, '=A1&"-"&B1')).toBe('ab-3');
  expect(val(g, '=A1&B1+1')).toBe('ab4');
  expect(val(g, '=$B$1*2+B$1+$B1')).toBe(12);
  expect(val(g, '=SUM($B$1:B1)')).toBe(3);
  expect(val(g, '=2^3^2')).toBe(64);
  expect(val(g, '=-2^2')).toBe(4);
});

it('resolves cross-sheet references, quoted names and cross-sheet cycles', () => {
  const one = grid([['1', "='Sheet 2'!A1+Data!B2"]]);
  const two = grid([['40']]);
  const data = grid([[''], ['', '=SUM(\'Sheet 2\'!A1:A1)+1']]);
  setFormulaWorkbook([{ name: 'Sheet 1', grid: one }, { name: 'Sheet 2', grid: two }, { name: 'Data', grid: data }]);
  expect(computedVal(one, 0, 1)).toBe(81);
  expect(val(one, '=Missing!A1')).toBe('#REF!');
  two[0][1] = "='Sheet 1'!C1"; one[0][2] = "='Sheet 2'!B1";
  expect(computedVal(one, 0, 2)).toBe('#CIRC!');
});

it('keeps formulas pointing at the same data across inserts and deletes', () => {
  const ins = (f: string, axis: 'row' | 'col', index: number) => rewriteFormulaRefs(f, { axis, index, delta: 1 }, 'S', 'S');
  const del = (f: string, axis: 'row' | 'col', index: number) => rewriteFormulaRefs(f, { axis, index, delta: -1 }, 'S', 'S');
  expect(ins('A1+B1', 'col', 0)).toBe('B1+C1');
  expect(ins('SUM(A1:A5)+$C$7', 'row', 2)).toBe('SUM(A1:A6)+$C$8');
  expect(ins('A1+B1', 'col', 1)).toBe('A1+C1');
  expect(del('A1+B1+C1', 'col', 1)).toBe('A1+#REF!+B1');
  expect(del('SUM(A1:A5)', 'row', 0)).toBe('SUM(A1:A4)');
  expect(del('SUM(A1:A5)', 'row', 4)).toBe('SUM(A1:A4)');
  expect(del('SUM(A2:A2)', 'row', 1)).toBe('SUM(#REF!)');
  // strings, functions and names are not references
  expect(ins('"A1"&LOG10(A1)&A1', 'row', 0)).toBe('"A1"&LOG10(A2)&A2');
  // only references into the changed sheet move
  expect(rewriteFormulaRefs("A1+'Other s'!A1+S!A1", { axis: 'row', index: 0, delta: 1 }, 'S', 'S')).toBe("A2+'Other s'!A1+S!A2");
  expect(rewriteFormulaRefs("A1+'Other s'!A1", { axis: 'row', index: 0, delta: 1 }, 'S', 'Other s')).toBe("A1+'Other s'!A2");
});

it('still shifts relative references for fill', () => {
  expect(shiftFormula('A1+$A1+A$1+$A$1', 1, 1)).toBe('B2+$A2+B$1+$A$1');
  expect(shiftFormula('"B2"&SUM(A1:B2)', 2, 0)).toBe('"B2"&SUM(A3:B4)');
});

it('follows a sheet rename in cross-sheet references and turns a deleted sheet into #REF!', () => {
  // unquoted and quoted qualifiers, case-insensitive, ranges; new name re-quoted only when needed
  expect(renameSheetInFormula("Data!A1+data!$B$2+SUM('Data'!A1:B2)", 'Data', 'Totals')).toBe('Totals!A1+Totals!$B$2+SUM(Totals!A1:B2)');
  expect(renameSheetInFormula('Data!A1*2', 'Data', 'Q1 sales')).toBe("'Q1 sales'!A1*2");
  expect(renameSheetInFormula("'My sheet'!A1+'my SHEET'!B1:C2", 'My sheet', "Bob's")).toBe("'Bob''s'!A1+'Bob''s'!B1:C2");
  expect(renameSheetInFormula("'Bob''s'!A1", "Bob's", 'Bob')).toBe('Bob!A1');
  // other sheets, local refs, strings and look-alike names stay untouched
  expect(renameSheetInFormula('A1+Other!A1+"Data!A1"&Data2!A1+DATA(1)', 'Data', 'X')).toBe('A1+Other!A1+"Data!A1"&Data2!A1+DATA(1)');
  // deleted sheet
  expect(renameSheetInFormula("A1+Data!A1+SUM('data'!A1:B2)+Other!C3", 'Data', null)).toBe('A1+#REF!+SUM(#REF!)+Other!C3');
  // cell values: only formulas are rewritten
  expect(renameSheetInCellValue('=Data!A1', 'Data', 'New')).toBe('=New!A1');
  expect(renameSheetInCellValue('Data!A1', 'Data', 'New')).toBe('Data!A1');

  // the rewritten formula still evaluates against the renamed sheet
  setFormulaWorkbook([{ name: 'Q1 sales', grid: [['7']] }]);
  expect(val(grid([[]]), '=' + renameSheetInFormula('Data!A1*2', 'Data', 'Q1 sales'))).toBe(14);
});

it('reads prices, percentages and decimal commas the way they are typed', () => {
  for (const [text, n] of [['12,50', 12.5], ['€ 1.234,56', 1234.56], ['1.234,56', 1234.56], ['$1,250', 1250], ['€ 1.250', 1250], ['1,234,567', 1234567], ['-0,125', -0.125], ['21%', 0.21], ['12,50 €', 12.5]] as const) {
    expect(parseNumber(text), text).toBe(n);
  }
  for (const text of ['1,234', '', '2026-12-27', '12,5,3', 'abc', '1.2.3']) expect(parseNumber(text), text).toBeNull();
  const g = grid([['12,50'], ['€ 7,50'], ['=SUM(A1:A2)']]);
  expect(computedVal(g, 2, 0)).toBe(20);
  expect(val(g, '=A1*1,21')).toBeCloseTo(15.125);
  expect(val(g, '=A1*21%')).toBeCloseTo(2.625);
  expect(val(g, '=IF(A1>10;1,5;0)')).toBe(1.5);
  expect(val(g, '=SUM(1,5)')).toBe(6);
});

it('shows an error instead of a wrong number', () => {
  const g = grid([['bread', '=1/0', '=B1+1', '4'], ['1', '2', '=SUM(A2:C2)']]);
  expect(val(g, '=A1+1')).toBe('#VALUE!');
  expect(computedVal(g, 0, 2)).toBe('#DIV/0!');
  expect(val(g, '=SUM(B1:D1)')).toBe('#DIV/0!');
  expect(val(g, '=SUM(A1:A2)')).toBe(1);
  expect(computedVal(g, 1, 2)).toBe('#CIRC!');
  expect(val(g, '=IF(Z9=0,0,D1/Z9)')).toBe(0);
  expect(val(g, '=IFERROR(B1,"none")')).toBe('none');
  g[2] = ['0'];
  expect(val(g, '=IF(A3="","empty","filled")')).toBe('filled');
  expect(val(g, '=IF(Z9="","empty","filled")')).toBe('empty');
});

it('matches Excel for rounding, negative numbers and lookups', () => {
  const g = grid([['food', '10'], ['fuel', '20'], ['food', '5']]);
  expect(val(g, '=ROUND(1.005,2)')).toBe(1.01);
  expect(val(g, '=ROUND(-2.5,0)')).toBe(-3);
  expect(val(g, '=ROUNDUP(-1.2,0)')).toBe(-2);
  expect(val(g, '=INT(-1.5)')).toBe(-2);
  expect(val(g, '=MOD(-1,3)')).toBe(2);
  expect(val(g, '=FLOOR(7.3,5)')).toBe(5);
  expect(val(g, '=CEILING(1.21,0.05)')).toBe(1.25);
  expect(val(g, '=FLOOR(-1.5)')).toBe(-2);
  expect(val(g, '=TRUNC(-1.239,2)')).toBe(-1.23);
  expect(val(g, '=SUMIF(A1:A3,"food",B1:B3)')).toBe(15);
  expect(val(g, '=COUNTIF(B1:B3,">=10")')).toBe(2);
  expect(val(g, '=AVERAGEIF(A1:A3,"food",B1:B3)')).toBe(7.5);
  expect(val(g, '=VLOOKUP("fuel",A1:B3,2,FALSE)')).toBe('20');
  expect(val(g, '=VLOOKUP("rent",A1:B3,2,FALSE)')).toBe('#N/A!');
});

it('shows a total above a very long running balance', () => {
  const g = grid([['=B3000', '1'], ...Array.from({ length: 2999 }, (_, r) => ['', `=B${r + 1}+1`])]);
  setFormulaWorkbook([{ name: 'S', grid: g }]);
  expect(computedVal(g, 0, 0)).toBe(3000);
  expect(g.every((_, r) => computedVal(g, r, 1) == r + 1)).toBe(true);
});

it('calculates long running totals quickly and notices later edits', () => {
  const g = grid(Array.from({ length: 60 }, (_, r) => [r < 2 ? '1' : `=A${r}+A${r - 1}`]));
  setFormulaWorkbook([{ name: 'S', grid: g }]);
  expect(computedVal(g, 59, 0)).toBe(1548008755920);
  const next = g.map(row => row.slice()); next[0][0] = '2';
  setFormulaWorkbook([{ name: 'S', grid: next }]);
  expect(computedVal(next, 2, 0)).toBe(3);
});
