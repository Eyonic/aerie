// Explicit Office import/export boundary. Binary Office files are converted to
// Aerie's native HTML/JSON models; they are never passed to the text editors or
// overwritten with those models in place.
import type { NextFunction, Request, Response } from 'express';
import JSZip from 'jszip';
import sanitizeHtml from 'sanitize-html';
import HTMLToDOCX from 'html-to-docx';
import { DomUtils, parseDocument } from 'htmlparser2';
import { OfficeParser } from 'officeparser';
import * as XLSX from 'xlsx';
import { DELIMITED_LIMITS } from '../lib/delimited.js';

export const OFFICE_LIMITS = {
  maxInputBytes: 24 * 1024 * 1024,
  maxNativeBytes: 16 * 1024 * 1024,
  maxArchiveBytes: 64 * 1024 * 1024,
  maxArchiveEntries: 2_000,
  maxParseMs: 15_000,
  maxSheets: 64,
  maxOutputBytes: 64 * 1024 * 1024,
} as const;

const OLE_SIGNATURE = Buffer.from('d0cf11e0a1b11ae1', 'hex');

export type DocumentImportType = 'docx' | 'odt';
export type DocumentExportType = 'docx' | 'odt';
export type WorkbookImportType = 'xlsx' | 'ods';
export type WorkbookExportType = 'xlsx' | 'ods';

export interface AerieSheetData {
  name: string;
  grid: string[][];
  formats: Record<string, { bold?: boolean; bg?: string; align?: 'left' | 'center' | 'right'; num?: string }>;
  colWidths?: number[];
  freezeRows?: number;
  freezeCols?: number;
}

export interface AerieSheetDocument {
  sheets: AerieSheetData[];
  active: number;
}

const DOCUMENT_TAGS = [
  'p', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b', 'em', 'i', 'u',
  's', 'strike', 'del', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'a', 'hr',
  'table', 'thead', 'tbody', 'tr', 'td', 'th', 'span', 'div',
];

export function sanitizeDocumentHtml(value: string): string {
  const cleaned = sanitizeHtml(String(value || ''), {
    allowedTags: DOCUMENT_TAGS,
    allowedAttributes: {
      a: ['href'],
      td: ['colspan', 'rowspan', 'align'],
      th: ['colspan', 'rowspan', 'align'],
      ol: ['start', 'data-start'],
      '*': ['style'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowProtocolRelative: false,
    allowedStyles: {
      '*': {
        color: [/^#[0-9a-f]{3,8}$/i, /^rgb\(/i],
        'background-color': [/^#[0-9a-f]{3,8}$/i, /^rgb\(/i],
        'text-align': [/^(?:left|center|right|justify)$/],
        'font-weight': [/^(?:normal|bold|[1-9]00)$/],
        'font-style': [/^(?:normal|italic)$/],
        'text-decoration': [/^(?:none|underline|line-through)$/],
      },
    },
    nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript'],
  }).trim();
  if (Buffer.byteLength(cleaned) > OFFICE_LIMITS.maxNativeBytes) {
    throw Object.assign(new Error('converted_document_too_large'), { status: 413 });
  }
  return cleaned || '<p></p>';
}

function boundedBuffer(value: Buffer): Buffer {
  if (!Buffer.isBuffer(value) || value.length < 1) throw Object.assign(new Error('invalid_office_file'), { status: 400 });
  if (value.length > OFFICE_LIMITS.maxInputBytes) throw Object.assign(new Error('office_file_too_large'), { status: 413 });
  // Password-protected Office files and pre-2007 files (.doc/.xls) are OLE
  // containers, whatever their extension says.
  if (value.subarray(0, 8).equals(OLE_SIGNATURE)) {
    const encrypted = value.includes(Buffer.from('EncryptedPackage', 'utf16le'));
    throw Object.assign(new Error(encrypted ? 'office_file_password_protected' : 'office_file_old_format'), { status: 422 });
  }
  return value;
}

/** Multer reports its limits without an HTTP status, which would surface as a
 * server fault instead of "this file is too large". */
export function officeUploadError(error: any, _req: Request, _res: Response, next: NextFunction): void {
  if (error?.code === 'LIMIT_FILE_SIZE') return next(Object.assign(new Error('office_file_too_large'), { status: 413 }));
  if (error?.name === 'MulterError') return next(Object.assign(new Error('missing_file'), { status: 400 }));
  next(error);
}

function zipEntryCount(buffer: Buffer): number {
  // Locate the ZIP end-of-central-directory record without expanding any
  // archive data. Office files are small enough that ZIP64 entry counts are
  // unnecessary here and are rejected before a parser allocates for them.
  const earliest = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= earliest; offset--) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentBytes = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentBytes !== buffer.length) continue;
    const disk = buffer.readUInt16LE(offset + 4);
    const centralDisk = buffer.readUInt16LE(offset + 6);
    const diskEntries = buffer.readUInt16LE(offset + 8);
    const entries = buffer.readUInt16LE(offset + 10);
    const centralBytes = buffer.readUInt32LE(offset + 12);
    const centralOffset = buffer.readUInt32LE(offset + 16);
    if (disk !== 0 || centralDisk !== 0 || diskEntries !== entries
      || centralOffset + centralBytes > offset) throw new Error('invalid_office_file');
    if (entries === 0xffff || entries > OFFICE_LIMITS.maxArchiveEntries) throw new Error('office_archive_too_large');
    return entries;
  }
  throw new Error('invalid_office_file');
}

async function validateOfficePackage(buffer: Buffer, fileType: DocumentImportType | WorkbookImportType): Promise<void> {
  if (buffer.length < 22 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) throw new Error('invalid_office_file');
  const declaredEntries = zipEntryCount(buffer);
  const archive = await JSZip.loadAsync(buffer, { checkCRC32: false, createFolders: false });
  const entries = Object.values(archive.files);
  if (entries.length !== declaredEntries || entries.length > OFFICE_LIMITS.maxArchiveEntries) {
    throw new Error('invalid_office_file');
  }
  let expandedBytes = 0;
  for (const entry of entries) {
    const size = Number((entry as any)?._data?.uncompressedSize || 0);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid_office_file');
    expandedBytes += size;
    if (expandedBytes > OFFICE_LIMITS.maxArchiveBytes) throw new Error('office_archive_too_large');
  }

  if (fileType === 'docx') {
    if (!archive.file('[Content_Types].xml') || !archive.file('word/document.xml')) throw new Error('invalid_office_file');
    return;
  }
  if (fileType === 'xlsx') {
    if (!archive.file('[Content_Types].xml') || !archive.file('xl/workbook.xml')) throw new Error('invalid_office_file');
    return;
  }
  const expectedMime = fileType === 'odt'
    ? 'application/vnd.oasis.opendocument.text'
    : 'application/vnd.oasis.opendocument.spreadsheet';
  const mimeEntry = archive.file('mimetype');
  if (!mimeEntry || !archive.file('content.xml')) throw new Error('invalid_office_file');
  const mimeSize = Number((mimeEntry as any)?._data?.uncompressedSize || 0);
  if (mimeSize < 1 || mimeSize > 256 || (await mimeEntry.async('string')).trim() !== expectedMime) {
    throw new Error('invalid_office_file');
  }
  const manifest = archive.file('META-INF/manifest.xml');
  if (manifest && /<(?:manifest:)?encryption-data\b/.test(await manifest.async('string'))) {
    throw Object.assign(new Error('office_file_password_protected'), { status: 422 });
  }
}

async function parseWithLimits(buffer: Buffer, fileType: DocumentImportType | WorkbookImportType) {
  boundedBuffer(buffer);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OFFICE_LIMITS.maxParseMs);
  try {
    await validateOfficePackage(buffer, fileType);
    return await OfficeParser.parseOffice(buffer, {
      fileType,
      abortSignal: controller.signal,
      ocr: false,
      extractAttachments: false,
      includeRawContent: false,
      ignoreComments: false,
      decompressionLimits: {
        maxUncompressedBytes: OFFICE_LIMITS.maxArchiveBytes,
        maxZipEntries: OFFICE_LIMITS.maxArchiveEntries,
        maxTableCells: DELIMITED_LIMITS.maxCells,
      },
    });
  } catch (error: any) {
    if (error?.name === 'AbortError') throw Object.assign(new Error('office_conversion_timed_out'), { status: 422 });
    if (error?.message === 'office_file_password_protected') throw error;
    if (error?.message === 'office_archive_too_large'
      || /(?:decompress|archive|zip).*(?:limit|large|maximum|exceed)/i.test(String(error?.message || ''))) {
      throw Object.assign(new Error('office_file_too_complex'), { status: 413 });
    }
    throw Object.assign(new Error('invalid_office_file'), { status: 422 });
  } finally {
    clearTimeout(timeout);
  }
}

export async function importDocument(buffer: Buffer, fileType: DocumentImportType): Promise<{ html: string; warnings: string[] }> {
  const ast = await parseWithLimits(buffer, fileType);
  const generated = await ast.to('html', { htmlConfig: { containerWidth: 'auto' } });
  const generatedHtml = String(generated.value || '');
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(generatedHtml);
  const html = sanitizeDocumentHtml(bodyMatch ? bodyMatch[1] : generatedHtml);
  const warnings = [
    'The original Office file is unchanged; Aerie created an editable copy.',
    'Unsupported layout, comments, and embedded media may be simplified in the editable copy.',
  ];
  return { html, warnings };
}

function xml(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function elementChildren(node: any): any[] {
  return Array.isArray(node?.children) ? node.children : [];
}

function inlineOdt(nodes: any[]): string {
  const render = (node: any): string => {
    if (node?.type === 'text') return xml(node.data || '');
    if (node?.type !== 'tag') return elementChildren(node).map(render).join('');
    const tag = String(node.name || '').toLowerCase();
    const body = elementChildren(node).map(render).join('');
    if (tag === 'br') return '<text:line-break/>';
    if (tag === 'strong' || tag === 'b') return `<text:span text:style-name="Strong">${body}</text:span>`;
    if (tag === 'em' || tag === 'i') return `<text:span text:style-name="Emphasis">${body}</text:span>`;
    if (tag === 'u') return `<text:span text:style-name="Underline">${body}</text:span>`;
    if (tag === 's' || tag === 'strike' || tag === 'del') return `<text:span text:style-name="Strike">${body}</text:span>`;
    if (tag === 'code') return `<text:span text:style-name="Code">${body}</text:span>`;
    if (tag === 'a' && /^(?:https?:|mailto:)/i.test(String(node.attribs?.href || ''))) {
      return `<text:a xlink:type="simple" xlink:href="${xml(node.attribs.href)}">${body}</text:a>`;
    }
    return body;
  };
  return nodes.map(render).join('');
}

const ODT_BLOCK_TAGS = new Set(['p', 'div', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'table', 'hr']);

function isOdtBlock(node: any): boolean {
  return node?.type === 'tag' && ODT_BLOCK_TAGS.has(String(node.name || '').toLowerCase());
}

function preformattedOdt(nodes: any[]): string {
  return inlineOdt(nodes).replace(/\r?\n/g, '<text:line-break/>').replace(/ {2,}/g, run => ` <text:s text:c="${run.length - 1}"/>`);
}

function odtBlocks(nodes: any[]): string {
  let tableNumber = 0;
  // Every run of inline content between blocks becomes its own paragraph, so
  // nested paragraphs and lists are never glued together into one line.
  const flow = (children: any[], style = ''): string => {
    let output = '';
    let inline: any[] = [];
    const flush = () => {
      const body = inlineOdt(inline);
      if (body.trim()) output += `<text:p${style}>${body}</text:p>`;
      inline = [];
    };
    for (const child of children) {
      if (!isOdtBlock(child)) { inline.push(child); continue; }
      flush();
      output += style && (child.name === 'p' || child.name === 'div') ? flow(elementChildren(child), style) : render(child);
    }
    flush();
    return output;
  };
  const render = (node: any): string => {
    if (node?.type === 'text') {
      const value = String(node.data || '').trim();
      return value ? `<text:p>${xml(value)}</text:p>` : '';
    }
    if (node?.type !== 'tag') return elementChildren(node).map(render).join('');
    const tag = String(node.name || '').toLowerCase();
    const children = elementChildren(node);
    if (/^h[1-6]$/.test(tag)) return `<text:h text:outline-level="${tag.slice(1)}">${inlineOdt(children)}</text:h>`;
    if (tag === 'pre') return `<text:p text:style-name="Preformatted_20_Text">${preformattedOdt(children)}</text:p>`;
    if (tag === 'p' || tag === 'div' || tag === 'blockquote') {
      const align = /text-align:\s*(center|right|justify)/i.exec(String(node.attribs?.style || ''))?.[1].toLowerCase();
      const style = tag === 'blockquote' ? ' text:style-name="Quotations"' : align ? ` text:style-name="Align_${align}"` : '';
      if (children.some(isOdtBlock)) return flow(children, style);
      return `<text:p${style}>${inlineOdt(children)}</text:p>`;
    }
    if (tag === 'ul' || tag === 'ol') {
      const start = tag === 'ol' && /^\d{1,6}$/.test(String(node.attribs?.start || '')) ? ` text:start-value="${Number(node.attribs.start)}"` : '';
      const items = children.filter(child => child?.type === 'tag' && child.name === 'li')
        .map((child, index) => `<text:list-item${index ? '' : start}>${flow(elementChildren(child)) || '<text:p/>'}</text:list-item>`).join('');
      return `<text:list text:style-name="${tag === 'ol' ? 'Numbering_20_1' : 'List_20_1'}">${items}</text:list>`;
    }
    if (tag === 'table') {
      const rows: any[] = [];
      const visit = (value: any) => {
        if (value?.type === 'tag' && value.name === 'tr') rows.push(value);
        else for (const child of elementChildren(value)) visit(child);
      };
      visit(node);
      const body = rows.map(row => `<table:table-row>${elementChildren(row)
        .filter(cell => cell?.type === 'tag' && (cell.name === 'td' || cell.name === 'th'))
        .map(cell => `<table:table-cell office:value-type="string">${flow(elementChildren(cell)) || '<text:p/>'}</table:table-cell>`).join('')}</table:table-row>`).join('');
      return body ? `<table:table table:name="Table${++tableNumber}">${body}</table:table>` : '';
    }
    if (tag === 'hr') return '<text:p>────────────────</text:p>';
    return children.map(render).join('');
  };
  return nodes.map(render).join('');
}

function odtListStyles(): string {
  const levels = Array.from({ length: 10 }, (_, index) => index + 1);
  const properties = (level: number) => `<style:list-level-properties text:space-before="${(level * 0.6).toFixed(1)}cm" text:min-label-width="0.6cm"/>`;
  return `<text:list-style style:name="List_20_1">${levels.map(level =>
    `<text:list-level-style-bullet text:level="${level}" text:bullet-char="•">${properties(level)}</text:list-level-style-bullet>`).join('')}</text:list-style>
<text:list-style style:name="Numbering_20_1">${levels.map(level =>
    `<text:list-level-style-number text:level="${level}" style:num-suffix="." style:num-format="1">${properties(level)}</text:list-level-style-number>`).join('')}</text:list-style>`;
}

async function htmlToOdt(html: string, title: string): Promise<Buffer> {
  const safe = sanitizeDocumentHtml(html);
  const document = parseDocument(safe);
  const body = odtBlocks(elementChildren(document));
  const zip = new JSZip();
  zip.file('mimetype', 'application/vnd.oasis.opendocument.text', { compression: 'STORE' });
  zip.file('content.xml', `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3">
<office:automatic-styles>
<style:style style:name="Strong" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
<style:style style:name="Align_center" style:family="paragraph"><style:paragraph-properties fo:text-align="center"/></style:style>
<style:style style:name="Align_right" style:family="paragraph"><style:paragraph-properties fo:text-align="end"/></style:style>
<style:style style:name="Align_justify" style:family="paragraph"><style:paragraph-properties fo:text-align="justify"/></style:style>
<style:style style:name="Quotations" style:family="paragraph"><style:paragraph-properties fo:margin-left="1cm" fo:margin-right="1cm"/></style:style>
<style:style style:name="Preformatted_20_Text" style:family="paragraph"><style:text-properties style:font-name="monospace"/></style:style>
${odtListStyles()}
<style:style style:name="Emphasis" style:family="text"><style:text-properties fo:font-style="italic"/></style:style>
<style:style style:name="Underline" style:family="text"><style:text-properties style:text-underline-style="solid"/></style:style>
<style:style style:name="Strike" style:family="text"><style:text-properties style:text-line-through-style="solid"/></style:style>
<style:style style:name="Code" style:family="text"><style:text-properties style:font-name="monospace"/></style:style>
</office:automatic-styles><office:body><office:text>${body || '<text:p/>'}</office:text></office:body></office:document-content>`);
  zip.file('styles.xml', `<?xml version="1.0" encoding="UTF-8"?><office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" office:version="1.3"><office:styles/></office:document-styles>`);
  zip.file('meta.xml', `<?xml version="1.0" encoding="UTF-8"?><office:document-meta xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/" office:version="1.3"><office:meta><dc:title>${xml(title)}</dc:title></office:meta></office:document-meta>`);
  zip.file('settings.xml', `<?xml version="1.0" encoding="UTF-8"?><office:document-settings xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.3"><office:settings/></office:document-settings>`);
  zip.file('META-INF/manifest.xml', `<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="settings.xml" manifest:media-type="text/xml"/></manifest:manifest>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/** The Word writer joins the paragraphs of a quote and the lines of a code
 * block; explicit line breaks keep them apart. */
function docxReadyHtml(html: string): string {
  return html
    .replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, quote => quote.replace(/<\/p>\s*<p\b[^>]*>/gi, '<br />'))
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, block => block.replace(/\r?\n/g, '<br />'));
}

/** Office files have no Aerie checklist: a box character shows what is ticked.
 * The Word writer reads the first number of a list from `data-start`. */
function officeReadyLists(html: string): string {
  if (!/<ol\b|cbx-tasklist/i.test(html)) return html;
  const document = parseDocument(html);
  for (const list of DomUtils.getElementsByTagName('ol', document)) {
    if (/^\d{1,6}$/.test(list.attribs.start || '')) list.attribs['data-start'] = list.attribs.start;
  }
  for (const list of DomUtils.getElementsByTagName('ul', document)) {
    if (!/(?:^|\s)cbx-tasklist(?:\s|$)/.test(list.attribs.class || '')) continue;
    for (const item of elementChildren(list)) {
      if (item?.name !== 'li') continue;
      const box = parseDocument(item.attribs['data-checked'] === 'true' ? '☑ ' : '☐ ').children[0];
      const first = elementChildren(item)[0];
      DomUtils.prependChild(first?.name === 'p' ? first : item, box);
    }
  }
  return DomUtils.getOuterHTML(document);
}

export async function exportDocument(html: string, fileType: DocumentExportType, title: string): Promise<Buffer> {
  const safe = sanitizeDocumentHtml(officeReadyLists(html));
  let output: Buffer;
  if (fileType === 'docx') {
    const made = await HTMLToDOCX(docxReadyHtml(safe), undefined, {
    title: String(title || 'Aerie document').slice(0, 200),
    creator: 'Aerie',
    lastModifiedBy: 'Aerie',
    });
    output = Buffer.isBuffer(made) ? made : Buffer.from(made instanceof Blob ? await made.arrayBuffer() : made as ArrayBuffer);
  } else output = await htmlToOdt(safe, title);
  if (output.length > OFFICE_LIMITS.maxOutputBytes) throw Object.assign(new Error('office_export_too_large'), { status: 413 });
  return output;
}

// Functions the sheet editor can calculate (web/src/lib/formula.ts).
const SHEET_FUNCTIONS = new Set(('SUM AVERAGE AVG MEAN MIN MAX COUNT COUNTA PRODUCT IF AND OR NOT ROUND ROUNDUP ROUNDDOWN '
  + 'IFERROR COUNTIF SUMIF AVERAGEIF VLOOKUP ABS CONCAT CONCATENATE TODAY NOW SQRT POWER POW MOD FLOOR CEILING CEIL INT TRUNC MEDIAN STDEV VAR LEN UPPER LOWER TRIM').split(' '));

// The spreadsheet reader leaves pinned and cross-sheet OpenDocument references as `[.$A$1]` and `[Data.B2]`.
function plainReferences(formula: string): string {
  return formula.split(/("(?:[^"]|"")*")/).map((part, index) => index % 2 ? part : part.replace(
    /\[('(?:[^']|'')+'|[^[\].'#$]+)?\.(\$?[A-Z]{1,3}\$?\d+)(?::\.(\$?[A-Z]{1,3}\$?\d+))?\]/g,
    (_, sheet, from, to) => `${sheet ? `${sheet}!` : ''}${from}${to ? `:${to}` : ''}`)).join('');
}

function formulaCanBeCalculated(formula: string): boolean {
  const code = formula.replace(/"(?:[^"]|"")*"/g, '""');
  if (/[\[\]{}|]|\\\\/.test(code)) return false;
  const bare = code.replace(/(?:'(?:[^']|'')+'|[\p{L}\p{N}_.]+)!/gu, '');
  if (/[a-z]+:|\d:\$?\d/i.test(bare.replace(/[a-z]{1,3}\$?\d+/gi, 'A1'))) return false;
  const names: string[] = bare.match(/[\p{L}_][\p{L}\p{N}_.$]*(?:\s*\()?/gu) || [];
  return names.every(token => token.endsWith('(')
    ? SHEET_FUNCTIONS.has(token.slice(0, -1).trim().toUpperCase())
    : /^(?:[a-z]{1,3}\$?\d+|true|false)$/i.test(token));
}

/** Dates are text in Aerie, so a sum with one ("days between") has no answer there. */
function calculatesWithDates(formula: string, sheet: XLSX.WorkSheet): boolean {
  const bare = formula.replace(/"(?:[^"]|"")*"/g, '""');
  if (/\b(?:TODAY|NOW)\s*\(\s*\)\s*[-+*/]|[-+*/]\s*(?:TODAY|NOW)\s*\(/i.test(bare)) return true;
  return [...bare.matchAll(/([-+*/]?)\s*(?<![\p{L}\p{N}_.!:$'])(\$?[a-z]{1,3}\$?\d+)(?![\p{L}\p{N}_.(!:])\s*([-+*/]?)/giu)]
    .some(([, before, ref, after]) => (before || after)
      && (sheet[ref.replace(/\$/g, '').toUpperCase()] as XLSX.CellObject | undefined)?.t === 'd');
}

function dateCellText(value: Date): string {
  const rounded = new Date(Math.round(value.getTime() / 1000) * 1000);
  if (Number.isNaN(rounded.getTime())) return '';
  const [day, clock] = rounded.toISOString().slice(0, 19).split('T');
  const time = clock.endsWith(':00') ? clock.slice(0, 5) : clock;
  if (rounded.getUTCFullYear() < 1900) return time;
  return time === '00:00' ? day : `${day} ${time}`;
}

function numberFormatKind(cell: XLSX.CellObject): string | undefined {
  const format = String(cell.z || '').split(';')[0].replace(/"\$"/g, '$').replace(/"[^"]*"|\\./g, '');
  if (format.includes('%')) return 'percent';
  if (/0\.00(?!0)/.test(format) && !/e/i.test(format)) return /\[\$\$|^[_(\s]*\$/.test(format) ? 'currency' : 'comma';
  return undefined;
}

function parseWorkbookCell(cell: XLSX.CellObject | undefined, sheet: XLSX.WorkSheet): { text: string; num?: string; fixed?: boolean } {
  if (!cell) return { text: '' };
  const hasValue = cell.v != null;
  if (typeof cell.f === 'string' && cell.f) {
    const isDate = cell.t === 'd' && !/\b(?:TODAY|NOW)\s*\(/i.test(cell.f);
    const formula = plainReferences(cell.f);
    if (formulaCanBeCalculated(formula) && !isDate && !calculatesWithDates(formula, sheet)) return { text: `=${formula}`, num: numberFormatKind(cell) };
  }
  const fixed = Boolean(cell.f) || undefined;
  // Hours above 24 ("36:00") are a duration, not a moment in 1900.
  if (/^\[h+\]/i.test(String(cell.z || '')) && cell.w) return { text: String(cell.w), fixed };
  if (cell.t === 'd' && cell.v instanceof Date) return { text: dateCellText(cell.v), fixed };
  // Phone numbers and codes keep the zeros their format puts in front.
  if (cell.t === 'n' && /^0\d+$/.test(cell.w || '') && Number(cell.w) === cell.v) return { text: String(cell.w), fixed };
  // The stored value, not its display text: "1,234.50" would count as zero in a
  // SUM and "3.14" would throw away the remaining decimals.
  if (cell.t === 'n' && typeof cell.v === 'number') {
    return { text: String(Number(cell.v.toPrecision(15))), num: numberFormatKind(cell), fixed };
  }
  if (cell.w != null) return { text: String(cell.w), fixed };
  return { text: hasValue ? String(cell.v) : '', fixed };
}

/** The area that really holds content. Formatting a whole column makes Office
 * declare a million rows for a sheet with ten. */
function usedSize(sheet: XLSX.WorkSheet): { rows: number; columns: number } {
  let rows = 1;
  let columns = 1;
  for (const address of Object.keys(sheet)) {
    if (address[0] === '!') continue;
    const cell = sheet[address] as XLSX.CellObject;
    if ((cell.v == null || cell.v === '') && !cell.f) continue;
    const { r, c } = XLSX.utils.decode_cell(address);
    if (r >= rows) rows = r + 1;
    if (c >= columns) columns = c + 1;
  }
  return { rows, columns };
}

export async function importWorkbook(buffer: Buffer, fileType: WorkbookImportType): Promise<{ document: AerieSheetDocument; warnings: string[] }> {
  await parseWithLimits(buffer, fileType);
  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(boundedBuffer(buffer), { type: 'buffer', cellFormula: true, cellDates: true, cellNF: true, cellStyles: false, WTF: false });
  } catch {
    throw Object.assign(new Error('invalid_office_file'), { status: 422 });
  }
  if (!workbook.SheetNames.length) throw Object.assign(new Error('spreadsheet_has_no_sheets'), { status: 422 });
  if (workbook.SheetNames.length > OFFICE_LIMITS.maxSheets) throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
  let totalCells = 0;
  let fixedFormulas = 0;
  const sheets: AerieSheetData[] = [];
  for (const name of workbook.SheetNames) {
    const source = workbook.Sheets[name];
    if (!source?.['!ref']) {
      sheets.push({ name, grid: [['']], formats: {} });
      continue;
    }
    const { rows, columns } = usedSize(source);
    totalCells += rows * columns;
    if (rows > DELIMITED_LIMITS.maxRows || columns > DELIMITED_LIMITS.maxColumns
      || totalCells > DELIMITED_LIMITS.maxCells) {
      throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
    }
    // Always start at A1, so formulas keep pointing at the cells they name.
    const grid: string[][] = [];
    const formats: AerieSheetData['formats'] = {};
    for (let row = 0; row < rows; row++) {
      const values: string[] = [];
      for (let column = 0; column < columns; column++) {
        const { text, num, fixed } = parseWorkbookCell(source[XLSX.utils.encode_cell({ r: row, c: column })], source);
        values.push(text);
        if (num) formats[`${row}:${column}`] = { num };
        if (fixed) fixedFormulas++;
      }
      while (values.length > 1 && values.at(-1) === '') values.pop();
      grid.push(values);
    }
    sheets.push({ name: String(name || `Sheet ${sheets.length + 1}`).slice(0, 200), grid, formats });
  }
  return {
    document: { sheets, active: 0 },
    warnings: [
      'The original Office file is unchanged; Aerie created an editable copy.',
      fixedFormulas
        ? `${fixedFormulas} ${fixedFormulas === 1 ? 'formula uses something' : 'formulas use something'} Aerie cannot calculate, so the last value from the file is kept. Macros, external links and advanced formatting are omitted.`
        : 'Cell values and formulas are preserved; unsupported macros, external links, and advanced formatting are omitted.',
    ],
  };
}

export function parseNativeWorkbook(raw: string): AerieSheetDocument {
  if (Buffer.byteLength(raw) > OFFICE_LIMITS.maxNativeBytes) throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
  let parsed: any;
  try { parsed = JSON.parse(raw || '{}'); }
  catch { throw Object.assign(new Error('invalid_spreadsheet'), { status: 422 }); }
  const input = Array.isArray(parsed?.sheets) && parsed.sheets.length
    ? parsed.sheets : [{ name: 'Sheet 1', grid: parsed?.grid, formats: {} }];
  if (input.length > OFFICE_LIMITS.maxSheets) throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
  let cells = 0;
  const sheets = input.map((sheet: any, index: number): AerieSheetData => {
    const grid = Array.isArray(sheet?.grid) && sheet.grid.length ? sheet.grid : [['']];
    if (grid.length > DELIMITED_LIMITS.maxRows) throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
    const normalized = grid.map((row: any) => {
      if (!Array.isArray(row) || row.length > DELIMITED_LIMITS.maxColumns) throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
      cells += row.length;
      if (cells > DELIMITED_LIMITS.maxCells) throw Object.assign(new Error('spreadsheet_too_large'), { status: 413 });
      return row.map((value: any) => value == null ? '' : String(value));
    });
    return {
      name: String(sheet?.name || `Sheet ${index + 1}`).slice(0, 200),
      grid: normalized,
      formats: sheet?.formats && typeof sheet.formats === 'object' ? sheet.formats : {},
      colWidths: Array.isArray(sheet?.colWidths) ? sheet.colWidths.slice(0, DELIMITED_LIMITS.maxColumns) : undefined,
      freezeRows: Number.isFinite(sheet?.freezeRows) ? Math.max(0, Number(sheet.freezeRows)) : undefined,
      freezeCols: Number.isFinite(sheet?.freezeCols) ? Math.max(0, Number(sheet.freezeCols)) : undefined,
    };
  });
  return { sheets, active: Math.max(0, Math.min(sheets.length - 1, Number(parsed?.active) || 0)) };
}

// Aerie also reads `=IF(A1>0;1,5;0)` and `=A1*1,21`; Office files only know commas between arguments and decimal points.
export function officeFormula(formula: string): string {
  const parts = formula.split(/("(?:[^"]|"")*"|'(?:[^']|'')*')/);
  const semicolons = parts.some((part, index) => index % 2 === 0 && part.includes(';'));
  const inFunction: boolean[] = [];
  return parts.map((part, index) => index % 2 ? part : part.replace(/([A-Za-z0-9_.]*)\(|\)|(\$?[A-Za-z_][\w.$]*)|(\d+),(?=\d)|;/g, (text, name, word, digits) => {
    if (text === ')') { inFunction.pop(); return text; }
    if (text === ';') return ',';
    if (word) return text;
    if (digits) return semicolons || !inFunction.includes(true) ? `${digits}.` : text;
    inFunction.push(!!name);
    return text;
  })).join('');
}

const EXPORT_NUMBER_FORMATS: Record<string, string> = { comma: '#,##0.00', currency: '"$"#,##0.00', percent: '0.00%' };

function exportCell(value: string, num?: string): any {
  const z = num ? EXPORT_NUMBER_FORMATS[num] : undefined;
  // SheetJS requires a cached value for a formula cell to be emitted. The
  // workbook is marked for automatic recalculation, so Office replaces this
  // neutral cache as soon as it opens the file.
  if (value.startsWith('=') && value.length > 1) return { t: 'n', f: officeFormula(value.slice(1)), v: 0, ...(z ? { z } : {}) };
  // The same decimal commas as parseNumber in web/src/lib/formula.ts; `1,234` can mean two numbers and stays text.
  if (/^-?\d+,\d+$/.test(value) && (/^-?0,/.test(value) || !/^-?\d{1,3},\d{3}$/.test(value))) {
    return { t: 'n', v: Number(value.replace(',', '.')), ...(z ? { z } : {}) };
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && (value.includes('.') || value.replace('-', '').length <= 15)) {
    return { t: 'n', v: Number(value), ...(z ? { z } : {}) };
  }
  const date = /^((?:19|20)\d{2}-\d{2}-\d{2})(?: (\d{2}:\d{2}))?$/.exec(value);
  if (date) {
    const time = Date.parse(`${date[1]}T${date[2] || '00:00'}:00Z`);
    const serial = time / 86_400_000 + 25_569;
    // The quotes matter: the OpenDocument writer drops separators without them.
    if (Number.isFinite(time) && new Date(time).toISOString().startsWith(date[1]) && serial > 60) {
      return { t: 'n', v: serial, z: date[2] ? 'yyyy"-"mm"-"dd" "hh:mm' : 'yyyy"-"mm"-"dd' };
    }
  }
  if (/^(?:true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  return value;
}

export function exportWorkbook(document: AerieSheetDocument, fileType: WorkbookExportType): Buffer {
  const safe = parseNativeWorkbook(JSON.stringify(document));
  const workbook = XLSX.utils.book_new();
  const usedNames = new Set<string>();
  for (let index = 0; index < safe.sheets.length; index++) {
    const item = safe.sheets[index];
    const sheet = XLSX.utils.aoa_to_sheet(item.grid.map((row, r) => row.map((value, c) => exportCell(value, item.formats?.[`${r}:${c}`]?.num))));
    if (item.colWidths?.length) sheet['!cols'] = item.colWidths.map(width => ({ wpx: Math.max(24, Math.min(600, Number(width) || 116)) }));
    const base = item.name.replace(/[\u0000-\u001f:\\/?*\[\]]/g, ' ').trim().slice(0, 31) || `Sheet ${index + 1}`;
    let sheetName = base;
    for (let suffix = 2; usedNames.has(sheetName.toLocaleLowerCase('en-US')); suffix++) {
      const ending = ` (${suffix})`;
      sheetName = base.slice(0, 31 - ending.length).trimEnd() + ending;
    }
    usedNames.add(sheetName.toLocaleLowerCase('en-US'));
    XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  }
  workbook.Workbook ||= {};
  (workbook.Workbook as any).CalcPr = { calcMode: 'auto' };
  const output = XLSX.write(workbook, { type: 'buffer', bookType: fileType, compression: true }) as Buffer;
  if (!Buffer.isBuffer(output) || output.length > OFFICE_LIMITS.maxOutputBytes) {
    throw Object.assign(new Error('office_export_too_large'), { status: 413 });
  }
  return output;
}

export const officeMime = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
} as const;
