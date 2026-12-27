import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import multer from 'multer';
import * as XLSX from 'xlsx';
import {
  exportDocument,
  exportWorkbook,
  importDocument,
  importWorkbook,
  officeFormula,
  officeUploadError,
  parseNativeWorkbook,
  sanitizeDocumentHtml,
  type AerieSheetDocument,
  type DocumentExportType,
  type WorkbookExportType,
} from '../src/services/office-conversion.js';

test('DOCX and ODT exports are real Office packages that round-trip as safe editable HTML', async () => {
  const source = '<h1>Quarterly plan</h1><p>Project Aurora is <strong>ready</strong>.</p><ul><li>Review</li></ul>';
  for (const format of ['docx', 'odt'] as DocumentExportType[]) {
    const output = await exportDocument(source, format, 'Quarterly plan');
    assert.equal(output.subarray(0, 2).toString('ascii'), 'PK', `${format} output must be a ZIP-based Office package`);
    const imported = await importDocument(output, format);
    assert.match(imported.html, /Quarterly plan/i);
    assert.match(imported.html, /Project Aurora/i);
    assert.match(imported.html, /Review/i);
    assert.equal(imported.warnings.some(warning => /original Office file is unchanged/i.test(warning)), true);
  }
});

test('document conversion strips executable and remote embedded content', () => {
  const safe = sanitizeDocumentHtml(`
    <h2 onclick="alert(1)">Safe heading</h2>
    <script>alert('no')</script>
    <a href="javascript:alert(2)">unsafe link</a>
    <a href="https://example.com/report">safe link</a>
    <img src="https://tracker.example/pixel.png" onerror="alert(3)">
  `);
  assert.match(safe, /Safe heading/);
  assert.match(safe, /https:\/\/example\.com\/report/);
  assert.doesNotMatch(safe, /script|javascript:|onclick|onerror|tracker\.example/i);
});

test('XLSX and ODS preserve sheet names, values, booleans, and formulas across conversion', async () => {
  const source: AerieSheetDocument = {
    sheets: [
      { name: 'Budget', grid: [['Item', 'Price', 'Double'], ['Hosting', '12.5', '=B2*2'], ['Active', 'true', '']], formats: {} },
      { name: 'Notes', grid: [['Owner', 'Alice'], ['Status', 'Ready']], formats: {} },
    ],
    active: 0,
  };
  for (const format of ['xlsx', 'ods'] as WorkbookExportType[]) {
    const output = exportWorkbook(source, format);
    assert.equal(output.subarray(0, 2).toString('ascii'), 'PK', `${format} output must be a ZIP-based Office package`);
    const imported = await importWorkbook(output, format);
    assert.deepEqual(imported.document.sheets.map(sheet => sheet.name), ['Budget', 'Notes']);
    assert.equal(imported.document.sheets[0].grid[1][0], 'Hosting');
    assert.equal(imported.document.sheets[0].grid[1][1], '12.5');
    assert.equal(imported.document.sheets[0].grid[1][2], '=B2*2');
    assert.equal(imported.document.sheets[0].grid[2][1].toLowerCase(), 'true');
    assert.equal(imported.warnings.some(warning => /macros, external links/i.test(warning)), true);
  }
});

test('spreadsheet conversion neutralizes external formulas and repairs invalid or colliding sheet names', async () => {
  const workbook = XLSX.utils.book_new();
  const external = XLSX.utils.aoa_to_sheet([['safe cached value']]);
  external.A1 = { t: 'n', v: 7, f: 'WEBSERVICE("https://tracker.example/value")' };
  XLSX.utils.book_append_sheet(workbook, external, 'External');
  const imported = await importWorkbook(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer, 'xlsx');
  assert.equal(imported.document.sheets[0].grid[0][0], '7');

  const repaired = await importWorkbook(exportWorkbook({
    sheets: [
      { name: 'Forecast/2026', grid: [['One']], formats: {} },
      { name: 'Forecast:2026', grid: [['Two']], formats: {} },
    ],
    active: 0,
  }, 'xlsx'), 'xlsx');
  assert.deepEqual(repaired.document.sheets.map(sheet => sheet.name), ['Forecast 2026', 'Forecast 2026 (2)']);
});

test('invalid Office binaries and oversized native workbook shapes fail explicitly', async () => {
  await assert.rejects(() => importDocument(Buffer.from('not an Office package'), 'docx'), /invalid_office_file/);
  assert.throws(() => parseNativeWorkbook(JSON.stringify({
    sheets: Array.from({ length: 65 }, (_, index) => ({ name: `Sheet ${index + 1}`, grid: [['']], formats: {} })),
    active: 0,
  })), /spreadsheet_too_large/);
});

test('formulas and prices typed with a decimal comma become valid Office cells', async () => {
  assert.equal(officeFormula('A1*1,21'), 'A1*1.21');
  assert.equal(officeFormula('IF(A1>0;1,5;"a;1,5")'), 'IF(A1>0,1.5,"a;1,5")');
  assert.equal(officeFormula('SUM(1,5)+ROUND(B12,2)'), 'SUM(1,5)+ROUND(B12,2)');
  assert.equal(officeFormula("'A;1,2'!B1+(1,5)"), "'A;1,2'!B1+(1.5)");
  const output = exportWorkbook({ sheets: [{ name: 'S', grid: [['12,50', '=A1*1,21']], formats: {} }], active: 0 }, 'xlsx');
  assert.deepEqual((await importWorkbook(output, 'xlsx')).document.sheets[0].grid[0], ['12.5', '=A1*1.21']);
});

function workbookFile(sheet: XLSX.WorkSheet, format: 'xlsx' | 'ods' = 'xlsx'): Buffer {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet');
  return XLSX.write(workbook, { type: 'buffer', bookType: format }) as Buffer;
}

test('imported numbers and dates keep their real value and their place', async () => {
  for (const format of ['xlsx', 'ods'] as WorkbookExportType[]) {
    const { document } = await importWorkbook(workbookFile({
      '!ref': 'B3:F4',
      B3: { t: 'n', v: 1234.5, z: '#,##0.00' },
      C3: { t: 'n', v: 3.14159265, z: '0.00' },
      D3: { t: 'n', v: 0.125, z: '0%' },
      E3: { t: 'n', v: 46000, z: 'yyyy/mm/dd' },
      F3: { t: 'n', v: 46000.75, z: 'yyyy/mm/dd hh:mm' },
      B4: { t: 'n', v: 1237.64159265, f: 'SUM(B3:C3)' },
      F4: { t: 'n', v: 12345678901234 },
    }, format), format);
    const [sheet] = document.sheets;
    assert.deepEqual(sheet.grid[2], ['', '1234.5', '3.14159265', '0.125', '2025-12-09', '2025-12-09 18:00'], format);
    assert.deepEqual(sheet.grid[3], ['', '=SUM(B3:C3)', '', '', '', '12345678901234'], format);
    if (format === 'xlsx') {
      assert.deepEqual(sheet.formats['2:1'], { num: 'comma' });
      assert.deepEqual(sheet.formats['2:3'], { num: 'percent' });
    }
  }
});

test('a small sheet with whole columns formatted is not refused as too large', async () => {
  const { document } = await importWorkbook(workbookFile({
    '!ref': 'A1:C1048576', A1: { t: 's', v: 'Name' }, C2: { t: 's', v: 'Last' },
  }), 'xlsx');
  assert.deepEqual(document.sheets[0].grid, [['Name'], ['', '', 'Last']]);
});

test('formulas Aerie cannot calculate keep the last value and say so', async () => {
  const imported = await importWorkbook(workbookFile({
    '!ref': 'A1:F1',
    A1: { t: 'n', v: 7, f: 'INDEX(B1:C3,1,2)' },
    B1: { t: 'n', v: 8, f: 'SUM(C:C)' },
    C1: { t: 'n', v: 9, f: 'Total*2' },
    D1: { t: 'n', v: 10, f: 'IF(E1>1,ROUND($E$1,2),0)' },
    E1: { t: 'n', v: 11, f: "'My sheet'!B2+Data!C3" },
    F1: { t: 's', v: 'SUM: x', f: 'CONCATENATE("SUM: ","x")' },
  }), 'xlsx');
  assert.deepEqual(imported.document.sheets[0].grid[0],
    ['7', '8', '9', '=IF(E1>1,ROUND($E$1,2),0)', "='My sheet'!B2+Data!C3", '=CONCATENATE("SUM: ","x")']);
  assert.match(imported.warnings[1], /^3 formulas use something Aerie cannot calculate/);
});

test('codes keep their zeros, long durations stay hours, and sums with dates keep their answer', async () => {
  for (const format of ['xlsx', 'ods'] as WorkbookExportType[]) {
    let file = workbookFile({
      '!ref': 'A1:H1',
      A1: { t: 'n', v: 612345678, z: '0000000000' },
      B1: { t: 'n', v: 1.5, z: '[h]:mm' },
      C1: { t: 'n', v: 46000, z: 'yyyy/mm/dd' },
      D1: { t: 'n', v: 46200, z: 'yyyy/mm/dd' },
      E1: { t: 'n', v: 200, f: 'D1-$C$1' },
      F1: { t: 'n', v: 20, f: 'TODAY()-C1' },
      G1: { t: 'n', v: 1, f: 'IF(C1="",0,E1*2)' },
      H1: { t: 'n', v: 0, f: 'E1/2' },
    }, format);
    if (format === 'ods') {
      // LibreOffice stores the displayed text and real durations; the test writer does not.
      const zip = await JSZip.loadAsync(file);
      const content = await zip.file('content.xml')!.async('string');
      zip.file('content.xml', content.replace('<text:p>612345678<', '<text:p>0612345678<')
        .replace(/office:value-type="float" office:value="1.5"([^>]*)><text:p>1.5</, 'office:value-type="time" office:time-value="PT36H00M00S"$1><text:p>36:00<'));
      file = await zip.generateAsync({ type: 'nodebuffer' });
    }
    const { document } = await importWorkbook(file, format);
    assert.deepEqual(document.sheets[0].grid[0],
      ['0612345678', '36:00', '2025-12-09', '2026-06-27', '200', '20', '=IF(C1="",0,E1*2)', '=E1/2'], format);
  }
});

test('OpenDocument dates show their separators and long decimals stay numbers', async () => {
  const output = exportWorkbook({ sheets: [{ name: 'A', grid: [['2026-01-05 13:30', '0.30000000000000004']], formats: {} }], active: 0 }, 'ods');
  const content = await (await JSZip.loadAsync(output)).file('content.xml')!.async('string');
  assert.match(content, /<number:year[^>]*\/><number:text>-<\/number:text><number:month[^>]*\/><number:text>-<\/number:text><number:day[^>]*\/><number:text> <\/number:text>/);
  assert.equal(XLSX.read(output, { type: 'buffer' }).Sheets.A.B1.t, 'n');
});

test('exported dates are real dates, number formats survive and long codes stay complete', async () => {
  const output = exportWorkbook({ sheets: [{
    name: 'A', grid: [['2026-03-29', '2026-07-01 13:30', '2026-02-31', '12345678901234567890', '0.21']], formats: { '0:4': { num: 'percent' } },
  }], active: 0 }, 'xlsx');
  const sheet = XLSX.read(output, { type: 'buffer', cellNF: true }).Sheets.A;
  assert.equal(sheet.A1.t, 'n');
  assert.equal(sheet.C1.t, 's');
  assert.equal(sheet.D1.v, '12345678901234567890');
  assert.equal(sheet.E1.w, '21.00%');
  const back = await importWorkbook(output, 'xlsx');
  assert.deepEqual(back.document.sheets[0].grid, [['2026-03-29', '2026-07-01 13:30', '2026-02-31', '12345678901234567890', '0.21']]);
});

test('nested lists, quotes, cells and code keep their separate lines on export', async () => {
  const source = '<ol><li>two<ul><li>sub</li></ul></li></ol><table><tbody><tr><td><p>x1</p><p>x2</p></td></tr></tbody></table>'
    + '<blockquote><p>q1</p><p>q2</p></blockquote><pre><code>l1\nl2</code></pre><p style="text-align:center">mid</p>';
  for (const format of ['docx', 'odt'] as DocumentExportType[]) {
    const { html } = await importDocument(await exportDocument(source, format, 'Lines'), format);
    const text = html.replace(/<[^>]+>/g, '|');
    for (const glued of ['twosub', 'x1x2', 'q1q2', 'l1l2', 'l1 l2']) assert.equal(text.includes(glued), false, `${format}: ${glued}`);
    assert.match(html, /<ol>[\s\S]*<ul>/, format);
    assert.match(html, /text-align:center[^>]*>\s*(?:<span[^>]*>)?mid/, format);
  }
});

test('password-protected, old and too large files each get their own clear reason', async () => {
  const ole = Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(2048)]);
  await assert.rejects(() => importDocument(ole, 'docx'), { message: 'office_file_old_format', status: 422 });
  const locked = Buffer.concat([ole, Buffer.from('EncryptedPackage', 'utf16le')]);
  await assert.rejects(() => importWorkbook(locked, 'xlsx'), { message: 'office_file_password_protected', status: 422 });

  const odt = await JSZip.loadAsync(await exportDocument('<p>x</p>', 'odt', 'x'));
  odt.file('META-INF/manifest.xml', '<manifest:manifest><manifest:file-entry><manifest:encryption-data/></manifest:file-entry></manifest:manifest>');
  const lockedOdt = await odt.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => importDocument(lockedOdt, 'odt'), { message: 'office_file_password_protected', status: 422 });

  let passed: any;
  officeUploadError(new multer.MulterError('LIMIT_FILE_SIZE'), {} as any, {} as any, error => { passed = error; });
  assert.equal(passed.message, 'office_file_too_large');
  assert.equal(passed.status, 413);
});

test('a sheet from Aerie comes back from an Office file with the same values, formulas and formats', async () => {
  const grid = [
    ['12.5', '0.21', '1234.5', '2026-01-05', '2026-01-05 13:30', '0612345678', '1,234'],
    ['=A1*21%', '=A1&" [x], "&B1', '=$A$1+B$1', '=SUM(A1:$C1)', '=IF(A1>10,1.5,0)', '=SUM(A1:C1)', '=ROUND(C1,1)', '€ 1.234,56', '12:30'],
  ];
  const formats = { '0:0': { num: 'currency' }, '0:1': { num: 'percent' }, '0:2': { num: 'comma' }, '1:0': { num: 'currency' } };
  for (const format of ['xlsx', 'ods'] as WorkbookExportType[]) {
    const { document } = await importWorkbook(exportWorkbook({ sheets: [{ name: 'A', grid, formats }], active: 0 }, format), format);
    assert.deepEqual(document.sheets[0].grid, grid, format);
    if (format === 'xlsx') assert.deepEqual(document.sheets[0].formats, formats);
  }
});

test('LibreOffice references to pinned cells and other sheets stay formulas', async () => {
  const zip = await JSZip.loadAsync(workbookFile({ '!ref': 'A1:B1', A1: { t: 'n', v: 4 }, B1: { t: 'n', v: 8, f: 'A1*2' } }, 'ods'));
  const content = await zip.file('content.xml')!.async('string');
  assert.match(content, /of:=\[\.A1\]\*2/);
  zip.file('content.xml', content.replace('of:=[.A1]*2', () => "of:=[.$A$1]*2+[$Data.$B$2]+SUM([$'My tab'.A1:.B3])"));
  const { document } = await importWorkbook(await zip.generateAsync({ type: 'nodebuffer' }), 'ods');
  assert.deepEqual(document.sheets[0].grid[0], ['4', "=$A$1*2+Data!$B$2+SUM('My tab'!A1:B3)"]);
});

test('formulas keep a vertical bar inside text', async () => {
  const output = exportWorkbook({ sheets: [{ name: 'A', grid: [['1', '=A1&" | "&A1']], formats: {} }], active: 0 }, 'xlsx');
  assert.deepEqual((await importWorkbook(output, 'xlsx')).document.sheets[0].grid[0], ['1', '=A1&" | "&A1']);
});

test('prices with a decimal comma become numbers in Office and keep their number format', () => {
  const output = exportWorkbook({ sheets: [{ name: 'A', grid: [['12,50', '-0,125', '1234,567', '1,234']], formats: { '0:0': { num: 'currency' } } }], active: 0 }, 'xlsx');
  const sheet = XLSX.read(output, { type: 'buffer', cellNF: true }).Sheets.A;
  assert.equal(sheet.A1.w, '$12.50');
  assert.deepEqual([sheet.A1.v, sheet.B1.v, sheet.C1.v, sheet.D1.v], [12.5, -0.125, 1234.567, '1,234']);
});

test('exports show which checklist items are done and keep the first number of a list', async () => {
  const source = '<ul class="cbx-tasklist"><li data-checked="true">done &amp; dusted</li><li data-checked="false"><p>open</p></li></ul>'
    + '<ul><li data-checked="true">bullet</li></ul><ol start="4"><li>four</li><li>five</li></ol><ol><li>one</li></ol>';
  for (const format of ['docx', 'odt'] as DocumentExportType[]) {
    const file = await exportDocument(source, format, 'List');
    const zip = await JSZip.loadAsync(file);
    const text = (await zip.file(format === 'docx' ? 'word/document.xml' : 'content.xml')!.async('string')).replace(/<[^>]+>/g, '|').replace(/[|\s]*\|[|\s]*/g, '|');
    assert.match(text, /\|☑ done &amp; dusted\|☐ open\|bullet\|/, format);
    if (format === 'odt') {
      const xml = await zip.file('content.xml')!.async('string');
      assert.equal(xml.match(/text:start-value="4"/g)?.length, 1);
      assert.match(xml, /start-value="4"><text:p>four/);
    } else assert.match(await zip.file('word/numbering.xml')!.async('string'), /<w:lvl w:ilvl="0"[^>]*>\s*<w:start w:val="4"/);
  }
});
