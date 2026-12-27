/* ================================================================== */
/* Formula engine — safe recursive-descent evaluator (no eval())      */
/* Values are number | string | boolean.                              */
/* ================================================================== */

export type Val = number | string | boolean;
export type WorkbookSheet = { name: string; grid: string[][] };

export function colName(i: number): string {
  let s = '';
  i = i + 1;
  while (i > 0) {
    const rem = (i - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    i = Math.floor((i - 1) / 26);
  }
  return s;
}

export function colToIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

// `$` pins only matter when a formula is copied or filled; evaluation ignores them.
export function parseRef(ref: string): { r: number; c: number } | null {
  const m = /^\$?([A-Za-z]+)\$?(\d+)$/.exec(ref.trim());
  if (!m) return null;
  return { c: colToIndex(m[1]), r: parseInt(m[2], 10) - 1 };
}

/**
 * The number a typed cell stands for, or null for text. Besides `12.5` this
 * reads what people here type: `12,50`, `€ 1.234,56`, `21%`. A bare `1,234` can
 * mean two different numbers, so it stays text.
 */
export function parseNumber(text: string): number | null {
  let s = text.trim();
  if (s === '') return null;
  const plain = Number(s);
  if (!isNaN(plain)) return plain;
  const m = /^(-?)\s*([€$£]?)\s*(-?)([\d.,]+)\s*([€%]?)$/.exec(s);
  if (!m || (m[1] && m[3])) return null;
  const money = !!m[2] || m[5] === '€';
  s = m[4];
  if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s) || (money && /^\d{1,3}(\.\d{3})+$/.test(s))) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(,\d{3})+\.\d+$/.test(s) || /^\d{1,3}(,\d{3}){2,}$/.test(s) || (money && /^\d{1,3},\d{3}$/.test(s))) s = s.replace(/,/g, '');
  else if (/^\d+,\d+$/.test(s) && (/^0,/.test(s) || !/^\d{1,3},\d{3}$/.test(s))) s = s.replace(',', '.');
  const n = Number(s);
  if (isNaN(n)) return null;
  return (m[1] || m[3] ? -n : n) / (m[5] === '%' ? 100 : 1);
}

export function toNum(v: Val): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return parseNumber(v) ?? 0;
}
const ERROR = /^#(REF|ERR|CIRC|DIV\/0|VALUE|NAME|N\/A)!$/;
export const isErrorVal = (v: Val): v is string => typeof v === 'string' && ERROR.test(v);
// One side of a calculation: a number, or the error it must show instead of a wrong sum.
function operand(v: Val): number | string {
  if (typeof v !== 'string') return toNum(v);
  if (v.trim() === '') return 0;
  return isErrorVal(v) ? v : parseNumber(v) ?? '#VALUE!';
}
function math(a: Val, b: Val, op: (x: number, y: number) => Val): Val {
  const x = operand(a), y = operand(b);
  return typeof x === 'string' ? x : typeof y === 'string' ? y : op(x, y);
}
const divide = (x: number, y: number): Val => y === 0 ? '#DIV/0!' : x / y;
// Rounds halves away from zero and ignores binary noise: ROUND(1.005, 2) = 1.01.
function roundTo(n: number, digits: number, how: (x: number) => number): number {
  const f = Math.pow(10, Math.trunc(digits));
  return Math.sign(n) * how(Number((Math.abs(n) * f).toPrecision(15))) / f + 0; // + 0 turns -0 into 0
}
// `>10`, `<>done` or a plain value, as used by SUMIF and COUNTIF.
function matches(v: Val, criterion: Val): boolean {
  const m = /^(<=|>=|<>|=|<|>)?([\s\S]*)$/.exec(toStr(criterion))!;
  const wanted = m[2].trim(), a = parseNumber(toStr(v)), b = parseNumber(wanted);
  const text = toStr(v).trim().toLowerCase();
  const equal = a !== null && b !== null ? a === b : text === wanted.toLowerCase();
  if (!m[1] || m[1] === '=') return equal;
  if (m[1] === '<>') return !equal;
  if (a === null || b === null) return false;
  return m[1] === '<' ? a < b : m[1] === '>' ? a > b : m[1] === '<=' ? a <= b : a >= b;
}
export function toStr(v: Val): string {
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return String(v);
}
function toBool(v: Val): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (s === 'true') return true;
  if (s === 'false' || s === '') return false;
  const n = Number(s);
  return isNaN(n) ? true : n !== 0;
}
export function isNumericVal(v: Val): boolean {
  if (typeof v === 'number') return true;
  if (typeof v === 'boolean') return false;
  return parseNumber(v) !== null;
}

// Other sheets of the open workbook, for `Sheet2!A1` / `'My sheet'!A1:B2`.
// The editor publishes it whenever the document changes.
let workbook: WorkbookSheet[] = [];
export function setFormulaWorkbook(sheets: WorkbookSheet[] | null | undefined): void {
  const next = sheets || [];
  if (next !== workbook) { results = new WeakMap(); warmed = false; }
  workbook = next;
}
// Results per grid. Without them every cell of a running balance recalculates all cells above it.
let results = new WeakMap<object, Map<string, { raw: string; value: Val }>>();
let cycleHits = 0;
let tooDeep = false, warmed = false;
function sheetGrid(name: string): string[][] {
  const wanted = name.trim().toLowerCase();
  const found = workbook.find(s => s.name.trim().toLowerCase() === wanted);
  if (!found) throw new Error('#REF!');
  return found.grid;
}
// Circular-reference keys must tell the same cell on two sheets apart.
const gridIds = new WeakMap<object, number>();
let nextGridId = 1;
function gridId(grid: string[][]): number {
  let id = gridIds.get(grid);
  if (!id) { id = nextGridId++; gridIds.set(grid, id); }
  return id;
}

const EMPTY = '\u0000empty';

type Tok =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'bool'; v: boolean }
  | { t: 'op'; v: string }
  | { t: 'cmp'; v: string }
  | { t: 'ref'; v: string; sheet?: string }
  | { t: 'range'; a: string; b: string; sheet?: string }
  | { t: 'fn'; v: string }
  | { t: 'lp' } | { t: 'rp' } | { t: 'comma' };

const NUMBER = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;
const CELL = /^\$?[A-Za-z]{1,3}\$?\d+/;

function tokenize(expr: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  // `;` between arguments means a comma is a decimal sign, as it also is outside a function: =A1*1,21
  const commaDecimals = expr.replace(/"[^"]*"|'[^']*'/g, '').includes(';');
  const parens: boolean[] = [];
  const readCellOrRange = (sheet?: string): boolean => {
    const a = CELL.exec(expr.slice(i));
    if (!a) return false;
    i += a[0].length;
    if (expr[i] === ':') {
      const b = CELL.exec(expr.slice(i + 1));
      if (!b) throw new Error('bad range');
      i += 1 + b[0].length;
      toks.push({ t: 'range', a: a[0], b: b[0], sheet });
    } else toks.push({ t: 'ref', v: a[0], sheet });
    return true;
  };
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === ' ' || ch === '\t' || ch === '\n') { i++; continue; }
    if (ch === '"') {
      i++; let s = '';
      while (i < expr.length) {
        if (expr[i] === '"') { if (expr[i + 1] === '"') { s += '"'; i += 2; continue; } i++; break; }
        s += expr[i++];
      }
      toks.push({ t: 'str', v: s }); continue;
    }
    if (ch === "'") {
      // 'Sheet name'!A1
      i++; let name = '';
      while (i < expr.length) {
        if (expr[i] === "'") { if (expr[i + 1] === "'") { name += "'"; i += 2; continue; } i++; break; }
        name += expr[i++];
      }
      if (expr[i] !== '!') throw new Error('bad sheet ref');
      i++;
      if (!readCellOrRange(name)) throw new Error('bad sheet ref');
      continue;
    }
    if (ch === '#') {
      const m = /^#(REF|ERR|CIRC|DIV\/0|VALUE|NAME)!?/i.exec(expr.slice(i));
      throw new Error(m ? `#${m[1].toUpperCase()}!` : 'bad char');
    }
    if ('+-*/^&%'.includes(ch)) { toks.push({ t: 'op', v: ch }); i++; continue; }
    if (ch === '(') { parens.push(toks[toks.length - 1]?.t === 'fn'); toks.push({ t: 'lp' }); i++; continue; }
    if (ch === ')') { parens.pop(); toks.push({ t: 'rp' }); i++; continue; }
    if (ch === ',' || ch === ';') { toks.push({ t: 'comma' }); i++; continue; }
    if (ch === '<') { if (expr[i + 1] === '=') { toks.push({ t: 'cmp', v: '<=' }); i += 2; } else if (expr[i + 1] === '>') { toks.push({ t: 'cmp', v: '<>' }); i += 2; } else { toks.push({ t: 'cmp', v: '<' }); i++; } continue; }
    if (ch === '>') { if (expr[i + 1] === '=') { toks.push({ t: 'cmp', v: '>=' }); i += 2; } else { toks.push({ t: 'cmp', v: '>' }); i++; } continue; }
    if (ch === '=') { toks.push({ t: 'cmp', v: '=' }); i++; continue; }
    if (/[0-9.]/.test(ch)) {
      const comma = commaDecimals || !parens.includes(true) ? /^\d+,\d+/.exec(expr.slice(i)) : null;
      if (comma) { toks.push({ t: 'num', v: parseFloat(comma[0].replace(',', '.')) }); i += comma[0].length; continue; }
      const m = NUMBER.exec(expr.slice(i));
      if (!m) throw new Error('bad number');
      toks.push({ t: 'num', v: parseFloat(m[0]) });
      i += m[0].length;
      continue;
    }
    if (ch === '$') {
      if (!readCellOrRange()) throw new Error('bad ref');
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < expr.length && /[A-Za-z0-9_.]/.test(expr[j])) j++;
      const word = expr.slice(i, j);
      if (expr[j] === '!') {
        i = j + 1;
        if (!readCellOrRange(word)) throw new Error('bad sheet ref');
        continue;
      }
      let k = j; while (k < expr.length && expr[k] === ' ') k++;
      const looksLikeCell = /^[A-Za-z]{1,3}\d+$/.test(word);
      if (expr[k] === '(' && !looksLikeCell) { toks.push({ t: 'fn', v: word.toUpperCase() }); i = k; continue; }
      const up = word.toUpperCase();
      if (up === 'TRUE') { toks.push({ t: 'bool', v: true }); i = j; continue; }
      if (up === 'FALSE') { toks.push({ t: 'bool', v: false }); i = j; continue; }
      if (!readCellOrRange()) throw new Error('bad name');
      // "A1B" / "A1.5": the cell pattern must consume the whole word.
      if (i < j) throw new Error('bad name');
      continue;
    }
    throw new Error('bad char');
  }
  return toks;
}

export function evalCell(grid: string[][], r: number, c: number, seen: Set<string>): Val {
  const raw = grid[r]?.[c] ?? '';
  if (typeof raw !== 'string') return raw as any;
  if (raw[0] !== '=') return raw;
  const key = `${gridId(grid)}:${r},${c}`;
  if (seen.has(key)) { cycleHits++; return '#CIRC!'; }
  const known = results.get(grid)?.get(key);
  if (known && known.raw === raw) return known.value;
  seen.add(key);
  const hits = cycleHits;
  try {
    const value = evalFormula(grid, raw.slice(1), seen);
    // Only an open workbook tells when its cells change, and inside a loop the answer depends on where it started.
    if (hits === cycleHits && workbook.some(s => s.grid === grid)) {
      if (!results.has(grid)) results.set(grid, new Map());
      results.get(grid)!.set(key, { raw, value });
    }
    return value;
  } catch (error: any) {
    // Out of stack in a very long chain: the cells above this one must not remember that error.
    if (error instanceof RangeError) { cycleHits++; tooDeep = true; }
    const message = String(error?.message || '');
    return /^#[A-Z/0]+!$/.test(message) ? message : '#ERR!';
  } finally {
    seen.delete(key);
  }
}

type Arg = { vals: Val[]; width: number };
function rangeCells(grid: string[][], a: string, b: string, seen: Set<string>): Arg {
  const pa = parseRef(a), pb = parseRef(b);
  if (!pa || !pb) throw new Error('bad range');
  const r1 = Math.min(pa.r, pb.r), r2 = Math.max(pa.r, pb.r);
  const c1 = Math.min(pa.c, pb.c), c2 = Math.max(pa.c, pb.c);
  const out: Val[] = [];
  for (let r = r1; r <= r2; r++)
    for (let c = c1; c <= c2; c++) out.push(evalCell(grid, r, c, seen));
  return { vals: out, width: c2 - c1 + 1 };
}

export function evalFormula(grid: string[][], expr: string, seen: Set<string>): Val {
  const toks = tokenize(expr);
  let pos = 0;
  const peek = () => toks[pos];
  const next = () => toks[pos++];
  const gridOf = (tk: { sheet?: string }) => tk.sheet === undefined ? grid : sheetGrid(tk.sheet);

  function parseArgs(): Arg[] {
    const out: Arg[] = [];
    if (!peek() || peek().t === 'rp') return out;
    while (true) {
      const tk = peek();
      if (tk && tk.t === 'range') { next(); out.push(rangeCells(gridOf(tk), tk.a, tk.b, seen)); }
      else out.push({ vals: [parseExpression()], width: 1 });
      if (peek() && peek().t === 'comma') { next(); continue; }
      break;
    }
    return out;
  }

  function callFn(name: string, groups: Arg[]): Val {
    const first = (i: number): Val => groups[i]?.vals[0] ?? '';
    const args = groups.flatMap(g => g.vals);
    const nums = args.filter(isNumericVal).map(toNum);
    switch (name) {
      case 'IF': return isErrorVal(first(0)) ? first(0) : toBool(first(0)) ? first(1) : groups.length > 2 ? first(2) : false;
      case 'IFERROR': return isErrorVal(first(0)) ? first(1) : first(0);
      case 'COUNT': return nums.length;
      case 'COUNTA': return args.filter(a => !(typeof a === 'string' && a === '')).length;
      case 'COUNTIF': return (groups[0]?.vals || []).filter(v => matches(v, first(1))).length;
      case 'SUMIF': case 'AVERAGEIF': {
        const from = (groups[2] || groups[0])?.vals || [];
        const hit = (groups[0]?.vals || []).flatMap((v, i) => matches(v, first(1)) ? [from[i] ?? ''] : []);
        const error = hit.find(isErrorVal);
        if (error !== undefined) return error;
        const found = hit.filter(isNumericVal).map(toNum), sum = found.reduce((a, b) => a + b, 0);
        return name === 'SUMIF' ? sum : divide(sum, found.length);
      }
      case 'VLOOKUP': {
        const table = groups[1], column = toNum(first(2)), wanted = first(0);
        if (isErrorVal(wanted)) return wanted;
        if (!table || column < 1 || column > table.width) return '#REF!';
        let row = -1;
        const near = groups.length < 4 || toBool(first(3));
        for (let i = 0; i < table.vals.length; i += table.width) {
          const v = table.vals[i];
          if (isNumericVal(v) && isNumericVal(wanted) ? toNum(v) === toNum(wanted) : toStr(v).trim().toLowerCase() === toStr(wanted).trim().toLowerCase()) { row = i; break; }
          if (near && isNumericVal(v) && isNumericVal(wanted) && toNum(v) <= toNum(wanted)) row = i;
        }
        return row < 0 ? '#N/A!' : table.vals[row + Math.trunc(column) - 1];
      }
    }
    const error = args.find(isErrorVal);
    if (error !== undefined) return error;
    switch (name) {
      case 'SUM': return nums.reduce((a, b) => a + b, 0);
      case 'AVERAGE': case 'AVG': case 'MEAN': return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
      case 'MIN': return nums.length ? Math.min(...nums) : 0;
      case 'MAX': return nums.length ? Math.max(...nums) : 0;
      case 'PRODUCT': return nums.reduce((a, b) => a * b, 1);
      case 'AND': return args.length ? args.every(toBool) : false;
      case 'OR': return args.some(toBool);
      case 'NOT': return !toBool(args[0]);
      case 'ROUND': return math(args[0] ?? 0, args[1] ?? 0, (n, d) => roundTo(n, d, Math.round));
      case 'ROUNDUP': return math(args[0] ?? 0, args[1] ?? 0, (n, d) => roundTo(n, d, Math.ceil));
      case 'ROUNDDOWN': return math(args[0] ?? 0, args[1] ?? 0, (n, d) => roundTo(n, d, Math.floor));
      case 'ABS': return Math.abs(toNum(args[0] ?? 0));
      case 'CONCAT': case 'CONCATENATE': return args.map(toStr).join('');
      case 'TODAY': return localNow().slice(0, 10);
      case 'NOW': return localNow().slice(0, 16).replace('T', ' ');
      case 'SQRT': return Math.sqrt(toNum(args[0] ?? 0));
      case 'POWER': case 'POW': return Math.pow(toNum(args[0] ?? 0), toNum(args[1] ?? 0));
      case 'MOD': return math(args[0] ?? 0, args[1] ?? 0, (n, d) => d === 0 ? '#DIV/0!' : n - d * Math.floor(n / d));
      case 'FLOOR': return math(args[0] ?? 0, args[1] ?? 1, (n, step) => step === 0 ? '#DIV/0!' : roundTo(Math.floor(Number((n / step).toPrecision(15))) * step, 10, Math.round));
      case 'CEILING': case 'CEIL': return math(args[0] ?? 0, args[1] ?? 1, (n, step) => step === 0 ? 0 : roundTo(Math.ceil(Number((n / step).toPrecision(15))) * step, 10, Math.round));
      case 'INT': return Math.floor(toNum(args[0] ?? 0));
      case 'TRUNC': return math(args[0] ?? 0, args[1] ?? 0, (n, d) => roundTo(n, d, Math.floor));
      case 'MEDIAN': { if (!nums.length) return 0; const s = [...nums].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
      case 'STDEV': { if (nums.length < 2) return 0; const mean = nums.reduce((a, b) => a + b, 0) / nums.length; return Math.sqrt(nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1)); }
      case 'VAR': { if (nums.length < 2) return 0; const mean = nums.reduce((a, b) => a + b, 0) / nums.length; return nums.reduce((a, b) => a + (b - mean) ** 2, 0) / (nums.length - 1); }
      case 'LEN': return toStr(args[0] ?? '').length;
      case 'UPPER': return toStr(args[0] ?? '').toUpperCase();
      case 'LOWER': return toStr(args[0] ?? '').toLowerCase();
      case 'TRIM': return toStr(args[0] ?? '').trim();
      default: throw new Error('unknown fn ' + name);
    }
  }

  function parsePrimary(): Val {
    const tk = peek();
    if (!tk) throw new Error('eof');
    if (tk.t === 'num') { next(); return tk.v; }
    if (tk.t === 'str') { next(); return tk.v; }
    if (tk.t === 'bool') { next(); return tk.v; }
    if (tk.t === 'op' && tk.v === '-') { next(); return math(0, parseUnit(), (_, x) => -x); }
    if (tk.t === 'op' && tk.v === '+') { next(); return math(0, parseUnit(), (_, x) => x); }
    if (tk.t === 'lp') { next(); const v = parseExpression(); if (peek() && peek().t === 'rp') next(); return v; }
    if (tk.t === 'ref') {
      next();
      const ref = parseRef(tk.v);
      if (!ref) throw new Error('bad ref');
      return evalCell(gridOf(tk), ref.r, ref.c, seen);
    }
    if (tk.t === 'range') { next(); return callFn('SUM', [rangeCells(gridOf(tk), tk.a, tk.b, seen)]); }
    if (tk.t === 'fn') {
      const name = tk.v; next();
      if (peek() && peek().t === 'lp') next();
      const args = parseArgs();
      if (peek() && peek().t === 'rp') next();
      return callFn(name, args);
    }
    throw new Error('unexpected');
  }

  const isOp = (...ops: string[]) => { const tk = peek(); return !!tk && tk.t === 'op' && ops.includes(tk.v); };

  function parseUnit(): Val {
    let v = parsePrimary();
    while (isOp('%')) { next(); v = math(v, 100, divide); }
    return v;
  }
  // Left-associative like Excel and Sheets: 2^3^2 = 64.
  function parsePower(): Val {
    let v = parseUnit();
    while (isOp('^')) { next(); v = math(v, parseUnit(), Math.pow); }
    return v;
  }
  function parseFactor(): Val {
    let v = parsePower();
    while (isOp('*', '/')) {
      const op = (next() as any).v; const rhs = parsePower();
      v = math(v, rhs, op === '*' ? (x, y) => x * y : divide);
    }
    return v;
  }
  function parseAdd(): Val {
    let v = parseFactor();
    while (isOp('+', '-')) {
      const op = (next() as any).v; const rhs = parseFactor();
      v = math(v, rhs, op === '+' ? (x, y) => x + y : (x, y) => x - y);
    }
    return v;
  }
  function parseConcat(): Val {
    let v = parseAdd();
    while (isOp('&')) { next(); const rhs = parseAdd(); v = isErrorVal(v) ? v : isErrorVal(rhs) ? rhs : toStr(displayVal(v)) + toStr(displayVal(rhs)); }
    return v;
  }
  function parseExpression(): Val {
    // An empty cell counts as 0 next to a number, but the text "" does not.
    const side = (): Val => {
      const at = pos, value = parseConcat();
      return value === '' && toks[at]?.t === 'ref' && pos === at + 1 ? EMPTY : value;
    };
    const left = side(), v = left === EMPTY ? '' : left;
    if (peek() && peek().t === 'cmp') {
      const op = (next() as any).v; const right = side(), rhs = right === EMPTY ? '' : right;
      if (isErrorVal(v)) return v;
      if (isErrorVal(rhs)) return rhs;
      const bothNum = (isNumericVal(v) || left === EMPTY) && (isNumericVal(rhs) || right === EMPTY);
      const a: any = bothNum ? toNum(v) : toStr(v);
      const b: any = bothNum ? toNum(rhs) : toStr(rhs);
      switch (op) {
        case '=': return a === b;
        case '<>': return a !== b;
        case '<': return a < b;
        case '>': return a > b;
        case '<=': return a <= b;
        case '>=': return a >= b;
      }
    }
    return v;
  }

  const result = parseExpression();
  // "=1 2" or "=SUM(A1) junk" used to return the first operand silently.
  if (pos < toks.length) throw new Error('trailing tokens');
  return result;
}

// The family's clock, not UTC: just after midnight UTC is still yesterday.
function localNow(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
}

function displayVal(v: Val): Val {
  return typeof v === 'number' ? fmtNumber(v) : v;
}

export function fmtNumber(n: number): string {
  if (!isFinite(n)) return '#DIV/0!';
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 1e6) / 1e6);
}

export function computedVal(grid: string[][], r: number, c: number): Val {
  tooDeep = false;
  const value = evalCell(grid, r, c, new Set());
  if (!tooDeep || warmed) return value;
  // A total above a very long running balance: calculate the sheets row by row first, then it is one step deep.
  warmed = true;
  for (const { grid: g } of workbook) for (let row = 0; row < g.length; row++) for (let col = 0; col < g[row].length; col++) evalCell(g, row, col, new Set());
  return evalCell(grid, r, c, new Set());
}

/* ---- reference rewriting ------------------------------------------------ */

type RefVisitor = (ref: { colAbs: string; col: number; rowAbs: string; row: number; sheet?: string }, partner?: { col: number; row: number }) => string | null;

const quoteSheet = (name: string) => /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;

// Walk a formula body, skipping string literals and function names, and let
// `visit` replace each cell reference (null keeps the original text).
// `sheetName` may rename the sheet qualifier (null keeps it, false = the sheet is gone).
function mapRefs(formula: string, visit: RefVisitor, sheetName?: (sheet: string) => string | null | false): string {
  let out = '';
  let i = 0;
  const cellAt = (at: number) => /^(\$?)([A-Za-z]{1,3})(\$?)(\d+)/.exec(formula.slice(at));
  const emitRefs = (sheet: string | undefined, prefix: string): boolean => {
    const a = cellAt(i);
    if (!a) return false;
    // "LOG10(" is a function, "A1B" is a name — neither is a reference.
    const after = formula[i + a[0].length] || '';
    if (/[A-Za-z0-9_.]/.test(after) || (after === '(' && sheet === undefined)) return false;
    const first = { colAbs: a[1], col: colToIndex(a[2]), rowAbs: a[3], row: parseInt(a[4], 10) - 1, sheet };
    let consumed = a[0].length;
    let text: string;
    const b = formula[i + consumed] === ':' ? cellAt(i + consumed + 1) : null;
    if (b) {
      const second = { colAbs: b[1], col: colToIndex(b[2]), rowAbs: b[3], row: parseInt(b[4], 10) - 1, sheet };
      consumed += 1 + b[0].length;
      const left = visit(first, second), right = visit(second, first);
      text = left === '#REF!' && right === '#REF!' ? '#REF!'
        : `${left === null || left === '#REF!' ? a[0] : left}:${right === null || right === '#REF!' ? b[0] : right}`;
    } else text = visit(first) ?? a[0];
    const renamed = sheet !== undefined && sheetName ? sheetName(sheet) : null;
    if (renamed === false) text = '#REF!';
    else if (renamed !== null) prefix = `${quoteSheet(renamed)}!`;
    out += text === '#REF!' ? '#REF!' : prefix + text;
    i += consumed;
    return true;
  };
  while (i < formula.length) {
    const ch = formula[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < formula.length) { if (formula[j] === '"') { if (formula[j + 1] === '"') { j += 2; continue; } j++; break; } j++; }
      out += formula.slice(i, j); i = j; continue;
    }
    if (ch === "'") {
      let j = i + 1; let name = '';
      while (j < formula.length) { if (formula[j] === "'") { if (formula[j + 1] === "'") { name += "'"; j += 2; continue; } j++; break; } name += formula[j++]; }
      if (formula[j] === '!') {
        const start = i; i = j + 1;
        if (emitRefs(name, formula.slice(start, j + 1))) continue;
        i = start;
      }
      out += formula.slice(i, j); i = j; continue;
    }
    if (ch === '$' || /[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < formula.length && /[A-Za-z0-9_.$]/.test(formula[j])) j++;
      if (formula[j] === '!' && ch !== '$') {
        const start = i; const name = formula.slice(i, j); i = j + 1;
        if (emitRefs(name, formula.slice(start, j + 1))) continue;
        i = start;
      } else if (emitRefs(undefined, '')) continue;
      out += formula.slice(i, j); i = j; continue;
    }
    out += ch; i++;
  }
  return out;
}

// Shift relative A1-style references in a formula by (dr rows, dc cols).
// `$` markers pin the row/column so absolute refs stay put — used for fill.
export function shiftFormula(formula: string, dr: number, dc: number): string {
  return mapRefs(formula, ref => {
    const c = ref.colAbs ? ref.col : ref.col + dc;
    const r = ref.rowAbs ? ref.row : ref.row + dr;
    if (c < 0 || r < 0) return null;
    return `${ref.colAbs}${colName(c)}${ref.rowAbs}${r + 1}`;
  });
}
export function shiftCellValue(val: string, dr: number, dc: number): string {
  if (typeof val === 'string' && val[0] === '=') return '=' + shiftFormula(val.slice(1), dr, dc);
  return val;
}

export type StructureChange = { axis: 'row' | 'col'; index: number; delta: 1 | -1 };

/**
 * Keep a formula pointing at the same data after a row/column was inserted
 * (delta 1) or deleted (delta -1) at `index` of `changedSheet`. `formulaSheet`
 * is the sheet that owns the formula: its unqualified references follow the
 * change only when that is the changed sheet.
 */
export function rewriteFormulaRefs(formula: string, change: StructureChange, formulaSheet: string, changedSheet: string): string {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  return mapRefs(formula, (ref, partner) => {
    if (!same(ref.sheet ?? formulaSheet, changedSheet)) return null;
    let line = change.axis === 'row' ? ref.row : ref.col;
    if (change.delta === 1) { if (line >= change.index) line += 1; }
    else if (line > change.index) line -= 1;
    else if (line === change.index) {
      // A deleted line kills a single reference; a range just shrinks.
      const other = partner ? (change.axis === 'row' ? partner.row : partner.col) : null;
      if (other === null || other === change.index) return '#REF!';
      if (other < change.index) line -= 1; // this end was the last line of the range
      // otherwise the range starts here and the next line slides into place
    }
    if (line < 0) return '#REF!';
    const col = change.axis === 'col' ? line : ref.col;
    const row = change.axis === 'row' ? line : ref.row;
    return `${ref.colAbs}${colName(col)}${ref.rowAbs}${row + 1}`;
  });
}

export function rewriteCellValue(val: string, change: StructureChange, formulaSheet: string, changedSheet: string): string {
  if (typeof val === 'string' && val[0] === '=') return '=' + rewriteFormulaRefs(val.slice(1), change, formulaSheet, changedSheet);
  return val;
}

/**
 * Follow a sheet rename in a formula body: `Sheet2!A1` / `'My sheet'!A1:B2`
 * qualifiers naming `oldName` (matched like the evaluator does: trimmed,
 * case-insensitive) point at `newName`, re-quoted when it needs quotes. String
 * literals are left alone. `newName === null` means the sheet was deleted, so
 * its references become `#REF!`.
 */
export function renameSheetInFormula(formula: string, oldName: string, newName: string | null): string {
  const wanted = oldName.trim().toLowerCase();
  return mapRefs(formula, () => null, sheet => sheet.trim().toLowerCase() !== wanted ? null : newName === null ? false : newName);
}

export function renameSheetInCellValue(val: string, oldName: string, newName: string | null): string {
  if (typeof val === 'string' && val[0] === '=') return '=' + renameSheetInFormula(val.slice(1), oldName, newName);
  return val;
}

export { quoteSheet };
